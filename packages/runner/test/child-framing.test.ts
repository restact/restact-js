// The host side of the child-process wire (ADR 0023 section 7): what `child()` does with the bytes a slot's process writes,
// including a hostile or broken one. A fake process stands in, so each case feeds exact chunks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkChildSupport, child, type Proc } from "../src/node/childproc.ts";
import { encode, lineReader, MAX_LINE_BYTES } from "../src/node/childwire.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function fake() {
  const p = {
    data: (_: Uint8Array) => {},
    exit: () => {},
    wrote: [] as string[],
    killed: 0,
  };
  const proc: Proc = {
    write: (l) => void p.wrote.push(l),
    kill: () => void p.killed++,
    onData: (cb) => {
      p.data = cb;
    },
    onExit: (cb) => {
      p.exit = cb;
    },
    onError: () => {},
  };
  const ex = child(proc);
  const got: unknown[] = [];
  ex.onMessage((m) => got.push(m));
  return { p, ex, got };
}
const bytes = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));

test("several frames in one chunk are delivered in order, and a half frame waits", () => {
  const { p, got } = fake();
  p.data(
    bytes(
      `${encode({ t: "ready" })}\n${encode({ t: "log", n: 1 })}\n${encode({ t: "log", n: 2 })}`,
    ),
  );
  assert.equal(got.length, 2);
  p.data(bytes("\n"));
  assert.deepEqual(got, [{ t: "ready" }, { t: "log", n: 1 }, { t: "log", n: 2 }]);
});

test("a frame split across chunks, inside a multi-byte character, is read whole", () => {
  const { p, got } = fake();
  const whole = Buffer.from(`${encode({ t: "ready", s: "é€😀" })}\n`, "utf8");
  for (let i = 0; i < whole.length; i++) p.data(new Uint8Array(whole.subarray(i, i + 1)));
  assert.deepEqual(got, [{ t: "ready", s: "é€😀" }]);
});

test("a line that is not JSON reaches the scheduler as a non-object, never as a throw", () => {
  const { p, got } = fake();
  assert.doesNotThrow(() => p.data(bytes("{not json\n")));
  assert.equal(got.length, 1);
  assert.equal(typeof got[0], "string");
});

test("a line past the cap with no newline is refused once and the rest is ignored", () => {
  const { p, got } = fake();
  const mib = new Uint8Array(1024 * 1024).fill(97);
  for (let n = 0; n <= MAX_LINE_BYTES / mib.length + 2; n++) p.data(mib);
  assert.equal(got.length, 1);
  assert.equal(got[0], "line too long");
  p.data(bytes(`${encode({ t: "ready" })}\n`));
  assert.equal(got.length, 1);
});

test("a first message that is not a ready leaves the executor unready", async () => {
  const { p, ex, got } = fake();
  p.data(bytes(`${encode({ t: "done" })}\n`));
  assert.equal(got.length, 1);
  let up = false;
  void ex.ready.then(() => {
    up = true;
  });
  await sleep(20);
  assert.equal(up, false);
});

test("a ready first message resolves ready", async () => {
  const { p, ex } = fake();
  p.data(bytes(`${encode({ t: "ready" })}\n`));
  await ex.ready;
});

test("nothing is delivered, and nothing is written, after end()", async () => {
  const { p, ex, got } = fake();
  ex.end();
  assert.equal(p.killed, 1);
  p.data(bytes(`${encode({ t: "ready" })}\n`));
  ex.reply(1, { k: "ok" });
  assert.equal(got.length, 0);
  assert.equal(p.wrote.length, 0);
  let lost = false;
  ex.onExit(() => {
    lost = true;
  });
  p.exit();
  await ex.ended;
  assert.equal(lost, false);
});

test("a large frame is read whole, in 64 KiB chunks, in linear time", () => {
  const { p, got } = fake();
  const big = Buffer.from(
    `${encode({ t: "ready", v: new Uint8Array(32 * 1024 * 1024) })}\n`,
    "utf8",
  );
  const t = Date.now();
  for (let i = 0; i < big.length; i += 65_536) p.data(new Uint8Array(big.subarray(i, i + 65_536)));
  assert.equal(got.length, 1);
  assert.equal((got[0] as { v: Uint8Array }).v.length, 32 * 1024 * 1024);
  assert.ok(Date.now() - t < 5_000, `took ${Date.now() - t} ms`);
});

// A bundler that inlines the package leaves the child entry behind. Under a real runtime that is the bundler's doing, so the
// error says so; under an application's own executable it is a compiled executable.
const runtimes = [
  "/usr/bin/node",
  "/home/u/.deno/bin/deno",
  "C:\\bun\\bun.exe",
  "/opt/bun",
  "C:\\n\\node.exe",
];
const apps = ["/srv/my-server", "/srv/denoserver", "C:\\app\\server.exe"];
const missing = "/nonexistent/dist/node/childslot.js";

test("slots start where the package's files are on disk", () => {
  assert.doesNotThrow(() => checkChildSupport());
  for (const ok of runtimes) assert.doesNotThrow(() => checkChildSupport(undefined, ok), ok);
});

test("a missing child entry under a runtime is the bundler error, naming the path", () => {
  for (const rt of runtimes)
    assert.throws(
      () => checkChildSupport(missing, rt),
      (e: unknown) => {
        assert.ok(e instanceof Error, rt);
        const m = e.message;
        assert.ok(m.includes(missing), m);
        assert.match(m, /bundl/i);
        assert.doesNotMatch(m, /compiled executable/);
        for (const w of ["esbuild", "tsup", "external", "ssr.external", "serverExternalPackages"])
          assert.ok(m.includes(w), `${rt}: message lacks "${w}": ${m}`);
        return true;
      },
      rt,
    );
  assert.throws(() => checkChildSupport("/$bunfs/root/childslot.js"), /bundl/i);
});

test("an application's executable is a compiled executable, with the entry present or missing", () => {
  for (const app of apps) {
    assert.throws(() => checkChildSupport(undefined, app), /compiled executable/, app);
    assert.throws(() => checkChildSupport(missing, app), /compiled executable/, app);
  }
});

test("the child's line reader joins a line once: a 32 MiB line in 64 KiB chunks costs linear time", () => {
  const got: number[] = [];
  const read = lineReader((l) => got.push(l.length));
  const line = `${"x".repeat(32 * 1024 * 1024)}\n`;
  const t = Date.now();
  for (let i = 0; i < line.length; i += 65_536) read(line.slice(i, i + 65_536));
  assert.deepEqual(got, [32 * 1024 * 1024]);
  assert.ok(Date.now() - t < 2_000, `took ${Date.now() - t} ms`);
});

test("the child's line reader splits several lines in a chunk and keeps a partial one", () => {
  const got: string[] = [];
  const read = lineReader((l) => got.push(l));
  read("a\nb");
  read("c\n\nd");
  read("\n");
  assert.deepEqual(got, ["a", "bc", "", "d"]);
});

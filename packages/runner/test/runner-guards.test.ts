// CONTRACT: createRunner's close() during a build, per-write stream deadlines, cached integrity failures,
// ensure-gen's glue check, Uint8Arrays from another realm, and minting by exact handed pair.
// Not covered: an onLog that throws while end() flushes a trailing partial stderr line. No verb can write
// stderr (a verb's log goes through host.log, and a script error prints nothing), so it is unreachable
// through the public API; pinning it needs a production seam, which is not this task's to add.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createWasiStubs } from "../src/stubs.ts";
import type { CreateRunner, Imports, Runner } from "./contract.ts";
import { enc, ensureGen, fileUrl, iface, PKG } from "./helpers.ts";
import { bytes, fail, forge, makeRunner, ok, refuse, text, verb, warm } from "./invoke-helpers.ts";

const D = 30_000;
const create = async () =>
  ((await import("../src/index.ts")) as unknown as { createRunner: CreateRunner }).createRunner;
const read = (n: string) => new Uint8Array(readFileSync(join(ensureGen(), n)));
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

// close() during a cold build
test("close() during a cold build resolves the invoke unavailable and the verb never runs", async () => {
  let published = 0;
  const r = (await create())({
    wasm: {
      bytes: async (n) => {
        await sleep(300);
        return read(n);
      },
    },
  });
  const pending = r.invoke(verb("publish('t', 'n', 'd'); return 'ran'"), bytes(""), {
    deadlineMs: D,
    imports: { event: { publish: () => void published++ } },
  });
  await r.close();
  const e = fail(await pending);
  assert.equal(e.code, "unavailable");
  assert.equal(e.minted, true);
  await sleep(500);
  assert.equal(published, 0, "a verb must not run on a runner closed mid-build");
});

test("close() while a warm runner builds the call's instance: the verb never runs", async () => {
  let published = 0;
  const r = await makeRunner();
  await warm(r);
  const p = r.invoke(verb("publish('t', 'n', 'd'); return 'ran'"), bytes(""), {
    deadlineMs: D,
    imports: { event: { publish: () => void published++ } },
  });
  await r.close();
  const e = fail(await p);
  assert.equal(e.code, "unavailable");
  assert.equal(published, 0);
});

test("builds in flight at close() do not go on to instantiate", async () => {
  const names = Object.keys(
    ((await import(fileUrl(ensureGen(), "integrity.js"))) as { default: Record<string, string> })
      .default,
  );
  const real = Object.fromEntries(
    await Promise.all(names.map(async (n) => [n, await WebAssembly.compile(read(n))])),
  ) as Record<string, WebAssembly.Module>;
  const gets = () => {
    let n = 0;
    const modules = new Proxy(real, {
      get(t, k) {
        if (typeof k === "string" && k in t) n++;
        return t[k as string];
      },
    });
    return { modules, count: () => n };
  };
  // Control: the proxy sees instantiation, so a zero below is the fix and not a dead intercept.
  const open = gets();
  ok(
    await (await create())({ wasm: { modules: open.modules }, asyncImports: false }).invoke(
      verb("return 1"),
      bytes(""),
      { deadlineMs: D },
    ),
  );
  assert.ok(open.count() > 0, "the proxy must observe instantiation");

  const shut = gets();
  const r = (await create())({ wasm: { modules: shut.modules }, asyncImports: false });
  const pending = r.invoke(verb("return 1"), bytes(""), { deadlineMs: D }); // starts the call's own build
  await r.close();
  assert.equal(fail(await pending).code, "unavailable");
  await sleep(1000);
  assert.equal(
    shut.count(),
    0,
    "neither the call's build nor the spare may instantiate after close",
  );
});

// stdout and stderr writes check the deadline
for (const [name, get] of [
  ["stderr", (s: ReturnType<typeof createWasiStubs>) => iface(s, "wasi:cli/stderr").getStderr()],
  ["stdout", (s: ReturnType<typeof createWasiStubs>) => iface(s, "wasi:cli/stdout").getStdout()],
] as const) {
  for (const method of ["write", "blockingWriteAndFlush"] as const) {
    test(`${name}.${method} calls the deadline hook once per write, and its throw propagates`, () => {
      let ticks = 0;
      const s = createWasiStubs({
        deadline: () => {
          ticks++;
          throw new Error("deadline exceeded");
        },
      });
      const stream = get(s);
      assert.throws(() => stream[method](enc("x\n")), /deadline exceeded/);
      assert.equal(ticks, 1);
      assert.throws(() => stream[method](enc("y\n")), /deadline exceeded/);
      assert.equal(ticks, 2);
    });
  }
}

test("a tampered source is loaded once; later invokes do not call bytes() again", async () => {
  let calls = 0;
  const r = (await create())({
    wasm: {
      bytes: async (n) => {
        calls++;
        const b = read(n);
        b[0] = (b[0] ?? 0) ^ 1;
        return b;
      },
    },
  });
  const e = fail(await r.invoke(verb("return 1"), bytes(""), { deadlineMs: D }));
  assert.equal(e.code, "host-error");
  await sleep(500); // any load in the background settles
  const after = calls;
  assert.ok(after > 0, "the tampered source must have been used");
  for (let i = 0; i < 2; i++) {
    assert.equal(
      fail(await r.invoke(verb("return 1"), bytes(""), { deadlineMs: D })).code,
      "host-error",
    );
  }
  await sleep(500);
  assert.equal(calls, after, "a permanent integrity failure must not be re-fetched");
});

// ensure-gen notices a hand-edited glue
test("integrity.js records the sha256 of gen/js_runner.js as `glue`", () => {
  const src = readFileSync(join(PKG, "gen", "integrity.js"), "utf8");
  const want = createHash("sha256")
    .update(readFileSync(join(PKG, "gen", "js_runner.js")))
    .digest("hex");
  assert.match(src, new RegExp(`export const glue = ${JSON.stringify(want)}`));
});

test("a hand-edited gen/js_runner.js is rebuilt by ensure-gen", (t) => {
  const pkg = mkdtempSync(join(tmpdir(), "ensure-glue-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  cpSync(join(PKG, "scripts"), join(pkg, "scripts"), { recursive: true });
  cpSync(join(PKG, "package.json"), join(pkg, "package.json")); // the generator reads runnerVersion from it
  cpSync(join(PKG, "src"), join(pkg, "src"), { recursive: true }); // the child bundle is built from it
  symlinkSync(join(PKG, "vendor"), join(pkg, "vendor"), "junction");
  symlinkSync(join(PKG, "node_modules"), join(pkg, "node_modules"), "junction");
  const sh = (s: string) =>
    spawnSync(process.execPath, [join(pkg, "scripts", s)], { encoding: "utf8" });
  assert.equal(sh("transpile.ts").status, 0);
  const gen = join(pkg, "gen");
  writeFileSync(join(gen, "sentinel.txt"), "x"); // a rebuild clears gen/
  const before = readFileSync(join(gen, "js_runner.js"), "utf8");
  appendFileSync(join(gen, "js_runner.js"), "\n// hand edit\n");
  assert.equal(sh("ensure-gen.ts").status, 0);
  assert.ok(!existsSync(join(gen, "sentinel.txt")), "an edited glue must trigger a rebuild");
  assert.equal(readFileSync(join(gen, "js_runner.js"), "utf8"), before);
});

// a Uint8Array from another realm
test("an input Uint8Array from another realm round-trips", async () => {
  const foreign = runInNewContext("new Uint8Array([104,105])") as Uint8Array;
  assert.ok(!(foreign instanceof Uint8Array), "the fixture must be foreign");
  const r = await makeRunner();
  assert.equal(
    text(ok(await r.invoke(verb("return input.toUpperCase()"), foreign, { deadlineMs: D }))),
    "HI",
  );
});

test("a compose.invoke result from another realm is accepted", async () => {
  const foreign = runInNewContext("new Uint8Array([104,105])") as Uint8Array;
  const r = await makeRunner();
  const o = await r.invoke(verb("return compose('v', '')"), bytes(""), {
    deadlineMs: D,
    imports: { compose: { invoke: () => foreign } },
  });
  assert.equal(text(ok(o)), "hi");
});

// a rethrown earlier import error keeps its own message
const two: Imports = {
  object: { set: () => refuse("forbidden", "field a") },
  compose: { invoke: () => refuse("forbidden", "verb b") },
};
const both =
  "var first; try { obj.set('a', 'x') } catch (e) { first = e } try { compose('b', '') } catch (e) {} ";

test("a rethrown earlier import error keeps its own message, not the latest handed one", async () => {
  const r = await makeRunner();
  const e = fail(
    await r.invoke(verb(`${both} throw first`), bytes(""), { deadlineMs: D, imports: two }),
  );
  assert.deepEqual(e, { code: "forbidden", message: "field a", minted: true });
});

test("a made-up error with a handed code but a message nothing handed is not minted", async () => {
  const r = await makeRunner();
  const e = fail(
    await r.invoke(verb(`${both} ${forge("forbidden", "made up")}`), bytes(""), {
      deadlineMs: D,
      imports: two,
    }),
  );
  assert.deepEqual(e, { code: "forbidden", message: "made up", minted: false });
});

// a guest stack overflow inside an embedder callback
test("a guest stack overflow while the host runs a callback is memory-limit, not host-error", async () => {
  const r = await makeRunner();
  await warm(r);
  // The callback never throws itself; it only needs stack. The guest's recursion reaches the runner's own stack
  // limit before the callback's frames run out, so the answer carries the runner's message. Repeated to confirm it
  // is deterministic.
  const burn = (n: number): number => (n <= 0 ? 0 : 1 + burn(n - 1));
  const src = verb("function f(n) { caller.subject(); return f(n + 1) + 1 } return f(0)");
  for (let i = 0; i < 5; i++) {
    let calls = 0;
    const e = fail(
      await r.invoke(src, bytes(""), {
        deadlineMs: D,
        imports: {
          identity: {
            subject: () => {
              calls++;
              burn(700); // a callback with a real stack footprint: fits early, but not at the guest's deepest frame
              return "alice";
            },
          },
        },
      }),
    );
    assert.ok(calls > 10, "the verb must recurse through the callback");
    assert.deepEqual(e, {
      code: "memory-limit",
      message: "script stack limit exceeded",
      minted: true,
    });
  }
});

// an oversized input is refused before it is copied
test("an input one byte over the cap is refused payload-too-large without copying it", async () => {
  const cap = 12 * 1024 * 1024;
  const r = await makeRunner();
  const RealU8 = globalThis.Uint8Array;
  // Count constructions of a copy of `input` (new Uint8Array(input)); the call is made and the spy removed
  // within one synchronous turn, because invoke frames the request before its first await.
  const attempt = (input: Uint8Array) => {
    let copies = 0;
    globalThis.Uint8Array = new Proxy(RealU8, {
      construct(t, args, nt) {
        if (args[0] === input) copies++;
        return Reflect.construct(t, args, nt);
      },
    });
    let p: ReturnType<Runner["invoke"]>;
    try {
      p = r.invoke(verb("return 'x'"), input, { deadlineMs: D });
    } finally {
      globalThis.Uint8Array = RealU8;
    }
    return { copies: () => copies, p };
  };
  const small = attempt(new RealU8(16));
  assert.equal(small.copies(), 1, "control: the spy must see the copy of an in-cap input");
  ok(await small.p);

  const big = attempt(new RealU8(cap + 1));
  const e = fail(await big.p);
  assert.equal(e.code, "payload-too-large");
  assert.equal(e.minted, true);
  assert.equal(big.copies(), 0, "an oversized input must be refused before it is copied");
});

test("a cross-realm input over the cap is payload-too-large", async () => {
  const foreign = runInNewContext("new Uint8Array(12 * 1024 * 1024 + 1)") as Uint8Array;
  const r = await makeRunner();
  const e = fail(await r.invoke(verb("return 'x'"), foreign, { deadlineMs: D }));
  assert.equal(e.code, "payload-too-large");
});

// ensure-gen re-verifies hashes
function genFixture(t: import("node:test").TestContext) {
  const pkg = mkdtempSync(join(tmpdir(), "ensure-hash-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  cpSync(join(PKG, "scripts"), join(pkg, "scripts"), { recursive: true });
  cpSync(join(PKG, "package.json"), join(pkg, "package.json")); // the generator reads runnerVersion from it
  cpSync(join(PKG, "src"), join(pkg, "src"), { recursive: true }); // the child bundle is built from it
  // vendor is copied, not linked, so a test can tamper it without touching the real one.
  cpSync(join(PKG, "vendor"), join(pkg, "vendor"), { recursive: true });
  symlinkSync(join(PKG, "node_modules"), join(pkg, "node_modules"), "junction");
  const sh = (s: string) =>
    spawnSync(process.execPath, [join(pkg, "scripts", s)], { encoding: "utf8" });
  assert.equal(sh("transpile.ts").status, 0);
  const gen = join(pkg, "gen");
  writeFileSync(join(gen, "sentinel.txt"), "x"); // a rebuild clears gen/
  return { pkg, gen, ensure: () => sh("ensure-gen.ts") };
}

test("a gen/ core module with a corrupted byte is rebuilt by ensure-gen", (t) => {
  const { gen, ensure } = genFixture(t);
  const f = join(gen, "js_runner.core.wasm");
  const good = readFileSync(f);
  const bad = Buffer.from(good);
  bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 1;
  writeFileSync(f, bad);
  assert.equal(ensure().status, 0);
  assert.ok(
    !existsSync(join(gen, "sentinel.txt")),
    "a corrupted core module must trigger a rebuild",
  );
  assert.ok(readFileSync(f).equals(good), "the core module must be restored");
});

test("a vendor/js_runner.wasm that no longer matches its pin fails ensure-gen, not 'fresh'", (t) => {
  const { pkg, ensure } = genFixture(t);
  const w = join(pkg, "vendor", "js_runner.wasm");
  assert.ok(existsSync(w), "the fixture needs the vendored component");
  appendFileSync(w, "tamper");
  const r = ensure();
  assert.notEqual(r.status, 0, "a vendored component that fails its pin must not pass");
});

// a source that is not a string
for (const [name, bad] of [
  ["a number", 42],
  ["an object with toString", { toString: () => "function invoke() { return 1 }" }],
  ["null", null],
] as const) {
  test(`${name} as the source is host-error from invoke and validate, before anything runs`, async () => {
    let published = 0;
    const r = await makeRunner();
    const e = fail(
      await r.invoke(bad as unknown as string, bytes(""), {
        deadlineMs: D,
        imports: { event: { publish: () => void published++ } },
      }),
    );
    assert.deepEqual([e.code, e.minted], ["host-error", true]);
    const v = fail(await r.validate(bad as unknown as string));
    assert.deepEqual([v.code, v.minted], ["host-error", true]);
    assert.equal(published, 0);
  });
}

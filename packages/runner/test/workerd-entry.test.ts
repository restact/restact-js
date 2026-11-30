// #314 W3b (ADR 0026 sections 2 and 7, W3b decisions 1.7 and 4): defineRunner(Base, child, getAbort) builds the class the
// shipped main module exports as Runner. Base is injected, so Node tests it with a fake and the module imports nothing from
// cloudflare:. The real abortIsolate is never called here; getAbort hands the class a spy. Red until src/workerd/entry.ts exists.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PKG } from "./helpers.ts";

type Fwd = unknown;
type Child = { run(frame: Uint8Array, fwd: Fwd, opts: unknown): unknown };
type RunnerInstance = {
  run(frame: Uint8Array, fwd: Fwd, opts: unknown): Promise<unknown>;
  retire(): Promise<void>;
};
type RunnerClass = (new (ctx: unknown, env: unknown) => RunnerInstance) & { prototype: object };

class FakeBase {
  ctx: unknown;
  env: unknown;
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}

async function define(child: Child, getAbort: () => unknown) {
  const f = join(PKG, "src", "workerd", "entry.ts");
  assert.ok(existsSync(f), "src/workerd/entry.ts is missing");
  const ns = (await import(f)) as { defineRunner?: unknown };
  assert.equal(typeof ns.defineRunner, "function", "entry.ts must export defineRunner");
  const Runner = (ns.defineRunner as (b: unknown, c: Child, g: () => unknown) => RunnerClass)(
    FakeBase,
    child,
    getAbort,
  );
  return { Runner, FakeBase };
}
const okChild: Child = { run: async () => ({ ok: true, value: new Uint8Array([7]) }) };
const ABORT_MESSAGE = "abortIsolate() was called.";

test("the class extends the injected base and is built with the base's arguments", async () => {
  const { Runner, FakeBase } = await define(okChild, () => () => undefined);
  assert.equal(Object.getPrototypeOf(Runner), FakeBase);
  const r = new Runner("ctx", "env");
  assert.ok(r instanceof FakeBase);
  assert.deepEqual(
    [(r as unknown as FakeBase).ctx, (r as unknown as FakeBase).env],
    ["ctx", "env"],
  );
});

test("run passes its three arguments to the child and returns the child's outcome", async () => {
  const seen: unknown[][] = [];
  const outcome = { ok: true, value: new Uint8Array([1, 2, 3]) };
  const child: Child = {
    run: async (...a) => {
      seen.push(a);
      return outcome;
    },
  };
  const { Runner } = await define(child, () => () => undefined);
  const frame = new Uint8Array([9]);
  const fwd = { call() {}, log() {}, poll() {} };
  const opts = { kind: "js", maxTicks: 5 };
  const got = await new Runner(1, 2).run(frame, fwd, opts);
  assert.equal(got, outcome);
  assert.equal(seen.length, 1, "the child was not called once");
  assert.equal(seen[0]?.[0], frame);
  assert.equal(seen[0]?.[1], fwd);
  assert.equal(seen[0]?.[2], opts);
});

test("a child that throws, synchronously or by rejecting, gives a host-error outcome with fixed text and run does not reject", async () => {
  const texts: string[] = [];
  const throwers: Child[] = [
    {
      run: () => {
        throw new Error("SECRET-SYNC-DETAIL");
      },
    },
    { run: () => Promise.reject(new Error("SECRET-ASYNC-DETAIL")) },
  ];
  for (const child of throwers) {
    const { Runner } = await define(child, () => () => undefined);
    const out = (await new Runner(1, 2).run(new Uint8Array(), {}, {})) as {
      ok: boolean;
      error?: { code: string; message: string; minted: boolean };
    };
    assert.equal(out.ok, false);
    assert.equal(out.error?.code, "host-error");
    assert.equal(out.error?.minted, true);
    assert.ok(!/SECRET/.test(String(out.error?.message)), "the thrown text reached the outcome");
    texts.push(String(out.error?.message));
  }
  assert.equal(texts[0], texts[1], "the text is not fixed");
  assert.ok(texts[0]);
});

test("retire resolves before the abort, which runs once, on a later turn", async () => {
  let aborts = 0;
  const { Runner } = await define(okChild, () => () => {
    aborts++;
  });
  const r = new Runner(1, 2);
  await r.retire();
  assert.equal(
    aborts,
    0,
    "the abort ran before retire resolved, so its own rejection would cut the reply",
  );
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(aborts, 1, "the abort did not run on a later turn");
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(aborts, 1, "the abort ran more than once");
});

test("a non-function abort rejects retire with fixed text that is not the abort message, and nothing runs", async () => {
  const texts: string[] = [];
  for (const bad of [undefined, null, "SECRET-STRING", { SECRET: 1 }, 42]) {
    const { Runner } = await define(okChild, () => bad);
    // W4 reads the abort message as the isolate's end, so any other text quarantines the id.
    await assert.rejects(new Runner(1, 2).retire(), (e: unknown) => {
      const m = String((e as { message?: unknown })?.message ?? e);
      assert.notEqual(m, ABORT_MESSAGE);
      assert.ok(!m.includes("SECRET"), "the abort value reached the text");
      texts.push(m);
      return true;
    });
  }
  assert.equal(new Set(texts).size, 1, "the text is not fixed");
});

test("the class adds run and retire to the base and nothing else", async () => {
  const { Runner } = await define(okChild, () => () => undefined);
  assert.deepEqual(Object.getOwnPropertyNames(Runner.prototype).sort(), [
    "constructor",
    "retire",
    "run",
  ]);
});

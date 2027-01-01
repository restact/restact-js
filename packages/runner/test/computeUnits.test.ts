import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import integrity from "../gen/integrity.js";
import { createPool, createRunner } from "../src/node/index.ts";
import { jspiAvailable } from "../src/suspend.ts";
import { verb } from "./invoke-helpers.ts";

const input = new Uint8Array();
const opts = { deadlineMs: 20_000 };
// Wall-clock reads, randomness and logging also check the deadline. None spends an extra interrupt.
const source = verb(`
  for (let i=0; i<100; i++) { Date.now(); performance.now(); Math.random(); log("hi") }
  for (let i=0; i<200000; i++) {}
  return "ok"
`);

it("the measured script count is the lowest maxTicks that admits this call", async (t) => {
  const run = (maxTicks?: number) => {
    const runner = createRunner({
      asyncImports: false,
      ...(maxTicks === undefined ? {} : { maxTicks }),
    });
    t.after(() => runner.close());
    return runner;
  };
  const r = run();
  const measured = await r.invoke(source, input, opts);
  assert.ok(measured.ok);
  const n = measured.computeUnits;
  assert.ok(n !== undefined && n > 1, String(n));
  assert.deepEqual(r.invokeSync(source, input, opts), measured);
  assert.deepEqual(await run(n).invoke(source, input, opts), measured);
  const short = await run(n - 1).invoke(source, input, opts);
  assert.ok(!short.ok);
  assert.equal(short.error.code, "cpu-budget");
  assert.ok(!("computeUnits" in short));
  const tiny = await r.invoke(verb("return 'ok'"), input, opts);
  assert.ok(tiny.ok);
  assert.ok(tiny.computeUnits !== undefined && tiny.computeUnits < n);
});

it("the pool carries each script's own count across the worker boundary", async (t) => {
  const pool = createPool({ size: 1 });
  const runner = createRunner();
  t.after(() => pool.close());
  t.after(() => runner.close());
  const expected = await runner.invoke(source, input, opts);
  assert.ok(expected.ok && expected.computeUnits);
  assert.deepEqual(await pool.invoke(source, input, opts), expected);
  assert.equal(pool.computeUnits, true);
  if (jspiAvailable()) {
    // The Deno and Bun pool transport, exercised on Node too.
    const child = createPool({ size: 1, __childSlots: true } as never);
    t.after(() => child.close());
    assert.deepEqual(await child.invoke(source, input, opts), expected);
  }
});

it("a precompiled source cannot attest the counter layout", async (t) => {
  const modules = Object.fromEntries(
    Object.keys(integrity).map((name) => [
      name,
      new WebAssembly.Module(readFileSync(new URL(`../gen/${name}`, import.meta.url))),
    ]),
  );
  const runner = createRunner({ wasm: { modules }, asyncImports: false });
  t.after(() => runner.close());
  assert.equal(runner.computeUnits, false);
  const out = await runner.invoke(source, input, opts);
  assert.ok(out.ok && !("computeUnits" in out));
});

// What the compile limit measures (restact-js #619, ADR 0023 section 1): the compile's own run on a ready executor, not
// the cold load of the compiler or the executor's start. The pool's `__validateMs` is the limit, kept short.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { wasmCompiler } from "../gen/integrity.js";
import { compileModules } from "../src/load.ts";
import type { Pool } from "../src/node/pool.ts";
import { ensureGen } from "./helpers.ts";
import { makePool } from "./pool-helpers.ts";
import { fixture, type wasmVerbsOf } from "./wasm-contract.ts";

type Wasm = ReturnType<typeof wasmVerbsOf>;
const LIMIT_MS = 1_500;
const LOAD_MS = 3_000; // past the limit

// The clock and timers of the pool's thread, moved by hand and never by the machine: a compile that waits for CPU spends
// none of its limit. A timer armed with nothing left fires on the next turn, so a limit counted from the call ends the
// compile whether it was armed before the load or after it.
function handClock(t: TestContext) {
  let now = performance.now();
  const due = new Map<object, { at: number; fn: () => void }>();
  t.mock.method(performance, "now", () => now);
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms = 0) => {
    const id = { ref: () => id, unref: () => id };
    due.set(id, { at: now + ms, fn });
    if (ms <= 1) setImmediate(() => due.delete(id) && fn());
    return id;
  }) as unknown as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((id: object) => {
    due.delete(id);
  }) as unknown as typeof clearTimeout);
  return {
    armed: () => due.size,
    advance(ms: number) {
      now += ms;
      for (const [id, x] of [...due].sort(([, a], [, b]) => a.at - b.at))
        if (x.at <= now && due.delete(id)) x.fn();
    },
  };
}

// A source whose compiler modules arrive late: the cold load alone outlasts the limit. The runner modules are not delayed.
function slowCompilerLoad(clock: ReturnType<typeof handClock>) {
  const gen = ensureGen();
  const seen = { delayed: false, armed: 0 };
  return {
    seen,
    source: {
      bytes: async (n: string) => {
        if (n in wasmCompiler && !seen.delayed) {
          seen.delayed = true;
          await new Promise((r) => setImmediate(r)); // the call is waiting for the load by now
          seen.armed = clock.armed();
          clock.advance(LOAD_MS);
        }
        return new Uint8Array(readFileSync(join(gen, n)));
      },
    },
  };
}

test("pool compile guard: a cold compiler load that outlasts the limit does not end a fast compile timeout", {
  timeout: 120_000, // a hang guard: no timer of the pool fires by itself here
}, async (t) => {
  const slow = slowCompilerLoad(handClock(t));
  const p = await makePool({ size: 1, wasm: slow.source, __validateMs: LIMIT_MS });
  try {
    const o = await (p as unknown as Pool & { wasmVerbs: Wasm }).wasmVerbs.compile(
      fixture("probe"),
      { recompile: false, signal: t.signal }, // so the test's timeout ends a hung compile
    );
    assert.ok(slow.seen.delayed, "the compiler load was not delayed: the test proved nothing");
    assert.ok(
      slow.seen.armed > 0,
      "the pool armed no timer on this clock: the test proved nothing",
    );
    assert.ok(
      o.ok,
      "the compile ended " + (o.ok ? "" : o.error.code) + ": the cold load was charged to it",
    );
  } finally {
    t.mock.restoreAll();
    await p.close();
  }
});

// Guard: the limit still ends a compile that runs past it on a ready executor (a 5 ms limit, as the pool's existing
// timeout test), even when the compiler's cold load was slow and is no longer counted.
test("pool compile guard: a compile that runs past the limit on a ready executor still ends timeout", async () => {
  const gen = ensureGen();
  const bytes = async (n: string) => new Uint8Array(readFileSync(join(gen, n)));
  const modules = {
    ...(await compileModules({ bytes })),
    ...(await compileModules({ bytes }, wasmCompiler)),
  };
  const p = await makePool({ size: 1, wasm: { modules }, __validateMs: 5 });
  try {
    assert.ok((await p.validate("1")).ok); // the worker is up
    const o = await (p as unknown as Pool & { wasmVerbs: Wasm }).wasmVerbs.compile(
      fixture("probe"),
      { recompile: false },
    );
    assert.ok(!o.ok, "a compile past its limit succeeded");
    assert.equal(o.error.code, "timeout");
    assert.ok((await p.validate("1")).ok, "the killed worker is replaced");
  } finally {
    await p.close();
  }
});

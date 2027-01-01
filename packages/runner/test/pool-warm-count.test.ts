// What one call on a warm pool costs the main thread (#1094). A file of its own: src/signal.ts takes addEventListener from
// the prototype when it loads, so the counter has to be in place before anything that imports the pool is loaded.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

let watched: unknown;
let listeners = 0;
const add = EventTarget.prototype.addEventListener;
EventTarget.prototype.addEventListener = function (
  this: EventTarget,
  ...a: Parameters<typeof add>
) {
  if (this === watched && a[0] === "abort") listeners++;
  return add.apply(this, a);
};

const { makePool } = await import("./pool-helpers.ts");
const { sleep, view, WASM_CALL } = await import("./pool-ceilings-helpers.ts");
const { bytes, ok, verb } = await import("./invoke-helpers.ts");
const { ensureGen } = await import("./helpers.ts");
const { fixture } = await import("./wasm-contract.ts");
type CPool = import("./pool-ceilings-helpers.ts").CPool;
type Outcome<T> = import("./contract.ts").Outcome<T>;

const D = 20_000;
const SRC = verb("return 'ok'");

// The delays of the timers armed and the abort listeners added from the call until it answers.
async function cost<T>(call: (signal: AbortSignal) => Promise<T>) {
  const signal = new AbortController().signal;
  const real = globalThis.setTimeout;
  const delays: number[] = [];
  watched = signal;
  listeners = 0;
  globalThis.setTimeout = ((...a: Parameters<typeof real>) => {
    delays.push(a[1] as number);
    return real(...a);
  }) as typeof real;
  try {
    const out = await call(signal);
    return { out, delays, listeners };
  } finally {
    globalThis.setTimeout = real;
    watched = undefined;
  }
}

test("a warm call arms only the scheduler's timers and its one abort listener", async () => {
  const pool = (await makePool({ size: 1, maxWorkers: 1 })) as unknown as CPool;
  const v = pool.wasmVerbs;
  const imports = { compose: { invoke: async (_n: string, arg: Uint8Array) => arg } };
  const invoke = (signal: AbortSignal) => pool.invoke(SRC, view(0), { deadlineMs: D, signal });
  const validate = (signal: AbortSignal) => pool.validate(SRC, { signal });
  const compile = (signal: AbortSignal) =>
    v.compile(fixture("probe"), { recompile: false, signal });
  try {
    // Control: on a cold pool the load has a timer and a listener of its own, so the counters see the pool's.
    const cold = await cost(invoke);
    ok(cold.out);
    assert.equal(cold.listeners, 2, "cold: the load's listener and the scheduler's");
    // The load's timer is armed with the whole deadline; the scheduler's gets only what is left of it.
    assert.ok(cold.delays.includes(D), `cold: no load timer among ${cold.delays}`);

    ok(await pool.validate(SRC));
    const compiled = ok(await v.compile(fixture("probe"), { recompile: false }));
    const { artifact, artifactSha256 } = compiled as {
      artifact: Uint8Array;
      artifactSha256: string;
    };
    const wasm = (signal: AbortSignal) =>
      v.invoke(artifact, bytes("\x05\x05childabc"), {
        ...WASM_CALL,
        expectedSha256: artifactSha256,
        deadlineMs: D,
        imports,
        signal,
      });
    ok(await wasm(new AbortController().signal));
    await sleep(100);

    const got: Record<string, { timers: number; listeners: number }> = {};
    for (const [name, call] of Object.entries({ invoke, validate, compile, wasm })) {
      const c = await cost<Outcome<unknown>>(call);
      ok(c.out);
      got[name] = { timers: c.delays.length, listeners: c.listeners };
    }
    // A validate job has two scheduler timers: the call's limit, then the run's own once it is on a worker.
    assert.deepEqual(got, {
      invoke: { timers: 1, listeners: 1 },
      validate: { timers: 2, listeners: 1 },
      compile: { timers: 2, listeners: 1 },
      wasm: { timers: 1, listeners: 1 },
    });
  } finally {
    await pool.close();
  }
});

test("a wasm build that is still loading adds nothing to a warm JS call", async () => {
  const gen = ensureGen();
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let held = false;
  const pool = (await makePool({
    size: 1,
    maxWorkers: 1,
    wasm: {
      bytes: async (n: string) => {
        if (!n.startsWith("js_runner")) {
          held = true;
          await gate;
        }
        return new Uint8Array(readFileSync(join(gen, n)));
      },
    },
  })) as unknown as CPool;
  try {
    ok(await pool.invoke(SRC, view(0), { deadlineMs: D }));
    const compiling = pool.wasmVerbs.compile(fixture("probe"), { recompile: false });
    await sleep(20);
    assert.ok(held, "the build is not loading");
    const c = await cost((signal) => pool.invoke(SRC, view(0), { deadlineMs: D, signal }));
    ok(c.out);
    assert.deepEqual([c.delays.length, c.listeners], [1, 1]);
    open();
    await compiling;
  } finally {
    open();
    await pool.close();
  }
});

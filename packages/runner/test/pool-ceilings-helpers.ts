// Shared by pool-ceilings.test.ts and fixtures/pool-ceilings-child.ts: a pool whose cold load can be held shut, and
// jobs of known byte cost. The ceiling under test is the smallest maxQueuedBytes (16 MiB), so every figure below is
// exact arithmetic on one 16 MiB buffer, never a loop on allocation. A job's cost is input + component or artifact
// + 2 x source.length (ADR 0023 section 8).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Outcome } from "./contract.ts";
import { ensureGen } from "./helpers.ts";
import { makePool, type PoolOpts } from "./pool-helpers.ts";

export const MiB = 1024 * 1024;
export const CEIL = 16 * MiB;
export const MAX_INPUT = 12 * MiB; // the pool's input cap
export const D = 20_000; // a job's own deadline where the test must not be ended by it

// What the ceilings tests call on the pool: the shared test Pool type predates signal and the wasm verbs.
export type Call = {
  deadlineMs: number;
  signal?: AbortSignal;
  imports?: Record<string, Record<string, unknown>>;
};
export type Wasm = { expectedSha256: string; fuel: number; memoryBytes: number };
export type CPool = {
  invoke(source: string, input: Uint8Array, o: Call): Promise<Outcome<Uint8Array>>;
  validate(source: string, o?: { signal?: AbortSignal }): Promise<Outcome<void>>;
  wasmVerbs: {
    compile(
      c: Uint8Array,
      o: { recompile: boolean; signal?: AbortSignal },
    ): Promise<Outcome<unknown>>;
    invoke(a: Uint8Array, i: Uint8Array, o: Call & Wasm): Promise<Outcome<Uint8Array>>;
  };
  close(): Promise<void>;
};
export const WASM_CALL: Wasm = {
  expectedSha256: "0".repeat(64),
  fuel: 1_000_000,
  memoryBytes: 32 * MiB,
};

// One buffer all the callers' views are cut from; the pool copies a view's own bytes only.
let shared: Uint8Array | undefined;
export const view = (n: number): Uint8Array => {
  shared ??= new Uint8Array(CEIL);
  return shared.subarray(0, n);
};

// A valid verb of exactly n UTF-16 units: a trailing comment pads it.
export function srcOf(n: number, body = "return 'ok'"): string {
  const head = `function invoke(input) { ${body} }//`;
  assert.ok(n >= head.length, `a source of ${n} units cannot hold the verb`);
  return head + " ".repeat(n - head.length);
}

// Two invoke jobs that together cost CEIL - leave bytes: a 12 MiB input and the rest.
export function fill(leave: number): { source: string; input: Uint8Array }[] {
  assert.ok(leave >= 0 && leave < 4 * MiB - 1000);
  const a = { source: srcOf(100), input: view(MAX_INPUT) };
  const restCost = CEIL - leave - (MAX_INPUT + 200);
  return [a, { source: srcOf(100), input: view(restCost - 200) }];
}

export const PENDING = Symbol("pending");
export const within = async <T>(p: Promise<T>, ms: number): Promise<T | typeof PENDING> => {
  let h: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<typeof PENDING>((r) => (h = setTimeout(() => r(PENDING), ms))),
    ]);
  } finally {
    clearTimeout(h);
  }
};
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// A refusal for capacity: unavailable, minted, the pool's text, and no Retry-After (ADR 0023 section 5).
export function assertCapacity(o: Outcome<unknown> | typeof PENDING, what: string) {
  assert.notEqual(
    o,
    PENDING,
    `${what}: still waiting; a call over a ceiling must be refused at once`,
  );
  const r = o as Outcome<unknown>;
  assert.ok(!r.ok, `${what}: the call was admitted over the ceiling`);
  assert.equal(r.error.code, "unavailable", what);
  assert.equal(r.error.minted, true, what);
  assert.equal(r.error.message, "the pool is at capacity", what);
  assert.equal(
    "retryAfterMs" in r.error,
    false,
    `${what}: a capacity refusal must not carry retryAfterMs`,
  );
}
export const refusedAtOnce = async (p: Promise<Outcome<unknown>>, what: string) =>
  assertCapacity(await within(p, 1000), what);

// Not refused: still waiting, or answered with anything but unavailable. A refusal is a microtask away, so 150 ms
// is a long wait for it.
export async function admitted(p: Promise<Outcome<unknown>>, what: string) {
  const r = await within(p, 150);
  if (r === PENDING) return;
  assert.ok(
    r.ok || r.error.code !== "unavailable",
    `${what}: refused ${JSON.stringify(!r.ok && r.error)}`,
  );
}

// A pool whose cold load waits on open(): the modules of js_runner are held, so every call waits in the load.
export async function gatedPool(opts: PoolOpts = {}) {
  const gen = ensureGen();
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let loading = 0;
  let broken = false; // true: the js_runner fetch rejects (a load failure)
  const pool = (await makePool({
    size: 1,
    maxWorkers: 1,
    ...opts,
    wasm: {
      bytes: async (n: string) => {
        if (n.startsWith("js_runner")) {
          loading++;
          await gate;
          if (broken) throw new Error("the source is down");
        }
        return new Uint8Array(readFileSync(join(gen, n)));
      },
    },
  })) as unknown as CPool;
  return {
    pool,
    open,
    loading: () => loading,
    breakLoad: (v: boolean) => {
      broken = v;
    },
  };
}

// A verb that waits on its worker until release(); `running` resolves once it is there.
// A failing test must not leave a parked job to run out its deadline in close(): releaseAll() frees every one.
const holds: (() => void)[] = [];
export const releaseAll = () => {
  for (const h of holds.splice(0)) h();
};
export function parked() {
  let release!: (v: Uint8Array) => void;
  let started!: () => void;
  const running = new Promise<void>((r) => (started = r));
  const gate = new Promise<Uint8Array>((r) => (release = r));
  holds.push(() => release(new TextEncoder().encode("held")));
  return {
    running,
    release: () => release(new TextEncoder().encode("held")),
    imports: {
      compose: {
        invoke: () => {
          started();
          return gate;
        },
      },
    },
  };
}
export const PARK = "function invoke(input) { return compose('v', ''); }";
export async function reach(running: Promise<void>) {
  assert.notEqual(await within(running, D), PENDING, "the job never reached its import");
}

// A warm one-worker pool: its modules are loaded and its worker is up.
export async function warmPool(opts: PoolOpts = {}) {
  const pool = (await makePool({ size: 1, maxWorkers: 1, ...opts })) as unknown as CPool;
  const o = await pool.invoke(srcOf(100), view(0), { deadlineMs: D });
  assert.ok(o.ok, "the warm-up call failed");
  return pool;
}

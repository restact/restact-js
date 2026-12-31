// The request deadline's signal reaches the pool (#240): an abort ends a job the way its own timer does. The signal is
// driven by hand, so no test reads a clock. `within` is only a backstop: `settled` turns a missing abort into a
// failure after 3 s, where a working one answers at once, and `reach` and `answers` turn a job that never starts or
// never answers into one after `D`, which leaves room for a replacement worker's boot under load.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Outcome } from "./contract.ts";
import { ensureGen } from "./helpers.ts";
import { bytes, fail, ok, text, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";
import { fixture, type WasmVerbs } from "./wasm-contract.ts";

// The pool's typed options with the signal: the shared test `Pool` type predates it.
type Sig = {
  deadlineMs: number;
  signal?: AbortSignal;
  imports?: Record<string, Record<string, unknown>>;
};
type SigPool = {
  invoke(source: string, input: Uint8Array, o: Sig): Promise<Outcome<Uint8Array>>;
  validate(source: string, o?: { signal?: AbortSignal }): Promise<Outcome<void>>;
  wasmVerbs: WasmVerbs & {
    invoke(a: Uint8Array, i: Uint8Array, o: Sig & Wasm): Promise<Outcome<Uint8Array>>;
    compile(
      c: Uint8Array,
      o: { recompile: boolean; signal?: AbortSignal },
    ): Promise<Outcome<unknown>>;
  };
  close(): Promise<void>;
};
type Wasm = { expectedSha256: string; fuel: number; memoryBytes: number };

const D = 8_000; // the jobs' own deadline: far past every abort here, and the longest a failing run waits
const PENDING = Symbol("pending");
const within = async <T>(p: Promise<T>, ms = 3_000): Promise<T | typeof PENDING> => {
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
const settled = async <T>(p: Promise<T>): Promise<T> => {
  const r = await within(p);
  assert.notEqual(r, PENDING, "the call is still waiting after its signal aborted");
  return r as T;
};
// A parked job reaches its import within its own deadline. A job that ends first never resolves `running`, and a
// warm worker keeps the process alive, so a missing start fails here instead of hanging the file.
const reach = async (running: Promise<void>) => {
  assert.notEqual(await within(running, D), PENDING, "the job never reached its import");
};
// A call with no abort, often on the worker started after one: it may wait for that worker's boot.
const answers = async <T>(p: Promise<T>): Promise<T> => {
  const r = await within(p, D);
  assert.notEqual(r, PENDING, "the call never answered");
  return r as T;
};

// A verb that is running on its worker and stays there until `release`: it calls an async import that waits.
function parked() {
  let release!: (v: Uint8Array) => void;
  let started!: () => void;
  const running = new Promise<void>((r) => (started = r));
  const gate = new Promise<Uint8Array>((r) => (release = r));
  return {
    running,
    release: () => release(bytes("held")),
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
const PARK = verb("return compose('v', '')");

// maxQueue 0 refuses every call on a cold pool (ADR 0023 section 8) and the refused call starts the load: retry,
// at most 60 times 100 ms, until the modules are loaded and one call answers.
async function warmUp(p: SigPool) {
  for (let i = 0; i < 60; i++) {
    const o = await p.invoke(verb("return 1"), bytes(""), { deadlineMs: D });
    if (o.ok) return;
    assert.equal(o.error.code, "unavailable");
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail("the pool never warmed");
}

async function withPool(opts: Parameters<typeof makePool>[0], fn: (p: SigPool) => Promise<void>) {
  const p = await makePool(opts);
  try {
    await fn(p as unknown as SigPool);
  } finally {
    await p.close();
  }
}

test("pool signal: an already-aborted signal is timeout, the verb never runs, even with a full queue", async () => {
  await withPool({ size: 1, maxWorkers: 1, maxQueue: 0 }, async (p) => {
    await warmUp(p); // a cold pool would refuse the busy call below for capacity, whatever the abort does
    const ran = { n: 0 };
    const spy = {
      compose: {
        invoke: () => {
          ran.n++;
          return bytes("x");
        },
      },
    };
    const aborted = AbortSignal.abort();
    const e = fail(
      await p.invoke(PARK, bytes(""), { deadlineMs: D, signal: aborted, imports: spy }),
    );
    assert.equal(e.code, "timeout");
    assert.equal(ran.n, 0);
    // With the one worker busy and no queue, a refusal by capacity would be `unavailable`; the abort comes first.
    const hold = parked();
    const busy = p.invoke(PARK, bytes(""), { deadlineMs: D, imports: hold.imports });
    await reach(hold.running);
    const e2 = fail(
      await p.invoke(PARK, bytes(""), { deadlineMs: D, signal: aborted, imports: spy }),
    );
    assert.equal(e2.code, "timeout");
    assert.equal(ran.n, 0);
    hold.release();
    assert.equal(text(ok(await busy)), "held");
  });
});

test("pool signal: aborting a queued job removes it from the queue at once and leaves the running job alone", async () => {
  await withPool({ size: 1, maxWorkers: 1, maxQueue: 1 }, async (p) => {
    const hold = parked();
    const a = p.invoke(PARK, bytes(""), { deadlineMs: D, imports: hold.imports });
    await reach(hold.running);
    const ctl = new AbortController();
    const b = p.invoke(verb("return 'b'"), bytes(""), { deadlineMs: D, signal: ctl.signal });
    await new Promise((r) => setImmediate(r)); // b has reached the queue
    ctl.abort(new DOMException("deadline", "TimeoutError"));
    assert.equal(fail(await settled(b)).code, "timeout");
    // b's slot is free again: a third call queues instead of being refused for capacity.
    const c = p.invoke(verb("return 'c'"), bytes(""), { deadlineMs: D });
    hold.release();
    assert.equal(text(ok(await a)), "held", "the running job is unaffected");
    assert.equal(text(ok(await c)), "c", "the freed queue slot was usable");
  });
});

test("pool signal: aborting a running job ends its worker, and the next job runs", async () => {
  await withPool({ size: 1, maxWorkers: 1 }, async (p) => {
    const hold = parked();
    const ctl = new AbortController();
    const a = p.invoke(PARK, bytes(""), {
      deadlineMs: D,
      signal: ctl.signal,
      imports: hold.imports,
    });
    await reach(hold.running);
    ctl.abort(new DOMException("deadline", "TimeoutError"));
    assert.equal(fail(await settled(a)).code, "timeout");
    assert.equal(
      text(ok(await answers(p.invoke(verb("return 'next'"), bytes(""), { deadlineMs: D })))),
      "next",
    );
  });
});

test("pool signal: a wasm run honours the signal: aborted already, and aborted while it holds a worker", async () => {
  await withPool({ size: 1, maxWorkers: 1 }, async (p) => {
    const compiled = await p.wasmVerbs.compile(fixture("probe"), { recompile: false });
    assert.ok(compiled.ok);
    const env = compiled.value as { artifact: Uint8Array; artifactSha256: string };
    const call = {
      expectedSha256: env.artifactSha256,
      fuel: 100_000_000_000,
      memoryBytes: 32 * 1024 * 1024,
      deadlineMs: D,
    };
    // Warm the runtime build, so the run below is on its worker and not in a cold load.
    const warm = await p.wasmVerbs.invoke(env.artifact, new Uint8Array([0, 1]), call);
    assert.ok(warm.ok);
    const pre = await p.wasmVerbs.invoke(env.artifact, new Uint8Array([0, 1]), {
      ...call,
      signal: AbortSignal.abort(),
    });
    assert.ok(!pre.ok);
    assert.equal(pre.error.code, "timeout", "an aborted signal is refused before the run");
    // Byte 5 calls compose.invoke, which waits: the run is in its worker when the abort lands.
    const hold = parked();
    const ctl = new AbortController();
    const loop = p.wasmVerbs.invoke(env.artifact, new Uint8Array([5, 1, 118]), {
      ...call,
      signal: ctl.signal,
      imports: hold.imports,
    });
    await reach(hold.running);
    ctl.abort(new DOMException("deadline", "TimeoutError"));
    const o = await settled(loop);
    assert.ok(!o.ok);
    assert.equal(o.error.code, "timeout");
    const again = await answers(p.wasmVerbs.invoke(env.artifact, new Uint8Array([0, 7]), call));
    assert.ok(again.ok, "the worker was replaced");
  });
});

test("pool signal: a queued compile and a queued validate leave the queue on abort, and an aborted one never starts", async () => {
  // maxQueue 2: the two queued calls below fill the queue, so a slot that stayed taken by an aborted one would
  // refuse the next call as `unavailable` (at capacity) instead of letting it queue.
  await withPool({ size: 1, maxWorkers: 1, maxQueue: 2 }, async (p) => {
    // Load the compiler once, so the compile below reaches the queue and is not in a cold load.
    assert.ok((await p.wasmVerbs.compile(fixture("probe"), { recompile: false })).ok);
    const hold = parked();
    const a = p.invoke(PARK, bytes(""), { deadlineMs: D, imports: hold.imports });
    await reach(hold.running);
    const c1 = new AbortController();
    const compile = p.wasmVerbs.compile(fixture("probe"), { recompile: false, signal: c1.signal });
    const c2 = new AbortController();
    const validate = p.validate("function invoke(i) { return i }", { signal: c2.signal });
    await new Promise((r) => setImmediate(r)); // both have reached the queue, which is now full
    c1.abort(new DOMException("deadline", "TimeoutError"));
    c2.abort(new DOMException("deadline", "TimeoutError"));
    const co = await settled(compile);
    assert.ok(!co.ok);
    assert.equal(co.error.code, "timeout");
    const vo = await settled(validate);
    assert.ok(!vo.ok);
    assert.equal(vo.error.code, "timeout");
    const pre = await p.validate("function invoke(i) { return i }", {
      signal: AbortSignal.abort(),
    });
    assert.ok(!pre.ok);
    assert.equal(pre.error.code, "timeout");
    // Both slots are free again while the running job still holds the worker: two more calls queue, neither is
    // refused for capacity, and both answer once the worker is released.
    const q1 = p.invoke(verb("return 'q1'"), bytes(""), { deadlineMs: D });
    const q2 = p.wasmVerbs.compile(fixture("probe"), { recompile: false });
    const early = await within(Promise.race([q1, q2]), 200);
    if (early !== PENDING) {
      const o = early as Outcome<unknown>;
      assert.ok(o.ok, `a freed queue slot was refused: ${JSON.stringify(!o.ok && o.error)}`);
    }
    hold.release();
    assert.equal(text(ok(await a)), "held");
    assert.equal(text(ok(await answers(q1))), "q1", "the first freed slot was usable");
    assert.ok((await answers(q2)).ok, "the second freed slot was usable");
  });
});

test("pool signal: an abort during the pool's cold load is timeout, and the pool answers the next call", async () => {
  // A source that holds the js runner's modules until released: the call is in the load, holding a queue
  // slot and no worker, when the abort lands.
  const gen = ensureGen();
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let loading = 0;
  const p = (await makePool({
    size: 1,
    maxWorkers: 1,
    maxQueue: 1, // the aborted call holds the one slot while it waits on the load
    wasm: {
      bytes: async (n: string) => {
        if (n.startsWith("js_runner")) {
          loading++;
          await gate;
        }
        return new Uint8Array(readFileSync(join(gen, n)));
      },
    },
  })) as unknown as SigPool;
  try {
    const ctl = new AbortController();
    const call = p.invoke(PARK, bytes(""), { deadlineMs: D, signal: ctl.signal });
    for (let i = 0; i < 1000 && loading === 0; i++) await new Promise((r) => setImmediate(r));
    assert.ok(loading > 0, "the call reached the cold load");
    ctl.abort(new DOMException("deadline", "TimeoutError"));
    assert.equal(
      fail(await settled(call)).code,
      "timeout",
      "the abort ends the call during the load",
    );
    open();
    // maxQueue 1: had the aborted job kept its slot in the load, this call would be refused.
    assert.equal(
      text(ok(await answers(p.invoke(verb("return 'next'"), bytes(""), { deadlineMs: D })))),
      "next",
    );
  } finally {
    open();
    await p.close();
  }
});

test("pool signal: the abort listener is on the signal while the job lives and gone after every way it ends", async () => {
  await withPool({ size: 1, maxWorkers: 1 }, async (p) => {
    const abortListeners = (s: AbortSignal) => getEventListeners(s, "abort").length;
    // Finished normally.
    const hold = parked();
    const done = new AbortController();
    const a = p.invoke(PARK, bytes(""), {
      deadlineMs: D,
      signal: done.signal,
      imports: hold.imports,
    });
    await reach(hold.running);
    assert.equal(abortListeners(done.signal), 1, "listening while the job runs");
    hold.release();
    ok(await a);
    assert.equal(abortListeners(done.signal), 0, "removed when the job settles");
    // Ended by the abort itself.
    const h2 = parked();
    const ab = new AbortController();
    const b = p.invoke(PARK, bytes(""), { deadlineMs: D, signal: ab.signal, imports: h2.imports });
    await reach(h2.running);
    assert.equal(abortListeners(ab.signal), 1);
    ab.abort(new DOMException("deadline", "TimeoutError"));
    await settled(b);
    assert.equal(abortListeners(ab.signal), 0);
    // Ended by its own timer: the signal outlives the job. The listener is on by the next macrotask (a warm call is
    // handed over after invoke returns), and the 300 ms timer may fire before a fresh worker reaches the import, so
    // the test does not wait for it to run.
    const h3 = parked();
    const late = new AbortController();
    const c = p.invoke(PARK, bytes(""), {
      deadlineMs: 300,
      signal: late.signal,
      imports: h3.imports,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(abortListeners(late.signal), 1);
    assert.equal(fail(await c).code, "timeout");
    assert.equal(abortListeners(late.signal), 0);
  });
});

test("pool signal: a signal that is not an AbortSignal is a host-error, before anything runs", async () => {
  await withPool({}, async (p) => {
    for (const bad of [{}, "abort", 1, null, { aborted: false, addEventListener() {} }]) {
      const e = fail(
        await p.invoke(verb("return 1"), bytes(""), {
          deadlineMs: D,
          signal: bad as unknown as AbortSignal,
        }),
      );
      assert.equal(e.code, "host-error", JSON.stringify(bad));
    }
    const w = await p.wasmVerbs.compile(fixture("probe"), { recompile: false });
    assert.ok(w.ok);
    const env = w.value as { artifact: Uint8Array; artifactSha256: string };
    const o = await p.wasmVerbs.invoke(env.artifact, new Uint8Array([0]), {
      expectedSha256: env.artifactSha256,
      fuel: 1_000_000,
      memoryBytes: 32 * 1024 * 1024,
      deadlineMs: D,
      signal: {} as unknown as AbortSignal,
    });
    assert.ok(!o.ok);
    assert.equal(o.error.code, "host-error");
  });
});

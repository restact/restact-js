// ADR 0023 section 8 and slice 3: on the Node pool, maxQueue counts jobs queued and jobs waiting on the cold load,
// maxQueuedBytes counts their input, component or artifact, and source; both are reserved before any copy and released
// at hand-over. Over either, a call is `unavailable` before it starts. Executors are not such a ceiling.
// A cold pool here has its js_runner modules held shut (gatedPool), so a call waits in the load. Allocations: one
// 16 MiB buffer cut into views (pool-ceilings-helpers.ts), plus the pool's copies of the admitted calls (at most
// 16 MiB at a time). A pool is created per test with size 1 and maxWorkers 1 and closed in a finally.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Outcome } from "./contract.ts";
import { bytes, fail, ok, text } from "./invoke-helpers.ts";
import {
  admitted,
  assertCapacity,
  CEIL,
  type CPool,
  D,
  fill,
  gatedPool,
  MAX_INPUT,
  MiB,
  PARK,
  PENDING,
  parked,
  reach,
  refusedAtOnce,
  releaseAll,
  sleep,
  srcOf,
  view,
  WASM_CALL,
  warmPool,
  within,
} from "./pool-ceilings-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const CHILD = fileURLToPath(new URL("fixtures/pool-ceilings-child.ts", import.meta.url));
const child = (scenario: string, flags: string[] = []) => {
  const r = spawnSync(process.execPath, [...flags, CHILD, scenario], {
    timeout: 60_000,
    killSignal: "SIGKILL",
    encoding: "utf8",
  });
  if (r.error || r.signal)
    assert.fail(`${scenario}: no exit within 60 s (${r.error?.message ?? r.signal}): ${r.stderr}`);
  assert.equal(r.status, 0, `${scenario}: child failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
};

// Runs fn on a gated pool; the gate is opened and the pool closed whatever happens.
async function cold(
  opts: Parameters<typeof gatedPool>[0],
  fn: (g: Awaited<ReturnType<typeof gatedPool>>) => Promise<void>,
) {
  const g = await gatedPool(opts);
  try {
    await fn(g);
  } finally {
    g.open();
    releaseAll();
    await g.pool.close();
  }
}
async function onWarm(opts: Parameters<typeof warmPool>[0], fn: (p: CPool) => Promise<void>) {
  const p = await warmPool(opts);
  try {
    await fn(p);
  } finally {
    releaseAll();
    await p.close();
  }
}
const run = (
  p: CPool,
  j: { source: string; input: Uint8Array },
  o: { signal?: AbortSignal; deadlineMs?: number } = {},
) => p.invoke(j.source, j.input, { deadlineMs: o.deadlineMs ?? D, signal: o.signal });
// Both jobs of a ceiling-sized fill are admitted: neither is refused. Returns them.
async function room(p: CPool, what: string) {
  const jobs = fill(0).map((j) => run(p, j));
  for (const [i, j] of jobs.entries()) await admitted(j, `${what}, job ${i}`);
  return jobs;
}
const allOk = async (jobs: Promise<unknown>[]) => {
  for (const j of jobs) ok((await j) as never);
};

// 1. The option.
test("pool ceilings: maxQueuedBytes accepts undefined, the 16 MiB floor, the largest safe integer and the 256 MiB default", async () => {
  for (const v of [undefined, 16 * MiB, Number.MAX_SAFE_INTEGER, 268_435_456]) {
    const p = await makePool({ maxQueuedBytes: v });
    await p.close();
  }
});

test("pool ceilings: a maxQueuedBytes that is not a number is a TypeError naming the option", async () => {
  for (const v of ["268435456", null, {}, true, 1n, []]) {
    await assert.rejects(
      () => makePool({ maxQueuedBytes: v as never }),
      (e: Error) => e instanceof TypeError && /maxQueuedBytes/.test(e.message),
      String(typeof v),
    );
  }
});

test("pool ceilings: a maxQueuedBytes that is not an integer, below 16 MiB or above the largest safe integer is a RangeError naming the option and the range", async () => {
  const bad = [1.5, Number.NaN, Infinity, -Infinity, 0, -1, 16 * MiB - 1, 2 ** 53, 1e300];
  for (const v of bad) {
    await assert.rejects(
      () => makePool({ maxQueuedBytes: v }),
      (e: Error) =>
        e instanceof RangeError &&
        /maxQueuedBytes/.test(e.message) &&
        /16(,|_)?777(,|_)?216|16 MiB/.test(e.message) &&
        /9(,|_)?007(,|_)?199(,|_)?254(,|_)?740(,|_)?991|MAX_SAFE_INTEGER|2\^53/.test(e.message),
      String(v),
    );
  }
});

// 2. Refusal before any copy or post, for each of the four calls.
test("pool ceilings: over the byte ceiling each of invoke, validate, compile and wasm invoke is unavailable at once, copies nothing and posts nothing", () => {
  const o = child("refuse");
  for (const name of ["invoke", "validate", "compile", "wasmInvoke"]) {
    const r = o[name];
    assert.equal(
      r.settled,
      true,
      `${name}: still waiting after 1.5 s; the call was admitted over the ceiling`,
    );
    assert.equal(r.code, "unavailable", name);
    assert.equal(r.minted, true, name);
    assert.equal(r.message, "the pool is at capacity", name);
    assert.equal(r.retry, false, `${name}: a capacity refusal must not carry retryAfterMs`);
    assert.ok(r.ms < 100, `${name}: refused after ${r.ms} ms`);
    assert.ok(
      r.copied < 256 * 1024,
      `${name}: ${r.copied} bytes of the caller's data were copied before the refusal`,
    );
  }
  assert.equal(
    o.jobsPosted,
    4,
    "a refused call was posted to a worker; only the four admitted calls may be",
  );
  // Both ceilings are reserved before any copy: a warm call over maxQueue is refused before its input is copied.
  const w = o.warmQueue;
  assert.equal(
    w.settled,
    true,
    "warm maxQueue: still waiting; the call was admitted over maxQueue",
  );
  assert.equal(w.code, "unavailable");
  assert.equal(w.message, "the pool is at capacity");
  assert.equal(w.retry, false);
  assert.ok(
    w.copied < 256 * 1024,
    `warm maxQueue: ${w.copied} bytes of the caller's input were copied before the refusal`,
  );
});

// Both ceilings are reserved before any copy, also for calls started in the same turn: the first two are still between
// their reservation and the queue when the third asks.
test("pool ceilings: three calls in one turn on a warm idle pool with maxQueue 1: the first two answer, the third is refused before its input is copied", () => {
  const o = child("burst") as {
    settled: boolean;
    ok?: boolean;
    code?: string;
    message?: string;
    retry?: boolean;
    copied: number;
  }[];
  assert.equal(o.length, 3, "the scenario did not report three calls");
  for (const i of [0, 1]) {
    assert.equal(o[i]?.settled, true, `call ${i}: never answered`);
    assert.equal(o[i]?.ok, true, `call ${i} was refused: ${o[i]?.message}`);
  }
  const third = o[2];
  assert.equal(third?.settled, true, "the third call never answered");
  assert.equal(third?.code, "unavailable");
  assert.equal(third?.message, "the pool is at capacity");
  assert.equal(third?.retry, false);
  assert.ok(
    (third?.copied ?? Number.MAX_SAFE_INTEGER) < 256 * 1024,
    `the third call copied ${third?.copied} bytes of its input before the refusal`,
  );
});

// A failed copy (a detached view) gives back what the call reserved: the place in maxQueue is observable.
test("pool ceilings: a call whose input cannot be copied releases its reservation", async () => {
  await cold({ maxQueue: 1 }, async (g) => {
    const detached = new Uint8Array(8);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    const o = await within(g.pool.invoke(srcOf(100), detached, { deadlineMs: D }), 2000);
    assert.notEqual(o, PENDING, "the detached view's call never ended");
    const r = o as Outcome<Uint8Array>;
    assert.equal(r.ok, false);
    assert.equal(fail(r).code, "host-error");
    // The cold pool admits one waiting call under maxQueue 1: the failed call's place must be free again.
    await admitted(run(g.pool, { source: srcOf(100), input: view(10) }), "after the failed copy");
  });
});

// 3. What is counted. The two fillers cost CEIL - leave; the call under test costs leave (admitted) or leave + 1.
test("pool ceilings: an invoke costs its input plus twice its source length: admitted at the ceiling, refused one byte over, and the admitted one runs", async () => {
  await cold({ maxQueuedBytes: CEIL }, async (g) => {
    const leave = 1_000_000;
    const filled = fill(leave).map((j) => run(g.pool, j));
    const source = srcOf(5000); // 10,000 bytes
    await refusedAtOnce(run(g.pool, { source, input: view(leave - 10_000 + 1) }), "one byte over");
    const exact = run(g.pool, { source, input: view(leave - 10_000) });
    await admitted(exact, "exactly at the ceiling");
    g.open();
    await allOk([...filled, exact]);
  });
});

test("pool ceilings: a validate costs twice its source length", async () => {
  await cold({ maxQueuedBytes: CEIL }, async (g) => {
    fill(6000).map((j) => run(g.pool, j));
    // Counting the source once would admit this one (3001 <= 6000); counting it twice refuses it (6002).
    await refusedAtOnce(g.pool.validate(srcOf(3001)), "validate of 3001 units");
    await admitted(g.pool.validate(srcOf(3000)), "validate of 3000 units");
  });
});

test("pool ceilings: a compile costs its component's byteLength", async () => {
  await cold({ maxQueuedBytes: CEIL }, async (g) => {
    fill(1_500_000).map((j) => run(g.pool, j));
    await refusedAtOnce(
      g.pool.wasmVerbs.compile(view(1_500_001), { recompile: false }),
      "one byte over",
    );
    await admitted(
      g.pool.wasmVerbs.compile(view(1_500_000), { recompile: false }),
      "exactly at the ceiling",
    );
  });
});

test("pool ceilings: a wasm invoke costs its artifact's byteLength plus its input", async () => {
  await cold({ maxQueuedBytes: CEIL }, async (g) => {
    fill(1_000_000).map((j) => run(g.pool, j));
    const call = { ...WASM_CALL, deadlineMs: D };
    await refusedAtOnce(
      g.pool.wasmVerbs.invoke(view(600_000), view(400_001), call),
      "one byte over",
    );
    await admitted(
      g.pool.wasmVerbs.invoke(view(600_000), view(400_000), call),
      "exactly at the ceiling",
    );
  });
});

// 4. Release on every path; each is shown by a pair of calls that costs the whole ceiling being admitted afterwards.
test("pool ceilings: a job's bytes are released at hand-over, while the job still runs", async () => {
  await cold({ maxQueuedBytes: CEIL }, async (g) => {
    const hold = parked();
    // A parked job of 12 MiB + its source, and a second job that makes the two cost the ceiling exactly.
    const aCost = MAX_INPUT + 2 * PARK.length;
    const a = g.pool.invoke(PARK, view(MAX_INPUT), { deadlineMs: D, imports: hold.imports });
    const b = { source: srcOf(100), input: view(CEIL - aCost - 200) };
    const bRun = run(g.pool, b);
    // The same cost as the first job: refused while both wait in the cold load.
    const same = { source: srcOf(PARK.length), input: view(MAX_INPUT) };
    await refusedAtOnce(
      run(g.pool, same),
      "a job of the first job's cost while the ceiling is reached",
    );
    g.open();
    await reach(hold.running); // the first job is on its worker; the second is queued behind it
    const x = run(g.pool, same);
    await admitted(x, "the first job's bytes after its hand-over, while it still runs");
    hold.release();
    assert.equal(text(ok(await a)), "held");
    await allOk([bRun, x]);
  });
});

test("pool ceilings: a job's bytes are released when its deadline ends it in the queue", async () => {
  await onWarm({ maxQueuedBytes: CEIL }, async (p) => {
    const hold = parked();
    const a = p.invoke(PARK, bytes(""), { deadlineMs: D, imports: hold.imports });
    await reach(hold.running);
    const doomed = fill(0).map((j) => run(p, j, { deadlineMs: 300 }));
    await refusedAtOnce(p.invoke(srcOf(100), view(1), { deadlineMs: D }), "the ceiling is reached");
    for (const d of doomed) assert.equal(fail(await d).code, "timeout");
    const queued = await room(p, "after two queued jobs timed out");
    hold.release();
    ok(await a);
    await allOk(queued);
  });
});

test("pool ceilings: a job's bytes are released when an abort ends it in the queue", async () => {
  await onWarm({ maxQueuedBytes: CEIL }, async (p) => {
    const hold = parked();
    const a = p.invoke(PARK, bytes(""), { deadlineMs: D, imports: hold.imports });
    await reach(hold.running);
    const ctl = new AbortController();
    const doomed = fill(0).map((j) => run(p, j, { signal: ctl.signal }));
    await refusedAtOnce(p.invoke(srcOf(100), view(1), { deadlineMs: D }), "the ceiling is reached");
    await sleep(50);
    ctl.abort(new DOMException("deadline", "TimeoutError"));
    for (const d of doomed) assert.equal(fail(await d).code, "timeout");
    const queued = await room(p, "after two queued jobs were aborted");
    hold.release();
    ok(await a);
    await allOk(queued);
  });
});

test("pool ceilings: a job's bytes are released when an abort ends it during the cold load", async () => {
  await cold({ maxQueuedBytes: CEIL }, async (g) => {
    const ctl = new AbortController();
    const doomed = fill(0).map((j) => run(g.pool, j, { signal: ctl.signal }));
    await refusedAtOnce(
      g.pool.invoke(srcOf(100), view(1), { deadlineMs: D }),
      "the ceiling is reached",
    );
    await sleep(50);
    ctl.abort(new DOMException("deadline", "TimeoutError"));
    for (const d of doomed) assert.equal(fail(await d).code, "timeout");
    const next = await room(g.pool, "after two cold-waiting jobs were aborted");
    g.open();
    await allOk(next);
  });
});

test("pool ceilings: a job's bytes are released when its deadline ends it during the cold load", async () => {
  await cold({ maxQueuedBytes: CEIL }, async (g) => {
    const doomed = fill(0).map((j) => run(g.pool, j, { deadlineMs: 300 }));
    await refusedAtOnce(
      g.pool.invoke(srcOf(100), view(1), { deadlineMs: D }),
      "the ceiling is reached",
    );
    for (const d of doomed) assert.equal(fail(await d).code, "timeout");
    const next = await room(g.pool, "after two cold-waiting jobs timed out");
    g.open();
    await allOk(next);
  });
});

test("pool ceilings: a job's bytes are released when the cold load fails", async () => {
  await cold({ maxQueuedBytes: CEIL }, async (g) => {
    g.breakLoad(true);
    const doomed = fill(0).map((j) => run(g.pool, j));
    await refusedAtOnce(
      g.pool.invoke(srcOf(100), view(1), { deadlineMs: D }),
      "the ceiling is reached",
    );
    await sleep(50);
    g.open();
    for (const d of doomed) assert.equal(fail(await d).code, "unavailable");
    g.breakLoad(false); // a failed load is retried, not cached
    const next = await room(g.pool, "after the load failed");
    await allOk(next);
  });
});

// 5. maxQueue counts jobs waiting on the cold load.
test("pool ceilings: maxQueue 1 admits one call waiting on the cold load and refuses the second at once", async () => {
  await cold({ maxQueue: 1 }, async (g) => {
    const first = g.pool.invoke(srcOf(100), view(0), { deadlineMs: D });
    await admitted(first, "the first call");
    await refusedAtOnce(g.pool.invoke(srcOf(100), view(0), { deadlineMs: D }), "the second call");
    g.open();
    ok(await first);
    // The load is done: the next call is handed over in the turn it is admitted.
    ok(await g.pool.invoke(srcOf(100), view(0), { deadlineMs: D }));
  });
});

test("pool ceilings: maxQueue 0 refuses every call on a cold pool, the refused call still starts the load, and a call after the load answers", async () => {
  await cold({ maxQueue: 0 }, async (g) => {
    await refusedAtOnce(g.pool.invoke(srcOf(100), view(0), { deadlineMs: D }), "the first call");
    await refusedAtOnce(g.pool.validate(srcOf(100)), "a validate while the load is held");
    await refusedAtOnce(
      g.pool.wasmVerbs.compile(view(10), { recompile: false }),
      "a compile while the load is held",
    );
    for (let i = 0; i < 100 && g.loading() === 0; i++) await sleep(10);
    assert.ok(
      g.loading() > 0,
      "the refused call did not start the load; the pool would never warm",
    );
    g.open();
    // At most 60 tries, 100 ms apart: calls are refused while the modules compile, and answer once they are loaded.
    let answered = false;
    for (let i = 0; i < 60 && !answered; i++) {
      const o = await g.pool.invoke(srcOf(100), view(0), { deadlineMs: D });
      if (o.ok) answered = true;
      else {
        assertCapacity(o, "a call while the modules load");
        await sleep(100);
      }
    }
    assert.ok(answered, "the pool never warmed");
    // A job handed over in the turn it is admitted never counts: the idle worker runs this one with maxQueue 0.
    assert.equal(text(ok(await g.pool.invoke(srcOf(100), view(0), { deadlineMs: D }))), "ok");
  });
});

// 6. Executors are not a ceiling.
test("pool ceilings: with every executor busy and room in the queue, a call queues and ends at its own deadline as timeout", async () => {
  await onWarm({ maxQueuedBytes: CEIL }, async (p) => {
    const hold = parked();
    const a = p.invoke(PARK, bytes(""), { deadlineMs: D, imports: hold.imports });
    await reach(hold.running);
    const t0 = performance.now();
    const q = await within(
      run(p, { source: srcOf(100), input: view(1000) }, { deadlineMs: 700 }),
      5000,
    );
    assert.notEqual(q, PENDING);
    assert.equal(
      fail(q as never).code,
      "timeout",
      "a call that finds no free executor must queue, not be refused",
    );
    assert.ok(performance.now() - t0 >= 600, "the call ended before its deadline");
    hold.release();
    ok(await a);
  });
});

test("pool ceilings: a composed child over the byte ceiling is unavailable and its parent keeps running", async () => {
  // size 1 and maxWorkers 1: the parent is blocked in its import, so two queued jobs fill the ceiling exactly.
  await onWarm({ maxQueuedBytes: CEIL }, async (p) => {
    let child: Outcome<Uint8Array> | undefined;
    let reached!: () => void;
    const inImport = new Promise<void>((r) => (reached = r));
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const imports = {
      compose: {
        invoke: async () => {
          reached();
          await gate;
          // Recorded, not asserted here: a throw in an import would end the parent for another reason.
          child = await p.invoke(srcOf(100), bytes("c"), { deadlineMs: 1500 });
          return bytes("parent-done");
        },
      },
    };
    const parent = p.invoke(PARK, bytes(""), { deadlineMs: D, imports });
    await reach(inImport);
    const queued = await room(p, "behind the blocked parent");
    go();
    assert.equal(text(ok(await parent)), "parent-done", "the parent must keep running");
    assert.ok(child, "the child call never ended");
    assertCapacity(child, "the composed child");
    await allOk(queued);
  });
});

// 7. close() with a hung call and a queue. The queued jobs' bytes are not observable afterwards (a closed pool
// refuses everything); the scheduler suite shows the release.
test("pool ceilings: close() with a hung call and a queue refuses the queue, ends the hung call at its deadline and resolves", async () => {
  const p = await warmPool({ maxQueuedBytes: CEIL });
  const hang = { compose: { invoke: () => new Promise<Uint8Array>(() => {}) } };
  const t0 = performance.now();
  const hung = p.invoke(PARK, bytes(""), { deadlineMs: 1500, imports: hang });
  await sleep(300);
  const queued = fill(0).map((j) => run(p, j));
  await sleep(50);
  const closing = p.close();
  for (const q of queued) {
    const o = await within(q, 1000);
    assert.notEqual(o, PENDING, "a queued call was still waiting after close()");
    const e = fail(o as never);
    assert.equal(e.code, "unavailable");
    assert.equal(e.message, "the pool is closed");
  }
  assert.equal(fail(await hung).code, "timeout");
  assert.ok(performance.now() - t0 >= 1400, "the hung call ended before its deadline");
  assert.notEqual(await within(closing, 5000), PENDING, "close() did not resolve");
});

// 8. References dropped at hand-over.
test("pool ceilings: after a job is handed to its worker the pool holds no copy of its input", () => {
  const o = child("dropped", ["--expose-gc"]);
  assert.equal(o.ok, true);
  assert.ok(
    o.extra < MiB,
    `the pool kept ${o.extra} bytes of the input after hand-over, through ${o.attempts} collections`,
  );
});

// With every slot lost no call can be served, whatever the ceilings say: the answer names the operator, and a capacity
// refusal would have the core send Retry-After (#365). __lateEnd keeps the killed worker's end unobserved. The call that
// loses the slot is parked in an import and ended by an abort: a worker still running at its deadline can end the call by
// its own clock before the pool's timer fires, and a worker that finished its call is kept, not killed (#837).
const LOST = "operator: every executor slot is lost; restart the host process";
const allLost = async (p: CPool) => {
  const counts = () => (p as unknown as { executors: { lost: number } }).executors.lost;
  const until = performance.now() + D;
  while (counts() !== 1) {
    assert.ok(performance.now() < until, "the slot was never lost: the test proved nothing");
    await sleep(20);
  }
};
const operator = async (p: Promise<Outcome<unknown>>, what: string) => {
  const o = await within(p, 1000);
  assert.notEqual(o, PENDING, what + ": still waiting");
  const e = fail(o as Outcome<unknown>);
  assert.deepEqual([e.code, e.message], ["unavailable", LOST], what);
  assert.equal("retryAfterMs" in e, false, what);
};

test("pool ceilings: with every slot lost, a wasm call whose build is not loaded gets the operator refusal under maxQueue 0", async () => {
  const p = (await makePool({
    size: 1,
    maxWorkers: 1,
    maxQueue: 0,
    __lateEnd: 60_000,
  } as never)) as unknown as CPool;
  try {
    // maxQueue 0 refuses every call until the first one's load is done.
    const until = performance.now() + D;
    while (!(await p.validate(srcOf(100))).ok) {
      assert.ok(performance.now() < until, "the pool never warmed");
      await sleep(20);
    }
    const held = parked();
    const stop = new AbortController();
    const first = p.invoke(PARK, view(0), {
      deadlineMs: 60_000,
      imports: held.imports,
      signal: stop.signal,
    });
    await reach(held.running);
    stop.abort();
    assert.equal(fail(await first).code, "timeout");
    await allLost(p);
    await operator(p.wasmVerbs.compile(view(8), { recompile: false }), "compile");
    await operator(
      p.wasmVerbs.invoke(view(8), view(0), { deadlineMs: D, ...WASM_CALL }),
      "wasm invoke",
    );
  } finally {
    releaseAll();
    await p.close();
  }
});

test("pool ceilings: with every slot lost and the byte ceiling held by queued calls, a call gets the operator refusal", async () => {
  await onWarm({ maxQueuedBytes: CEIL, __lateEnd: 60_000 } as never, async (p) => {
    const held = parked();
    const stop = new AbortController();
    const first = p.invoke(PARK, view(0), {
      deadlineMs: 60_000,
      imports: held.imports,
      signal: stop.signal,
    });
    await reach(held.running);
    const queued = fill(0).map((j) => run(p, j, { deadlineMs: 60_000 }));
    await refusedAtOnce(run(p, { source: srcOf(100), input: view(0) }), "before the loss");
    stop.abort();
    assert.equal(fail(await first).code, "timeout");
    await allLost(p);
    for (const q of queued)
      assert.equal(await within(q, 0), PENDING, "a queued call ended: its bytes are free");
    await operator(run(p, { source: srcOf(100), input: view(0) }), "invoke");
    await operator(p.validate(srcOf(100)), "validate");
  });
});

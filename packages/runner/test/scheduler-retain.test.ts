// Executors above `size` that a deep compose tree started stay up, idle, after the tree ends and are reaped on an idle timer
// (restact-js #619, ADR 0003). Fake executor and fake time; no thread, no wasm. Every start is counted by the factory.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "./contract.ts";
import { bytes } from "./invoke-helpers.ts";
import {
  FakeClock,
  fakeFactory,
  finish,
  flush,
  type JobSpec,
  makeSched,
  type Sched,
} from "./scheduler-helpers.ts";

// A reused executor's bridge ids keep counting; a repeated id is a protocol breach.
const ids = new WeakMap<object, number>();
const nextId = (e: object) => {
  const n = (ids.get(e) ?? 0) + 1;
  ids.set(e, n);
  return n;
};

const DEPTH = 8;
const SIZE = 2;

// One depth-n compose chain: frame i imports compose, whose handler submits frame i+1 to the same scheduler under the
// same tree. Each frame is driven on the executor that holds it; the leaf finishes, then the frames unwind.
async function chain(
  s: Sched,
  f: ReturnType<typeof fakeFactory>,
  run: string,
  depth: number,
): Promise<Outcome<Uint8Array>> {
  const frame = (i: number): Promise<Outcome<Uint8Array>> => {
    const imports: JobSpec["imports"] =
      i + 1 < depth
        ? {
            compose: {
              invoke: async () => {
                const r = await frame(i + 1);
                if (!r.ok) throw new Error("child failed: " + r.error.code);
                return r.value;
              },
            },
          }
        : undefined;
    return s.submit({
      kind: "run",
      source: run + ":c" + i,
      input: bytes(""),
      imports,
      deadlineMs: 60_000,
      tree: { token: run, tenant: "anon" },
    } as never);
  };
  const holder = (i: number) => {
    const e = f.execs.find(
      (x) => x.busy && (x.sent.at(-1) as { source: string }).source === run + ":c" + i,
    );
    assert.ok(e, "no executor holds frame " + i + "; the chain did not reach its depth");
    return e;
  };
  const root = frame(0);
  await flush();
  for (let i = 0; i + 1 < depth; i++) {
    const e = holder(i);
    e.bridge(nextId(e));
    await flush();
  }
  holder(depth - 1).done();
  await flush();
  for (let i = depth - 2; i >= 0; i--) {
    holder(i).done();
    await flush();
  }
  return root;
}

test("scheduler retention: a depth-8 chain run twice at size 2 starts no executor the second time", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: SIZE, maxWorkers: DEPTH, factory: f, clock });

  const first = await chain(t.s, f, "r1", DEPTH);
  assert.ok(first.ok, "the first chain did not complete: " + JSON.stringify(first));
  const afterFirst = f.attempts;
  assert.ok(
    afterFirst >= DEPTH,
    "the first chain started " + afterFirst + " executors: the test proved nothing",
  );

  const second = await chain(t.s, f, "r2", DEPTH);
  assert.ok(second.ok, "the second chain did not complete: " + JSON.stringify(second));
  assert.equal(
    f.attempts,
    afterFirst,
    "the second chain started " + (f.attempts - afterFirst) + " executors: the surplus was killed",
  );
  f.check();
  await finish(t, clock);
});

test("scheduler retention: the surplus is idle and counted live right after the tree, and is reaped back to size after the idle grace", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: SIZE, maxWorkers: DEPTH, factory: f, clock });

  const r = await chain(t.s, f, "r1", DEPTH);
  assert.ok(r.ok, "the chain did not complete: " + JSON.stringify(r));
  assert.ok(f.attempts >= DEPTH, "the chain started too few executors: the test proved nothing");
  assert.deepEqual(
    t.counts(),
    { live: DEPTH, spare: DEPTH, lost: 0, backingOff: 0 },
    "the surplus did not stay up idle after the tree ended",
  );
  assert.equal(
    f.execs.filter((e) => e.endCalls > 0).length,
    0,
    "an executor was ended when the tree ended",
  );

  // Retention is bounded. ASSUMED: the idle grace is under ten minutes; the option name and default are the implementer's.
  await clock.advance(10 * 60_000);
  assert.deepEqual(
    t.counts(),
    { live: SIZE, spare: SIZE, lost: 0, backingOff: 0 },
    "the surplus was not reaped back to size after the idle grace",
  );
  assert.equal(
    f.execs.filter((e) => e.endCalls > 0).length,
    DEPTH - SIZE,
    "the reaper ended the wrong number of executors",
  );

  // The pool still works after the reap, on the executors it kept.
  const before = f.attempts;
  const again = await chain(t.s, f, "r2", 2);
  assert.ok(again.ok, "a call after the reap failed");
  assert.equal(f.attempts, before, "a depth-2 chain after the reap started an executor");
  f.check();
  await finish(t, clock);
});

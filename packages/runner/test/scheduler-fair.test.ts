// Fair queueing per caller key in the scheduler (ADR 0023 amendment 2026-12-04, #301): at most maxRunningPerKey trees of one
// tenant run at once (default size - 1), a free place goes to the tenant whose last start is oldest, and a job waiting on
// the cap never blocks the queue behind it. Fake executor and fake clock; a job is named by its source.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes } from "./invoke-helpers.ts";
import {
  code,
  FakeClock,
  finish,
  flush,
  type JobSpec,
  kinds,
  makeSched,
  type Tree,
  tracedFactory,
} from "./scheduler-helpers.ts";

const A = "a".repeat(16);
const B = "b".repeat(16);
const C = "c".repeat(16);
const D = "d".repeat(16);
const E = "e".repeat(16);
const never = (n: number) => n.toString(16).padStart(16, "0"); // a distinct caller key per n
const tree = (tenant: string, token: string, nested?: boolean): Tree =>
  nested === undefined ? { token, tenant } : { token, tenant, nested };

function hold() {
  let release!: () => void;
  const gate = new Promise<Uint8Array>((r) => {
    release = () => r(bytes("v"));
  });
  return { release, imports: { compose: { invoke: () => gate } } as JobSpec["imports"] };
}

async function setup(o: {
  size: number;
  maxWorkers?: number;
  maxQueue?: number;
  maxRunningPerKey?: number;
}) {
  const clock = new FakeClock();
  const tf = tracedFactory();
  const t = await makeSched({ ...o, factory: tf.f, clock });
  // submit by name; the job's tree is the second argument.
  const go = (name: string, tr?: Tree, extra: JobSpec = {}) =>
    t.submit({ source: name, correlationId: "c-" + name, tree: tr, ...extra });
  const end = async (name: string) => {
    tf.execOf(name).done();
    await flush();
  };
  return { clock, tf, t, go, end };
}

test("fair: calls with no tree start in submit order, as before", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 1 });
  const jobs = ["k1", "k2", "k3", "k4"].map((n) => go(n));
  await flush();
  for (const n of ["k1", "k2", "k3"]) await end(n);
  await end("k4");
  assert.deepEqual(tf.starts(), ["k1", "k2", "k3", "k4"], "keyless order changed");
  assert.deepEqual(
    jobs.map((j) => code(j.value)),
    ["ok", "ok", "ok", "ok"],
  );
  await finish(t, clock);
});

// An open host (no principal provider) sends a token and no tenant: there are no callers to tell apart, so no per-key cap.
const openTree = (token: string, nested?: boolean) =>
  (nested === undefined ? { token } : { token, nested }) as unknown as Tree;

test("fair: roots whose tree names no tenant are not capped: at size 2 two start at once, in submit order", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2 });
  const jobs = [go("o1", openTree("to1")), go("o2", openTree("to2"))];
  await flush();
  assert.deepEqual(tf.starts(), ["o1", "o2"], "a tenant-less root waited on a per-key share");
  await end("o1");
  await end("o2");
  assert.deepEqual(
    jobs.map((j) => code(j.value)),
    ["ok", "ok"],
  );
  await finish(t, clock);
});

test("fair: a tenant-less root does not hold the anonymous tenant's share", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2 });
  go("o1", openTree("to1"));
  go("n1", tree("anon", "tn1"));
  await flush();
  assert.deepEqual(
    tf.starts(),
    ["o1", "n1"],
    "the anonymous tenant was charged for an open host's root",
  );
  await end("o1");
  await end("n1");
  await finish(t, clock);
});

test("fair: the keyless calls are one group in the order, so a key that never started goes ahead of them", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 1 });
  go("k1");
  await flush();
  go("k2"); // queued first, but keyless just started
  go("a1", tree(A, "ta1"));
  await flush();
  assert.deepEqual(tf.starts(), ["k1"], "a queued job started beside a full pool");
  await end("k1");
  assert.deepEqual(
    tf.starts(),
    ["k1", "a1"],
    "the keyless group did not count as a key that just started",
  );
  await end("a1");
  assert.deepEqual(tf.starts(), ["k1", "a1", "k2"]);
  await end("k2");
  await finish(t, clock);
});

test("fair: a key at its cap is skipped, and another key starts on the free place at once", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2 });
  go("a1", tree(A, "ta1"));
  go("a2", tree(A, "ta2"));
  await flush();
  assert.deepEqual(tf.starts(), ["a1"], "a second root of the key at size - 1 started");
  go("b1", tree(B, "tb1"));
  await flush();
  assert.deepEqual(tf.starts(), ["a1", "b1"], "the capped job held up another key's call");
  await end("b1");
  await end("a1");
  assert.deepEqual(tf.starts(), ["a1", "b1", "a2"], "a2 did not start once a1 ended");
  await end("a2");
  await finish(t, clock);
});

test("fair: one key alone is not work-conserving: a place stays idle while its second call waits", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2 });
  go("a1", tree(A, "ta1"));
  const a2 = go("a2", tree(A, "ta2"));
  await flush();
  await clock.advance(5_000);
  assert.equal(a2.done, false);
  assert.deepEqual(tf.starts(), ["a1"], "the idle place was given to the same key");
  assert.equal(tf.f.execs.filter((e) => e.busy).length, 1);
  await end("a1");
  assert.deepEqual(tf.starts(), ["a1", "a2"], "a2 did not start when a1 ended");
  await end("a2");
  await finish(t, clock);
});

test("fair: one key's calls start in submit order", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2 });
  for (const n of ["a1", "a2", "a3", "a4"]) go(n, tree(A, "t" + n));
  await flush();
  assert.deepEqual(tf.starts(), ["a1"], "more than size - 1 roots of one key started");
  for (const n of ["a1", "a2", "a3"]) await end(n);
  assert.deepEqual(tf.starts(), ["a1", "a2", "a3", "a4"]);
  await end("a4");
  await finish(t, clock);
});

test("fair: the pick is the key whose last start is oldest, a newcomer first", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2, maxRunningPerKey: 1 });
  go("a1", tree(A, "ta1"));
  go("b1", tree(B, "tb1"));
  await flush();
  go("a2", tree(A, "ta2"));
  go("a3", tree(A, "ta3"));
  go("b2", tree(B, "tb2"));
  go("c1", tree(C, "tc1"));
  await flush();
  assert.deepEqual(tf.starts(), ["a1", "b1"], "a place was free beyond size");
  await end("b1");
  assert.deepEqual(
    tf.starts().slice(2),
    ["c1"],
    "a newcomer did not get the place that freed (b2 or a2 did)",
  );
  await end("a1");
  assert.deepEqual(
    tf.starts().slice(3),
    ["a2"],
    "A, whose last start is older than B's, must start before b2",
  );
  await end("c1");
  assert.deepEqual(tf.starts().slice(4), ["b2"], "b2 did not follow once c1 ended");
  await end("a2");
  await end("b2");
  await end("a3");
  await finish(t, clock);
});

for (const size of [2, 1]) {
  test(
    "fair: a nested child of a blocked root starts at once at the cap (size " + size + ")",
    async () => {
      const { clock, tf, t, go, end } = await setup({ size, maxWorkers: 9 });
      const h = hold();
      const root = go("root", tree(A, "ta"), { imports: h.imports });
      await flush();
      tf.execOf("root").bridge(1);
      await flush();
      const child = go("child", tree(A, "ta", true));
      await flush();
      assert.deepEqual(
        tf.starts(),
        ["root", "child"],
        "the child waited behind its own blocked parent",
      );
      await end("child");
      assert.equal(code(child.value), "ok");
      h.release();
      await flush();
      await end("root");
      assert.equal(code(root.value), "ok");
      await finish(t, clock);
    },
  );
}

test("fair: a frame of a tree that holds an executor starts at once even without nested", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2, maxWorkers: 9 });
  const h = hold();
  go("root", tree(A, "ta"), { imports: h.imports });
  await flush();
  tf.execOf("root").bridge(1);
  await flush();
  go("child", tree(A, "ta")); // same token, not marked nested: the held token is enough
  await flush();
  assert.deepEqual(
    tf.starts(),
    ["root", "child"],
    "a frame of a held tree waited on its own key's cap",
  );
  await end("child");
  h.release();
  await flush();
  await end("root");
  await finish(t, clock);
});

test("fair: a nested job whose token is not held here starts at once, and the key's next root then waits", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2, maxWorkers: 9 });
  // a1 puts A at its cap (size - 1 = 1), so only the nested exemption lets n1 in.
  go("a1", tree(A, "ta1"));
  await flush();
  go("n1", tree(A, "tx", true)); // its root runs on another scheduler, so tx is not held here
  await flush();
  assert.deepEqual(tf.starts(), ["a1", "n1"], "a nested job waited on its key's cap");
  const r = go("a2", tree(A, "ta2"));
  await flush();
  assert.equal(r.done, false);
  assert.deepEqual(tf.starts(), ["a1", "n1"], "a root of the key started beside the capped key");
  await end("n1");
  assert.deepEqual(tf.starts(), ["a1", "n1"], "a2 started while a1 still held the key's share");
  await end("a1");
  assert.deepEqual(
    tf.starts(),
    ["a1", "n1", "a2"],
    "the key's next root did not start once the share freed",
  );
  await end("a2");
  await finish(t, clock);
});

test("fair: a non-nested root with a new token waits at the cap (the negative control for the child cases)", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2, maxWorkers: 9 });
  const h = hold();
  go("root", tree(A, "ta"), { imports: h.imports });
  await flush();
  tf.execOf("root").bridge(1);
  await flush();
  go("other", tree(A, "tb")); // a different tree of the same key
  await flush();
  assert.deepEqual(
    tf.starts(),
    ["root"],
    "a second tree of the key started while the first is blocked",
  );
  h.release();
  await flush();
  await end("root");
  assert.deepEqual(tf.starts(), ["root", "other"]);
  await end("other");
  await finish(t, clock);
});

test("fair: a depth-3 nested chain at size 2 starts at every level and unwinds ok", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2, maxWorkers: 9 });
  const h0 = hold();
  const h1 = hold();
  const r0 = go("r0", tree(A, "ta"), { imports: h0.imports });
  await flush();
  tf.execOf("r0").bridge(1);
  await flush();
  const r1 = go("r1", tree(A, "ta", true), { imports: h1.imports });
  await flush();
  tf.execOf("r1").bridge(1);
  await flush();
  const r2 = go("r2", tree(A, "ta", true));
  await flush();
  assert.deepEqual(tf.starts(), ["r0", "r1", "r2"], "a level of the chain did not start");
  await end("r2");
  h1.release();
  await flush();
  await end("r1");
  h0.release();
  await flush();
  await end("r0");
  assert.deepEqual(
    [r0, r1, r2].map((j) => code(j.value)),
    ["ok", "ok", "ok"],
  );
  await finish(t, clock);
});

test("fair: a capped job ends timeout at its own deadline, leaves the running call alone, and the key's next root starts at once", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2 });
  const a1 = go("a1", tree(A, "ta1"));
  const a2 = go("a2", tree(A, "ta2"), { deadlineMs: 1000 });
  await flush();
  assert.deepEqual(tf.starts(), ["a1"], "a2 was not capped, so its deadline proves nothing");
  await clock.advance(999);
  assert.equal(a2.done, false);
  await clock.advance(1);
  assert.equal(code(a2.value), "timeout");
  assert.equal(a1.done, false, "the running call was disturbed");
  assert.equal(tf.execOf("a1").endCalls, 0);
  const a3 = go("a3", tree(A, "ta3"));
  await flush();
  await end("a1");
  assert.deepEqual(tf.starts(), ["a1", "a3"], "the expired job still stood in the key's line");
  await end("a3");
  assert.equal(code(a3.value), "ok");
  await finish(t, clock);
});

test("fair: a capped job's abort ends it timeout and takes it out of the queue", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2 });
  go("a1", tree(A, "ta1"));
  const ac = new AbortController();
  const a2 = go("a2", tree(A, "ta2"), { signal: ac.signal });
  await flush();
  assert.deepEqual(tf.starts(), ["a1"], "a2 was not capped, so its abort proves nothing");
  ac.abort();
  await flush();
  assert.equal(code(a2.value), "timeout");
  await end("a1");
  assert.deepEqual(tf.starts(), ["a1"], "an aborted job started");
  await finish(t, clock);
});

test("fair: a capped job holds a queue place; another key's call runs on the free place and a third that must wait is refused", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2, maxQueue: 1 });
  go("a1", tree(A, "ta1"));
  const a2 = go("a2", tree(A, "ta2"));
  await flush();
  assert.deepEqual(tf.starts(), ["a1"], "a2 was not capped, so the queue bound proves nothing");
  assert.equal(a2.done, false);
  // The way the pool admits a call: reserve(n, wouldWait(tree), tree), then submit with the reservation.
  const tb = tree(B, "tb1");
  assert.equal(t.wouldWait(tb), false, "a free place and a queue of capped jobs: B would not wait");
  const rb = t.reserve(0, t.wouldWait(tb), tb);
  assert.ok(rb, "the capped job's queue place kept B's call out of the pool");
  go("b1", tb, { reservation: rb });
  await flush();
  assert.deepEqual(tf.starts(), ["a1", "b1"], "the capped job's queue place kept B's call out");
  const tc = tree(C, "tc1");
  assert.equal(t.wouldWait(tc), true, "size is full: C would wait");
  assert.equal(t.reserve(0, t.wouldWait(tc), tc), undefined, "the queue place is the capped job's");
  const c1 = go("c1", tc); // size is full and the queue holds a2
  await flush();
  assert.equal(code(c1.value), "unavailable");
  assert.match(String(c1.value && !c1.value.ok && c1.value.error.message), /capacity/);
  await end("b1");
  await end("a1");
  await end("a2");
  await finish(t, clock);
});

test("fair: wouldWait is true for a root of a key at its cap and false for another key, a nested job and a keyless call", async () => {
  const { clock, t, go, end } = await setup({ size: 2 });
  go("a1", tree(A, "ta1"));
  await flush();
  assert.equal(t.wouldWait(tree(A, "ta2")), true, "a root of the key at its cap would not wait");
  assert.equal(t.wouldWait(tree(B, "tb1")), false, "another key would wait on a free place");
  assert.equal(
    t.wouldWait(tree(A, "tx", true)),
    false,
    "a nested job of a token not held here would wait",
  );
  assert.equal(t.wouldWait(tree(A, "ta1")), false, "a frame of a held tree would wait");
  assert.equal(t.wouldWait(), false, "a keyless call would wait");
  await end("a1");
  await finish(t, clock);
});

test("fair: wouldWait is false for another key while a place is free, though a capped job is queued", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2 });
  go("a1", tree(A, "ta1"));
  const a2 = go("a2", tree(A, "ta2"));
  await flush();
  assert.equal(a2.done, false);
  assert.deepEqual(tf.starts(), ["a1"], "a2 was not capped, so the queue proves nothing");
  assert.equal(t.wouldWait(tree(B, "tb1")), false, "a queue of capped jobs made B wait");
  assert.equal(t.wouldWait(), false, "a queue of capped jobs made a keyless call wait");
  assert.equal(t.wouldWait(tree(A, "ta3")), true, "a third root of the capped key would not wait");
  await end("a1");
  await end("a2");
  await finish(t, clock);
});

// The order is least-recently-started with a bounded memory of idle keys and a watermark (ADR 0023 amendment 2026-12-04):
// a key with no record ranks at the watermark, which only rises, so a queued job's wait is bounded.
const CALLERS = /^[cde]\d+$/;

test("fair: three keys that each re-send as the last call ends do not starve a composed child of a fourth", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2, maxWorkers: 9 });
  const h = hold();
  go("c1", tree(C, "c1"));
  go("d1", tree(D, "d1"));
  await flush();
  go("ra", tree(A, "ta"), { imports: h.imports, deadlineMs: 45_000 });
  await flush();
  await end("c1"); // ra takes the freed place
  go("c2", tree(C, "c2"));
  await flush();
  tf.execOf("ra").bridge(1); // ra blocks; c2 takes the room
  await flush();
  go("child", tree(A, "ta", true), { deadlineMs: 44_000 });
  await flush();
  go("e1", tree(E, "e1"));
  await flush();
  const keys: Record<string, string> = { c: C, d: D, e: E };
  const sent: Record<string, number> = { c: 2, d: 1, e: 1 };
  let rounds = 0;
  while (!tf.starts().includes("child") && rounds < 12) {
    rounds++;
    await clock.advance(3_000);
    const busy = new Set(
      tf.f.execs.filter((e) => e.busy).map((e) => (e.sent.at(-1) as { source: string }).source),
    );
    const name = tf.starts().find((s) => busy.has(s) && CALLERS.test(s)); // the longest-running caller job
    if (name === undefined)
      assert.fail("no caller job is running; started: " + tf.starts().join(","));
    await end(name);
    const k = name.charAt(0);
    const next = (sent[k] ?? 0) + 1;
    sent[k] = next;
    go(k + next, tree(keys[k] ?? "", k + next));
    await flush();
  }
  assert.ok(
    tf.starts().includes("child"),
    "the composed child never started in " + rounds + " rounds; started: " + tf.starts().join(","),
  );
  assert.ok(
    rounds <= 6,
    "the child waited " + rounds + " rounds behind keys that had just started",
  );
  await end("child");
  h.release();
  await flush();
  await end("ra");
  await finish(t, clock);
});

test("fair: a stream of never-seen keys cannot hold a queued job back past the memory's bound", async () => {
  // size 1, maxQueue 4, maxWorkers 1: the memory of idle keys holds 5, so the 6th idle key evicts the first and raises the
  // watermark above a1's start. Each newcomer is queued before the last call ends, so it is a newcomer every time.
  const { clock, tf, t, go, end } = await setup({ size: 1, maxWorkers: 1, maxQueue: 4 });
  const bound = 4 + 1;
  go("a1", tree(A, "ta1"));
  await flush();
  go("a2", tree(A, "ta2"));
  await flush();
  assert.deepEqual(tf.starts(), ["a1"]);
  let cur = "a1";
  let n = 0;
  while (cur !== "a2" && n < 3 * bound) {
    n++;
    go("k" + n, tree(never(n), "k" + n));
    await end(cur);
    cur = tf.starts().at(-1) as string;
  }
  const at = tf.starts().indexOf("a2");
  assert.ok(
    at >= 0,
    "a2 never started behind " + n + " newcomers; started: " + tf.starts().join(","),
  );
  assert.ok(at > 1, "a2 started before any newcomer, which the order forbids");
  assert.ok(
    at <= bound + 4,
    "a2 waited behind " + (at - 1) + " newcomers, past the memory bound " + bound,
  );
  await end("a2");
  await finish(t, clock);
});

test("fair: a key that started recently and went idle ranks behind a newcomer and ahead of a later start", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 1 });
  go("b1", tree(B, "tb1"));
  await flush();
  await end("b1"); // B is idle now, last started first
  go("a1", tree(A, "ta1"));
  await flush();
  go("b2", tree(B, "tb2"));
  go("c1", tree(C, "tc1"));
  go("a2", tree(A, "ta2"));
  await flush();
  await end("a1");
  assert.deepEqual(tf.starts().slice(2), ["c1"], "a key that started recently beat a newcomer");
  await end("c1");
  assert.deepEqual(
    tf.starts().slice(3),
    ["b2"],
    "an idle key lost its place: its start (1) is older than A's (2)",
  );
  await end("b2");
  assert.deepEqual(tf.starts().slice(4), ["a2"]);
  await end("a2");
  await finish(t, clock);
});

test("fair: idle keys come back in last-start order, and newcomers still go ahead of them while the memory is not full", async () => {
  // maxQueue 4 + maxWorkers 1: the memory holds 5. Three idle keys and x are remembered; four newcomers fill it without
  // evicting one, so none of them may raise the order's floor over the returning keys.
  const { clock, tf, t, go, end } = await setup({ size: 1, maxWorkers: 1, maxQueue: 4 });
  const key = (n: number) => tree(never(100 + n), "k" + n);
  for (const n of [1, 2, 3]) {
    go("k" + n, key(n));
    await flush();
    await end("k" + n);
  }
  go("x", tree(never(200), "tx"));
  await flush();
  for (const n of [3, 2, 1]) go("k" + n + "b", tree(never(100 + n), "k" + n + "b")); // back in reverse
  go("q1", tree(never(301), "q1"));
  await flush();
  await end("x");
  for (const n of [2, 3, 4]) {
    go("q" + n, tree(never(300 + n), "q" + n)); // each one new while the last runs
    await end("q" + (n - 1));
  }
  await end("q4");
  await end("k1b");
  await end("k2b");
  assert.deepEqual(
    tf.starts(),
    ["k1", "k2", "k3", "x", "q1", "q2", "q3", "q4", "k1b", "k2b", "k3b"],
    "the keys did not return in last-start order behind the newcomers",
  );
  await end("k3b");
  await finish(t, clock);
});

test("fair: a newcomer starts before a key that holds a queued job and a recent start", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 1 });
  go("b1", tree(B, "tb1"));
  go("b2", tree(B, "tb2"));
  await flush();
  go("c1", tree(C, "tc1")); // submitted last
  await flush();
  await end("b1");
  assert.deepEqual(tf.starts(), ["b1", "c1"], "a key that just started went ahead of a newcomer");
  await end("c1");
  await end("b2");
  assert.deepEqual(tf.starts(), ["b1", "c1", "b2"]);
  await finish(t, clock);
});

test("fair: a root reserved in the same turn counts toward its key before it is submitted", async () => {
  const { clock, t } = await setup({ size: 2 });
  assert.equal(t.wouldWait(tree(A, "ta1")), false, "an idle key would wait");
  const r1 = t.reserve(0, false, tree(A, "ta1"));
  assert.ok(r1, "a reservation was refused");
  assert.equal(t.wouldWait(tree(A, "ta2")), true, "the first root in transit was not counted");
  assert.equal(t.wouldWait(tree(B, "tb1")), false, "another key saw a key it does not share");
  r1.release();
  assert.equal(t.wouldWait(tree(A, "ta2")), false, "a released reservation still counted");
  await finish(t, clock);
});

test("fair: maxRunningPerKey equal to size lets one key hold every place, and the order still holds", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2, maxRunningPerKey: 2 });
  go("a1", tree(A, "ta1"));
  go("a2", tree(A, "ta2"));
  await flush();
  assert.deepEqual(tf.starts(), ["a1", "a2"], "the cap was not off at maxRunningPerKey = size");
  go("a3", tree(A, "ta3"));
  go("b1", tree(B, "tb1"));
  await flush();
  await end("a1");
  assert.deepEqual(
    tf.starts().slice(2),
    ["b1"],
    "with the cap off the order must still favour the key that waited",
  );
  await end("a2");
  await end("b1");
  await end("a3");
  await finish(t, clock);
});

test("fair: at size 1 a newcomer takes the next place: starts are a1, b1, a2, a3", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 1 });
  go("a1", tree(A, "ta1"));
  go("a2", tree(A, "ta2"));
  go("a3", tree(A, "ta3"));
  go("b1", tree(B, "tb1"));
  await flush();
  await end("a1");
  assert.deepEqual(tf.starts(), ["a1", "b1"], "the key that waited did not get the next place");
  for (const n of ["b1", "a2"]) await end(n);
  await end("a3");
  assert.deepEqual(tf.starts(), ["a1", "b1", "a2", "a3"]);
  await finish(t, clock);
});

test("fair: close() resolves capped queued jobs unavailable", async () => {
  const { clock, tf, t, go } = await setup({ size: 2 });
  go("a1", tree(A, "ta1"));
  const a2 = go("a2", tree(A, "ta2"));
  await flush();
  assert.deepEqual(tf.starts(), ["a1"], "a2 was not capped, so close() proves nothing");
  const closing = t.close();
  await flush();
  assert.equal(code(a2.value), "unavailable");
  await clock.advance(120_000);
  await closing;
});

test("fair: no new event kind, and no event carries a tenant or a token", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2, maxWorkers: 3 });
  go("a1", tree(A, "token-secret-1"));
  const a2 = go("a2", tree(A, "token-secret-2"));
  go("b1", tree(B, "token-secret-3"));
  await flush();
  assert.equal(a2.done, false, "a2 was not capped, so the scenario proves nothing");
  assert.deepEqual(tf.starts(), ["a1", "b1"], "b1 did not take the free place");
  tf.execOf("b1").crash("exit"); // an executor-lost event
  await flush();
  const known = [
    "start-failed",
    "backoff-entered",
    "backoff-left",
    "executor-lost",
    "slot-lost",
    "slot-recovered",
    "protocol-breach",
    "all-slots-lost",
    "compose-stalled",
  ];
  assert.ok(t.events.length > 0, "no event was raised");
  for (const k of kinds(t.events)) assert.ok(known.includes(k), "an event kind was added: " + k);
  const text = JSON.stringify(t.events);
  for (const s of [A, B, "token-secret"]) assert.ok(!text.includes(s), "an event carries " + s);
  await end("a1");
  await end("a2");
  await finish(t, clock);
});

test("fair: a surplus executor is reaped though a capped job is queued", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 1, maxWorkers: 3 });
  const h = hold();
  const root = go("root", tree(A, "ta"), { imports: h.imports });
  await flush();
  tf.execOf("root").bridge(1);
  await flush();
  const child = go("child", tree(A, "ta", true)); // a second executor: live is 2, size is 1
  const other = go("other", tree(A, "tb")); // capped by the held tree
  await flush();
  assert.deepEqual(tf.starts(), ["root", "child"], "the key's second tree was not capped");
  assert.equal(t.counts().live, 2);
  const childExec = tf.execOf("child");
  await end("child");
  assert.equal(code(child.value), "ok");
  assert.equal(t.counts().live, 2);
  await clock.advance(30_000); // the idle grace
  assert.equal(childExec.endCalls, 1, "the surplus executor was kept for a job that cannot start");
  assert.equal(t.counts().live, 1);
  h.release();
  await flush();
  await end("root");
  assert.equal(code(root.value), "ok");
  assert.deepEqual(tf.starts(), ["root", "child", "other"]);
  await end("other");
  assert.equal(code(other.value), "ok");
  await finish(t, clock);
});

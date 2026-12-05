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
  go("n1", tree(A, "tx", true)); // its root runs on another scheduler
  await flush();
  assert.deepEqual(tf.starts(), ["n1"], "a nested job waited on the cap");
  const r = go("a2", tree(A, "ta2"));
  await flush();
  assert.equal(r.done, false);
  assert.deepEqual(tf.starts(), ["n1"], "the nested job did not count toward its key");
  await end("n1");
  assert.deepEqual(tf.starts(), ["n1", "a2"]);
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
  go("b1", tree(B, "tb1"));
  await flush();
  assert.deepEqual(tf.starts(), ["a1", "b1"], "the capped job's queue place kept B's call out");
  const c1 = go("c1", tree(C, "tc1")); // size is full and the queue holds a2
  await flush();
  assert.equal(code(c1.value), "unavailable");
  assert.match(String(c1.value && !c1.value.ok && c1.value.error.message), /capacity/);
  await end("b1");
  await end("a1");
  await end("a2");
  await finish(t, clock);
});

test("fair: wouldWait is true for a root of a key at its cap and false for another key, a nested job and a keyless call", async () => {
  const { clock, tf, t, go, end } = await setup({ size: 2 });
  go("a1", tree(A, "ta1"));
  await flush();
  assert.equal(t.wouldWait(tree(A, "ta2")), true, "a root of the key at its cap would not wait");
  assert.equal(t.wouldWait(tree(B, "tb1")), false, "another key would wait on a free place");
  assert.equal(t.wouldWait(tree(A, "ta1", true)), false, "a nested job would wait");
  assert.equal(t.wouldWait(tree(A, "ta1")), false, "a frame of a held tree would wait");
  assert.equal(t.wouldWait(), false, "a keyless call would wait");
  await end("a1");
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
  ];
  assert.ok(t.events.length > 0, "no event was raised");
  for (const k of kinds(t.events)) assert.ok(known.includes(k), "an event kind was added: " + k);
  const text = JSON.stringify(t.events);
  for (const s of [A, B, "token-secret"]) assert.ok(!text.includes(s), "an event carries " + s);
  await end("a1");
  await end("a2");
  await finish(t, clock);
});

test("fair: a done with only capped jobs queued ends a surplus executor", async () => {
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

// ADR 0023 section 8, slice 3, at the scheduler: a job's bytes count while it is queued and are released at hand-over
// and on every way it settles first; a refusal for capacity carries no retryAfterMs. Fake executor, fake time.
// ASSUMED SURFACE (see scheduler-helpers.ts): createScheduler({ maxQueuedBytes }) and SchedulerJob.bytes. If the
// pool reserves outside the scheduler, retarget makeSched in one place; the accounting asserted here stays.
import assert from "node:assert/strict";
import { test } from "node:test";
import { code, FakeClock, fakeFactory, finish, flush, makeSched } from "./scheduler-helpers.ts";

const ALL_LOST_MESSAGE = "operator: every executor slot is lost; restart the host process";

const CAPACITY = "the pool is at capacity";
const refusal = (w: { done: boolean; value?: unknown }) => {
  assert.equal(w.done, true, "the call was not answered at once");
  const o = w.value as { ok: boolean; error?: { code: string; message: string; minted: boolean } };
  assert.equal(o.ok, false);
  return o.error as NonNullable<typeof o.error>;
};
const capacity = (w: { done: boolean; value?: unknown }, what: string) => {
  const e = refusal(w);
  assert.equal(e.code, "unavailable", what);
  assert.equal(e.message, CAPACITY, what);
  assert.equal(e.minted, true, what);
  assert.equal("retryAfterMs" in e, false, `${what}: capacity carries no retryAfterMs`);
};

// size 1, ceiling 1000: one job runs (900 bytes, handed over at once), and the queue may hold 1000 more.
async function setup(extra: { maxQueue?: number } = {}) {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({
    size: 1,
    maxWorkers: 1,
    maxQueuedBytes: 1000,
    factory: f,
    clock,
    ...extra,
  });
  const running = t.submit({ bytes: 900, correlationId: "run" });
  await flush();
  assert.equal(
    f.execs[0]?.sent.length,
    1,
    "the first job was not handed to the executor: the test proved nothing",
  );
  return { clock, f, t, running };
}

test("scheduler ceilings: queued bytes up to the ceiling are admitted and one byte over is refused at once, with nothing sent", async () => {
  const { clock, f, t } = await setup();
  const q1 = t.submit({ bytes: 600, correlationId: "q1" });
  const over = t.submit({ bytes: 401, correlationId: "over" });
  await flush();
  capacity(over, "401 over 600 queued");
  assert.equal(q1.done, false);
  const q2 = t.submit({ bytes: 400, correlationId: "q2" });
  const full = t.submit({ bytes: 1, correlationId: "full" });
  await flush();
  assert.equal(q2.done, false, "a job that fits exactly was refused");
  capacity(full, "one byte over a full queue");
  assert.equal(f.execs[0]?.sent.length, 1, "a queued or refused job reached the executor early");
  await finish(t, clock);
});

test("scheduler ceilings: a job's bytes are released when it is handed to an executor", async () => {
  const { clock, f, t } = await setup();
  const q1 = t.submit({ bytes: 600 });
  const q2 = t.submit({ bytes: 400 });
  await flush();
  f.execs[0]?.done(); // the running job ends: q1 is handed over, and its 600 bytes are free
  await flush();
  assert.equal(f.execs[0]?.sent.length, 2, "q1 was not handed over");
  const n = t.submit({ bytes: 600 });
  const more = t.submit({ bytes: 1 });
  await flush();
  assert.equal(n.done, false, "q1's bytes were still counted after hand-over");
  capacity(more, "one byte over the 400 + 600 queued");
  assert.equal(q1.done || q2.done, false);
  await finish(t, clock);
});

test("scheduler ceilings: a job's bytes are released when its deadline ends it in the queue", async () => {
  const { clock, t } = await setup();
  const q = t.submit({ bytes: 1000, deadlineMs: 500 });
  await flush();
  const full = t.submit({ bytes: 1 });
  await flush(); // a refusal is settled in a microtask
  capacity(full, "a full queue");
  await clock.advance(500);
  assert.equal(code(q.value), "timeout");
  const n = t.submit({ bytes: 1000 });
  await flush();
  assert.equal(n.done, false, "the timed-out job's bytes were still counted");
  await finish(t, clock);
});

test("scheduler ceilings: a job's bytes are released when an abort ends it in the queue", async () => {
  const { clock, t } = await setup();
  const ctl = new AbortController();
  const q = t.submit({ bytes: 1000, signal: ctl.signal });
  await flush();
  const full = t.submit({ bytes: 1 });
  await flush(); // a refusal is settled in a microtask
  capacity(full, "a full queue");
  ctl.abort(new DOMException("deadline", "TimeoutError"));
  await flush();
  assert.equal(code(q.value), "timeout");
  const n = t.submit({ bytes: 1000 });
  await flush();
  assert.equal(n.done, false, "the aborted job's bytes were still counted");
  await finish(t, clock);
});

test("scheduler ceilings: a job's bytes are released when its executor fails to start, and the backoff refusal carries retryAfterMs", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  f.throwOn = () => new Error("start failed");
  const t = await makeSched({ size: 1, maxWorkers: 1, maxQueuedBytes: 1000, factory: f, clock });
  const a = t.submit({ bytes: 1000, correlationId: "a" }); // its start throws: nothing ran
  await flush();
  assert.equal(f.attempts, 1, "the factory was never asked to start: the test proved nothing");
  assert.equal(code(a.value), "unavailable");
  // a's 1000 bytes are free: this one is refused for the backoff, not for capacity.
  const b = t.submit({ bytes: 1000, correlationId: "b" });
  await flush();
  const e = refusal(b) as { message: string; retryAfterMs?: number };
  assert.notEqual(e.message, CAPACITY, "the failed start's bytes were still counted");
  assert.equal(typeof e.retryAfterMs, "number", "a refusal for the backoff carries retryAfterMs");
  const c = t.submit({ bytes: 1000, correlationId: "c" });
  await flush();
  assert.notEqual(
    refusal(c).message,
    CAPACITY,
    "the backoff-refused job's bytes were still counted",
  );
  await finish(t, clock);
});

test("scheduler ceilings: with every executor busy and room in the queue, a job queues and ends at its own deadline as timeout", async () => {
  const { clock, t } = await setup();
  const q = t.submit({ bytes: 10, deadlineMs: 700 });
  await clock.advance(699);
  assert.equal(q.done, false, "a job with room was refused while every executor was busy");
  await clock.advance(1);
  assert.equal(code(q.value), "timeout");
  await finish(t, clock);
});

test("scheduler ceilings: a job handed over in the turn it is admitted never counts toward maxQueue", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 1, maxQueue: 0, factory: f, clock });
  const a = t.submit({ bytes: 10 });
  await flush();
  assert.equal(f.execs[0]?.sent.length, 1, "maxQueue 0 refused a job that had a free executor");
  assert.equal(a.done, false);
  const b = t.submit({ bytes: 10 });
  await flush();
  capacity(b, "a job that needs the queue under maxQueue 0");
  await finish(t, clock);
});

// Reservations a job holds when the scheduler refuses it at the door are released: the bytes (ceiling 1000) are
// observable as room for a new reserve().
test("scheduler ceilings: a reservation held by a job refused because the scheduler is closed is released", async () => {
  const { clock, t } = await setup();
  await finish(t, clock);
  const held = t.reserve(1000);
  assert.ok(held, "the ceiling was not free to take 1000 bytes: the test proved nothing");
  const o = t.submit({ bytes: 1000, reservation: held });
  await flush();
  assert.equal(refusal(o).message, "the pool is closed");
  assert.ok(t.reserve(1000), "the refused job's reservation was never released");
});

test("scheduler ceilings: a reservation held by a job whose request was already aborted is released", async () => {
  const { clock, t } = await setup();
  const held = t.reserve(1000);
  assert.ok(held, "the ceiling was not free to take 1000 bytes: the test proved nothing");
  assert.equal(t.reserve(1), undefined, "the reservation did not count: the test proved nothing");
  const ctl = new AbortController();
  ctl.abort(new DOMException("deadline", "TimeoutError"));
  const o = t.submit({ bytes: 1000, reservation: held, signal: ctl.signal });
  await flush();
  assert.equal(o.done, true, "an aborted job was not answered at once");
  assert.equal(code(o.value), "timeout");
  assert.ok(t.reserve(1000), "the aborted job's reservation was never released");
  await finish(t, clock);
});

test("scheduler ceilings: close() refuses a queued job and releases its bytes", async () => {
  const { clock, t } = await setup();
  const q = t.submit({ bytes: 1000 });
  await flush();
  assert.equal(q.done, false, "the job was not queued: the test proved nothing");
  assert.equal(t.reserve(1), undefined, "the queued job's bytes did not count");
  await finish(t, clock);
  assert.equal(refusal(q).message, "the pool is closed");
  assert.ok(t.reserve(1000), "a closed scheduler kept the queued job's bytes");
});

// The pool reserves with wouldWait() and then reserve(); with every slot lost the answer must be the operator's, which
// carries no Retry-After, not the retryable capacity refusal.
test("scheduler ceilings: with every slot lost and maxQueue 0, a call that reserves as the pool does gets the operator refusal", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" }); // the killed executor's end never comes: the slot is lost
  const t = await makeSched({ size: 1, maxWorkers: 1, maxQueue: 0, factory: f, clock });
  const a = t.submit({ deadlineMs: 1000 });
  await flush();
  assert.equal(f.execs.length, 1, "no executor started: the test proved nothing");
  await clock.advance(2000);
  assert.equal(code(a.value), "timeout");
  assert.equal(t.counts().lost, 1, "the slot was not lost: the test proved nothing");
  const reservation = t.reserve(10, t.wouldWait());
  const o = reservation ? t.submit({ bytes: 10, reservation }) : undefined;
  if (!o)
    assert.fail(
      "reserve refused a call on a pool whose every slot is lost: it reports capacity, not the operator",
    );
  await flush();
  const e = refusal(o);
  assert.equal(e.message, ALL_LOST_MESSAGE);
  assert.equal("retryAfterMs" in e, false, "the operator refusal carries no retryAfterMs");
  await finish(t, clock);
});

// A parent blocked in an import frees its place in size: a child is admitted, not queued, so maxQueue 0 does not refuse it.
test("scheduler ceilings: a child admitted beside a parent blocked in an import is not a waiter under maxQueue 0", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 2, maxQueue: 0, factory: f, clock });
  let release!: () => void;
  const gate = new Promise<Uint8Array>((r) => {
    release = () => r(new Uint8Array(1));
  });
  t.submit({ imports: { compose: { invoke: () => gate } } as never });
  await flush();
  f.execs[0]?.bridge(1);
  await flush();
  assert.equal(t.counts().live, 1, "the parent is not live: the test proved nothing");
  assert.equal(
    t.wouldWait(),
    false,
    "a call that a blocked parent leaves room for was counted as a waiter",
  );
  const reservation = t.reserve(10, t.wouldWait());
  assert.ok(reservation, "maxQueue 0 refused a child that needs no queue place");
  const child = t.submit({ bytes: 10, reservation });
  await flush();
  assert.equal(f.execs.length, 2, "the child was not started beside the blocked parent");
  assert.equal(child.done, false);
  release();
  await flush();
  await finish(t, clock);
});

// Calls sent in one turn reserve as the pool does: wouldWait() then reserve(bytes, waits), each before any is
// submitted. A call that has reserved and not yet been submitted is in transit and takes an executor or a place.
type T = Awaited<ReturnType<typeof makeSched>>;
const call = (t: T, bytes = 10) => {
  const waits = t.wouldWait();
  return { waits, reservation: t.reserve(bytes, waits) };
};

test("scheduler ceilings: three calls in one turn on a warm idle pool with maxQueue 1: the first runs, the second takes the place, the third is refused", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 1, maxQueue: 1, factory: f, clock });
  // Two bursts (a fixed count): the second shows the counters returned to zero.
  for (const round of [1, 2]) {
    const a = call(t);
    const b = call(t);
    const c = call(t);
    assert.equal(a.waits, false, `round ${round}: the first call takes the idle executor`);
    assert.ok(a.reservation, `round ${round}: the first call was refused`);
    assert.equal(
      b.waits,
      true,
      `round ${round}: the second call, in transit behind the first, must wait`,
    );
    assert.ok(b.reservation, `round ${round}: the second call was refused`);
    assert.equal(
      c.reservation,
      undefined,
      `round ${round}: the third call was admitted before any copy; it is over maxQueue`,
    );
    const ja = t.submit({ bytes: 10, reservation: a.reservation, correlationId: `a${round}` });
    const jb = t.submit({ bytes: 10, reservation: b.reservation, correlationId: `b${round}` });
    await flush();
    const ex = f.execs[0];
    assert.equal(ex?.sent.length, round * 2 - 1, "the first call was not handed over alone");
    ex?.done();
    await flush();
    assert.equal(ex?.sent.length, round * 2, "the queued call did not run after the first");
    assert.equal(ja.done, true);
    ex?.done();
    await flush();
    assert.equal(jb.done, true);
  }
  await finish(t, clock);
});

test("scheduler ceilings: two calls in one turn with size 2 and maxQueue 0 are admitted and the third is refused", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 2, maxWorkers: 2, maxQueue: 0, factory: f, clock });
  const a = call(t);
  const b = call(t);
  const c = call(t);
  assert.ok(a.reservation && b.reservation, "maxQueue 0 refused a call that has an executor");
  assert.equal(b.waits, false, "the second call has the second executor");
  assert.equal(c.reservation, undefined, "the third call was admitted with both executors taken");
  a.reservation?.release();
  b.reservation?.release();
  await finish(t, clock);
});

test("scheduler ceilings: two children in one turn beside a blocked parent with size 1, maxWorkers 2 and maxQueue 0: the first is admitted, the second refused", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 2, maxQueue: 0, factory: f, clock });
  t.submit({ imports: { compose: { invoke: () => new Promise<Uint8Array>(() => {}) } } as never });
  await flush();
  f.execs[0]?.bridge(1);
  await flush();
  assert.equal(t.counts().live, 1, "the parent is not live: the test proved nothing");
  const a = call(t);
  const b = call(t);
  assert.ok(a.reservation, "the first child has a startable executor and was refused");
  assert.equal(b.reservation, undefined, "the second child was admitted with no executor left");
  a.reservation?.release();
  await finish(t, clock);
});

test("scheduler ceilings: a call that reserved and was abandoned leaves transit exactly once, and its executor share goes to the next call", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 1, maxQueue: 0, factory: f, clock });
  const a = call(t);
  assert.ok(a.reservation);
  const blocked = call(t);
  assert.equal(blocked.reservation, undefined, "a call in transit did not take the only executor");
  a.reservation?.release();
  a.reservation?.release(); // idempotent: a second release must not give a second share back
  const b = call(t);
  assert.ok(b.reservation, "the abandoned call kept its executor share");
  const c = call(t);
  assert.equal(c.reservation, undefined, "a double release freed a share that was never taken");
  b.reservation?.release();
  await finish(t, clock);
});

test("scheduler ceilings: a call that reserved a queue place and was abandoned frees the place", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 1, maxQueue: 1, factory: f, clock });
  const a = call(t);
  const b = call(t);
  assert.ok(a.reservation);
  assert.ok(b.reservation, "the second call should hold the queue place: the test proved nothing");
  assert.equal(call(t).reservation, undefined, "the place was not taken");
  b.reservation?.release();
  const c = call(t);
  assert.ok(c.reservation, "the abandoned call kept its queue place");
  assert.equal(c.waits, true);
  a.reservation?.release();
  c.reservation?.release();
  await finish(t, clock);
});

test("scheduler ceilings: an in-transit call that is submitted already aborted leaves transit once", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 1, maxQueue: 1, factory: f, clock });
  const a = call(t);
  const b = call(t);
  assert.ok(
    a.reservation && b.reservation,
    "both calls should be admitted: the test proved nothing",
  );
  const ctl = new AbortController();
  ctl.abort(new DOMException("deadline", "TimeoutError"));
  const jb = t.submit({ bytes: 10, reservation: b.reservation, signal: ctl.signal });
  await flush();
  assert.equal(code(jb.value), "timeout");
  const c = call(t);
  assert.ok(c.reservation, "the aborted call kept its queue place");
  assert.equal(c.waits, true, "the first call is still in transit, so the third waits");
  assert.equal(call(t).reservation, undefined, "the place freed by the abort was counted twice");
  a.reservation?.release();
  c.reservation?.release();
  await finish(t, clock);
});

// The scheduler against a fake executor and fake time (ADR 0023 sections 1, 5 and 9): slots and promise 5, failed
// starts and the backoff ladder, the four counts, and slot recovery. No thread, no wasm; see scheduler-helpers.ts
// for the seam these tests assume.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "./contract.ts";
import { bytes } from "./invoke-helpers.ts";
import {
  type Counts,
  code,
  FakeClock,
  fakeFactory,
  finish,
  flush,
  type JobSpec,
  kinds,
  makeSched,
  watch,
} from "./scheduler-helpers.ts";

const zero: Counts = { live: 0, spare: 0, lost: 0, backingOff: 0 };
const ALL_LOST_MESSAGE = "operator: every executor slot is lost; restart the host process";

// A pending import: the job's executor is blocked in the bridge until release().
function hold() {
  let release!: () => void;
  const gate = new Promise<Uint8Array>((r) => {
    release = () => r(bytes("v"));
  });
  return { release, imports: { compose: { invoke: () => gate } } as JobSpec["imports"] };
}

// 1. Promise 5: a slot is free once its executor's end is observed.
test("scheduler: a killed slot takes no job and counts toward the maximum until its end is observed", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  const a = t.submit({ deadlineMs: 1000, correlationId: "a" });
  await flush();
  assert.equal(
    f.execs.length,
    1,
    "the fake factory was never asked to start: the test proved nothing",
  );
  const e0 = f.execs[0];
  await clock.advance(1000);
  assert.equal(code(a.value), "timeout");
  assert.equal(e0?.endCalls, 1, "the scheduler did not end the executor at the deadline");

  const b = t.submit({ correlationId: "b" });
  await clock.advance(500);
  assert.equal(f.execs.length, 1, "a job took the slot before its end was observed");
  assert.equal(b.done, false);
  assert.deepEqual(t.counts(), zero, "an executor in its first second of ending is in no count");

  // Messages and replies of the ended executor are dropped.
  e0?.done();
  e0?.bridge();
  await flush();
  assert.equal(e0?.replies.length, 0, "a reply went to an executor that was ended");

  e0?.settleEnd();
  await flush();
  assert.equal(f.execs.length, 2, "the waiting job did not run once the end was observed");
  assert.equal(f.execs[1]?.slot, 0);
  f.execs[1]?.done();
  await flush();
  assert.equal(code(b.value), "ok");
  f.check();
  await finish(t, clock);
});

test("scheduler: a deadline that passes while the executor is still starting ends the job then", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ autoReady: false });
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  const a = t.submit({ deadlineMs: 2000 });
  await flush();
  assert.equal(f.execs.length, 1, "the job did not start an executor");
  await clock.advance(1999);
  assert.equal(code(a.value), "pending");
  await clock.advance(1);
  assert.equal(code(a.value), "timeout");
  assert.equal(f.execs[0]?.endCalls, 1, "the starting executor was not ended");
  await finish(t, clock);
});

test("scheduler: an end not observed 1 s after the kill is a lost slot, and a later end frees it", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const t = await makeSched({ size: 2, maxWorkers: 2, factory: f, clock });
  const a = t.submit({ deadlineMs: 1000, correlationId: "a" });
  await flush();
  await clock.advance(1000);
  assert.equal(code(a.value), "timeout");
  await clock.advance(999);
  assert.deepEqual(kinds(t.events), [], "slot-lost came before the 1 s were up");
  await clock.advance(1);
  const lost = t.events.filter((e) => e.kind === "slot-lost");
  assert.equal(lost.length, 1);
  assert.deepEqual(
    { s: lost[0]?.slot, c: lost[0]?.correlationId, k: lost[0]?.classification },
    { s: 0, c: "a", k: "end-not-observed" },
  );
  assert.equal(t.counts().lost, 1);

  // The lost slot still counts toward the maximum: one executor fits beside it (slot 1), no second.
  const b = t.submit({ correlationId: "b" });
  await flush();
  assert.equal(f.execs.length, 2);
  assert.equal(f.execs[1]?.slot, 1);
  const c = t.submit({ correlationId: "c" });
  await flush();
  assert.equal(f.execs.length, 2, "a third executor started past maxWorkers 2");
  assert.equal(c.done, false);

  f.execs[0]?.settleEnd();
  await flush();
  const back = t.events.filter((e) => e.kind === "slot-recovered");
  assert.equal(back.length, 1);
  assert.equal(back[0]?.slot, 0);
  assert.equal(back[0]?.classification, "end-observed");
  assert.deepEqual(t.counts().lost, 0);
  f.execs[1]?.done();
  await flush();
  assert.equal(code(b.value), "ok");
  // The job that was waiting for a slot moves once the recovered slot is free.
  assert.equal(f.execs.length, 3, "the queue did not move after slot-recovered");
  assert.equal(f.execs[2]?.slot, 0);
  f.execs[2]?.done();
  await flush();
  assert.equal(code(c.value), "ok");
  f.check();
  await finish(t, clock);
});

test("scheduler: with every slot lost, all-slots-lost goes out once with its fix and calls are unavailable", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  const a = t.submit({ deadlineMs: 1000, correlationId: "a" });
  await flush();
  await clock.advance(1000);
  assert.equal(code(a.value), "timeout");
  // A job queued behind the ending slot. AMBIGUOUS in the note: it is kept waiting here (ADR: "the queue moves").
  const queued = t.submit({ correlationId: "q" });
  await clock.advance(1000);
  const all = t.events.filter((e) => e.kind === "all-slots-lost");
  assert.equal(all.length, 1);
  assert.deepEqual(
    { s: all[0]?.slot, c: all[0]?.correlationId, k: all[0]?.classification, x: all[0]?.security },
    { s: null, c: null, k: "end-not-observed", x: false },
  );
  assert.equal(
    all[0]?.fix,
    "every worker this pool ended is still running; restart the host process",
  );

  for (const id of ["c1", "c2", "c3"]) {
    const c = t.submit({ correlationId: id });
    await flush();
    assert.equal(code(c.value), "unavailable", "a call was not refused while every slot is lost");
    const e = c.value && !c.value.ok ? c.value.error : undefined;
    assert.equal(e?.message, ALL_LOST_MESSAGE);
    assert.equal(e?.minted, true);
  }
  assert.equal(f.execs.length, 1, "an executor started while every slot was lost");
  assert.equal(
    t.events.filter((e) => e.kind === "all-slots-lost").length,
    1,
    "all-slots-lost is a state change: once, not once a call",
  );

  // The queue still moves when the end is finally observed (the job waited under its own deadline).
  f.execs[0]?.settleEnd();
  await flush();
  assert.equal(f.execs.length, 2, "a recovered slot left the queued job waiting");
  f.execs[1]?.done();
  await flush();
  assert.equal(code(queued.value), "ok");
  f.check();
  await finish(t, clock);
});

test("scheduler: a replacement waits for the end of a killed slot on a one-slot pool, then starts", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  const a = t.submit({ deadlineMs: 500 });
  await flush();
  await clock.advance(500);
  assert.equal(code(a.value), "timeout");
  await clock.advance(200);
  assert.equal(f.execs.length, 1, "a replacement started on a slot whose end was not observed");
  f.execs[0]?.settleEnd();
  await flush();
  assert.equal(f.execs.length, 2, "no replacement after the end was observed");
  assert.deepEqual(f.violations, []);
  await finish(t, clock);
});

// 2. A failed start, its classification, and the backoff.
type Cause = "constructor-threw" | "exited-before-ready" | "ready-timeout";
const causes: Cause[] = ["constructor-threw", "exited-before-ready", "ready-timeout"];
for (const cause of causes) {
  test(
    "scheduler: a start that fails (" +
      cause +
      ") is start-failed then backoff-entered, and the job is unavailable",
    async () => {
      const clock = new FakeClock();
      const f = fakeFactory({ autoReady: cause === "constructor-threw" });
      if (cause === "constructor-threw") f.throwOn = () => new Error("SECRET-CTOR-DETAIL");
      const t = await makeSched({ size: 2, maxWorkers: 2, factory: f, clock });
      const j = t.submit({ correlationId: "req-1" });
      await flush();
      assert.ok(f.attempts >= 1, "no start was attempted: the test proved nothing");
      if (cause === "exited-before-ready") f.execs[0]?.crash("exit");
      if (cause === "ready-timeout") {
        await clock.advance(9_999);
        assert.equal(j.done, false, "no ready within 10 s: not yet at 9,999 ms");
        assert.deepEqual(kinds(t.events), []);
        await clock.advance(1);
        assert.ok(
          (f.execs[0]?.endCalls ?? 0) >= 1,
          "the executor that never got ready was not ended",
        );
      }
      await flush();
      assert.equal(
        code(j.value),
        "unavailable",
        "a job posted to a start that fails is unavailable",
      );
      const [sf, be, ...rest] = t.events;
      assert.equal(sf?.kind, "start-failed");
      assert.deepEqual(
        {
          s: sf?.slot,
          c: sf?.correlationId,
          k: sf?.classification,
          x: sf?.security,
          d: sf?.dropped,
        },
        { s: 0, c: "req-1", k: cause, x: false, d: 0 },
      );
      assert.equal(be?.kind, "backoff-entered");
      assert.deepEqual(
        { s: be?.slot, k: be?.classification, x: be?.security, d: be?.dropped },
        { s: null, k: "failed-start", x: false, d: 0 },
      );
      assert.deepEqual(rest, [], "a failed start is not also executor-lost");
      // The executor's own text is never an event field (an embedder or a hostile worker wrote it).
      assert.ok(!JSON.stringify(t.events).includes("SECRET-CTOR-DETAIL"));
      assert.equal(sf?.untrustedHead, undefined);
      assert.deepEqual(t.counts(), { ...zero, backingOff: 2 });
      f.check();
      await finish(t, clock);
    },
  );
}

test("scheduler: the backoff ladder is 1, 2, 4, 8, 16, 30, 30 s, and nothing starts until a job asks", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  f.throwOn = () => new Error("start failed");
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  const ladder = [1, 2, 4, 8, 16, 30, 30];
  for (const [i, secs] of ladder.entries()) {
    const j = t.submit({ correlationId: "j" + i });
    await flush();
    assert.equal(code(j.value), "unavailable");
    assert.equal(f.attempts, i + 1, "cycle " + i + ": a start per cycle, no more");
    const entered = t.events.filter((e) => e.kind === "backoff-entered");
    assert.equal(entered.length, i + 1);
    const t0 = entered[i]?.at as number;
    // Inside the period: refused at once, and no start is attempted.
    await clock.advance(secs * 1000 - 1);
    const during = t.submit({ correlationId: "d" + i });
    await flush();
    assert.equal(
      code(during.value),
      "unavailable",
      "a job that needs a start was not refused in the backoff",
    );
    assert.equal(f.attempts, i + 1, "a start was attempted during the backoff");
    assert.equal(t.events.filter((e) => e.kind === "backoff-left").length, i);
    await clock.advance(1);
    const left = t.events.filter((e) => e.kind === "backoff-left");
    assert.equal(left.length, i + 1, "backoff-left at the end of period " + i);
    assert.equal(left[i]?.at, t0 + secs * 1000, "the period was not " + secs + " s");
    assert.equal(left[i]?.classification, "period-ended");
    // Idle after the period: nothing starts without a job.
    await clock.advance(120_000);
    assert.equal(f.attempts, i + 1, "an idle pool started an executor");
    assert.deepEqual(t.counts(), zero);
  }
  f.check();
  await finish(t, clock);
});

test("scheduler: a ready resets the ladder to 1 s", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  f.throwOn = () => new Error("start failed");
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  for (const secs of [1, 2]) {
    const j = t.submit();
    await flush();
    assert.equal(code(j.value), "unavailable");
    await clock.advance(secs * 1000);
  }
  // A start that works: ready, a call, an end.
  f.throwOn = () => undefined;
  const good = t.submit();
  await flush();
  const e = f.execs[0];
  assert.ok(e, "the start after the second backoff never happened");
  e.done();
  await flush();
  assert.equal(code(good.value), "ok");
  const seen = t.events.length;
  // The next failure starts at 1 s again, not 4 s.
  f.throwOn = () => new Error("start failed");
  e.crash("exit");
  await flush();
  const j = t.submit();
  await flush();
  assert.equal(code(j.value), "unavailable");
  const tail = t.events.slice(seen);
  const entered = tail.find((x) => x.kind === "backoff-entered");
  assert.ok(entered, "no backoff after a failed start: " + kinds(tail));
  await clock.advance(1000);
  const left = t.events.slice(seen).find((x) => x.kind === "backoff-left");
  assert.equal(left?.at, (entered?.at as number) + 1000);
  f.check();
  await finish(t, clock);
});

test("scheduler: during a backoff a job that finds a spare runs", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 2, maxWorkers: 2, factory: f, clock });
  const j1 = t.submit({ correlationId: "j1" });
  await flush();
  assert.equal(f.execs.length, 1);
  f.throwOn = () => new Error("start failed");
  const j2 = t.submit({ correlationId: "j2" });
  await flush();
  assert.equal(code(j2.value), "unavailable");
  assert.deepEqual(t.counts(), { live: 1, spare: 0, lost: 0, backingOff: 1 });
  f.execs[0]?.done();
  await flush();
  assert.equal(code(j1.value), "ok");
  const attempts = f.attempts;
  const j3 = t.submit({ correlationId: "j3" });
  await flush();
  assert.equal(f.execs[0]?.sent.length, 2, "the spare did not take the job");
  assert.equal(f.attempts, attempts, "a start was attempted for a job that had a spare");
  f.execs[0]?.done();
  await flush();
  assert.equal(code(j3.value), "ok");
  await finish(t, clock);
});

test("scheduler: during a backoff a job waiting behind busy executors keeps waiting under its deadline", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 3, factory: f, clock });
  const h = hold();
  const j1 = t.submit({ correlationId: "j1", imports: h.imports });
  await flush();
  const e0 = f.execs[0];
  e0?.bridge(1); // j1 blocks in an import: it no longer counts against size, so j2 may start an executor
  await flush();
  f.throwOn = () => new Error("start failed");
  const j2 = t.submit({ correlationId: "j2" });
  await flush();
  assert.equal(code(j2.value), "unavailable");
  assert.equal(t.events.filter((e) => e.kind === "backoff-entered").length, 1);
  h.release();
  await flush();
  assert.equal(e0?.replies.length, 1, "the import's reply never reached the executor");
  // j1 is busy again and fills size 1: j3 does not need a start, so the backoff does not refuse it.
  const attempts = f.attempts;
  const j3 = t.submit({ correlationId: "j3", deadlineMs: 5000 });
  await clock.advance(400);
  assert.equal(j3.done, false, "a waiting job was refused during the backoff");
  assert.equal(f.attempts, attempts);
  e0?.done();
  await flush();
  assert.equal(code(j1.value), "ok");
  assert.equal(e0?.sent.length, 2, "the waiting job did not run on the executor that freed up");
  e0?.done();
  await flush();
  assert.equal(code(j3.value), "ok");
  await finish(t, clock);
});

test("scheduler: a waiting job still ends at its own deadline during a backoff", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 3, factory: f, clock });
  const h = hold();
  t.submit({ imports: h.imports });
  await flush();
  f.execs[0]?.bridge(1);
  await flush();
  f.throwOn = () => new Error("start failed");
  t.submit();
  await flush();
  h.release();
  await flush();
  const j3 = t.submit({ deadlineMs: 300 });
  await clock.advance(299);
  assert.equal(j3.done, false);
  await clock.advance(1);
  assert.equal(code(j3.value), "timeout");
  await finish(t, clock);
});

// 3. Counts.
test("scheduler: the counts follow a scripted run, and the snapshot is frozen and fresh", async () => {
  // size 1 and maxWorkers 1: no replacement can start beside an ending slot, so every step is exact.
  const clock = new FakeClock();
  const f = fakeFactory({ autoReady: false, endMode: "manual" });
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  assert.deepEqual(t.counts(), zero);

  const j1 = t.submit({ deadlineMs: 5000, correlationId: "j1" });
  await flush();
  const before = t.s.executors;
  assert.ok(Object.isFrozen(before), "the counts snapshot is not frozen");
  assert.deepEqual({ ...before }, { live: 1, spare: 0, lost: 0, backingOff: 0 }, "starting");
  f.execs[0]?.becomeReady();
  await flush();
  assert.deepEqual(t.counts(), { live: 1, spare: 0, lost: 0, backingOff: 0 }, "busy");
  f.execs[0]?.done();
  await flush();
  assert.equal(code(j1.value), "ok");
  assert.deepEqual(t.counts(), { live: 1, spare: 1, lost: 0, backingOff: 0 }, "idle");
  assert.deepEqual(
    { ...before },
    { live: 1, spare: 0, lost: 0, backingOff: 0 },
    "an earlier snapshot changed",
  );

  const h = hold();
  const j2 = t.submit({ deadlineMs: 5000, correlationId: "j2", imports: h.imports });
  await flush();
  f.execs[0]?.bridge(1);
  await flush();
  assert.deepEqual(t.counts(), { live: 1, spare: 0, lost: 0, backingOff: 0 }, "blocked");

  await clock.advance(5000);
  assert.equal(code(j2.value), "timeout");
  assert.deepEqual(t.counts(), zero, "ending, first second");
  await clock.advance(1000);
  assert.deepEqual(t.counts(), { ...zero, lost: 1 }, "lost");
  f.execs[0]?.settleEnd();
  await flush();
  assert.equal(t.counts().lost, 0, "recovered");
  await finish(t, clock);
});

test("scheduler: the counts report backing-off executors as size minus live while a backoff runs", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  f.throwOn = () => new Error("start failed");
  const t = await makeSched({ size: 3, maxWorkers: 3, factory: f, clock });
  const j = t.submit();
  await flush();
  assert.equal(code(j.value), "unavailable");
  assert.deepEqual(t.counts(), { live: 0, spare: 0, lost: 0, backingOff: 3 });
  await clock.advance(1000);
  assert.equal(t.counts().backingOff, 0, "the backoff is over");
  f.check();
  await finish(t, clock);
});

// 4. Size and maximum.
test("scheduler: blocked executors do not count against size, and do count against the maximum", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 2, factory: f, clock });
  const h1 = hold();
  const h2 = hold();
  t.submit({ imports: h1.imports });
  await flush();
  f.execs[0]?.bridge(1);
  await flush();
  const j2 = t.submit({ imports: h2.imports });
  await flush();
  assert.equal(f.execs.length, 2, "a blocked executor held the only place in size");
  f.execs[1]?.bridge(1);
  await flush();
  const j3 = t.submit({ deadlineMs: 5000 });
  await clock.advance(100);
  assert.equal(f.execs.length, 2, "an executor started past maxWorkers");
  assert.equal(j3.done, false);
  h1.release();
  h2.release();
  await flush();
  f.execs[1]?.done();
  await flush();
  assert.equal(code(j2.value), "ok");
  // j1 still runs on the first executor and fills size 1: j3 takes a place only when j1 ends.
  f.execs[0]?.done();
  await flush();
  f.busy()?.done();
  await flush();
  assert.equal(code(j3.value), "ok");
  await finish(t, clock);
});

test("scheduler: one deepest tree, nine executors, fits a pool of size 2 and maxWorkers 9", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 2, maxWorkers: 9, factory: f, clock });
  const gates = Array.from({ length: 9 }, hold);
  for (let i = 0; i < 9; i++) {
    t.submit({ imports: gates[i]?.imports, deadlineMs: 60_000 });
    await flush();
    assert.equal(f.execs.length, i + 1, "level " + i + " of the tree did not get an executor");
    f.execs[i]?.bridge(1);
    await flush();
  }
  const tenth = t.submit({ deadlineMs: 60_000 });
  await flush();
  assert.equal(f.execs.length, 9);
  assert.equal(tenth.done, false);
  f.check();
  await finish(t, clock);
  assert.equal(code(tenth.value), "unavailable", "close left a queued job pending");
});

test("scheduler: a call that finds no place past maxQueue is refused, as before", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 1, maxQueue: 1, factory: f, clock });
  t.submit({ correlationId: "busy" });
  await flush();
  const queued = t.submit({ correlationId: "queued" });
  const refused = t.submit({ correlationId: "refused" });
  await flush();
  assert.equal(queued.done, false);
  assert.equal(code(refused.value), "unavailable");
  await finish(t, clock);
});

// 5. Slot recovery after 20 losses in a row (ADR 0023 test matrix).
test("scheduler: after 20 executors crash in a row the next job still runs and nothing is left behind", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  for (let i = 0; i < 20; i++) {
    // a fixed 20 iterations, one executor each
    const j = t.submit({ correlationId: "c" + i });
    await flush();
    const e = f.busy();
    assert.ok(e, "loss " + i + ": no executor holds the job");
    e.crash("exit");
    await flush();
    assert.equal(code(j.value), "host-error", "loss " + i);
    await clock.advance(1100); // past any coalescing window
  }
  const last = t.submit({ correlationId: "last" });
  await flush();
  f.busy()?.done();
  await flush();
  assert.equal(code(last.value), "ok", "the scheduler stopped serving after 20 losses");
  assert.equal(
    t.events.filter((x) => x.kind === "start-failed").length,
    0,
    "a crash is not a failed start",
  );
  assert.equal(clock.pending, 0, "a timer is left behind");
  await finish(t, clock);
  assert.equal(clock.pending, 0, "a timer is left behind after close");
  for (const x of f.execs) assert.ok(x.gone || x.endCalls > 0, "an executor was left running");
  f.check();
});

test("scheduler: after 20 lost slots recover in a row the pool serves and leaves no timer", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const t = await makeSched({ size: 1, maxWorkers: 2, factory: f, clock });
  for (let i = 0; i < 20; i++) {
    // a fixed 20 iterations: kill, lose, recover
    const j = t.submit({ deadlineMs: 100, correlationId: "c" + i });
    await flush();
    const e = f.busy();
    assert.ok(e, "loss " + i + ": no executor holds the job");
    await clock.advance(100);
    assert.equal(code(j.value), "timeout", "loss " + i);
    await clock.advance(1000);
    assert.equal(t.counts().lost, 1, "loss " + i + " was not counted");
    e?.settleEnd();
    await flush();
    assert.equal(t.counts().lost, 0, "slot " + i + " did not recover");
  }
  const lost = t.events.filter((x) => x.kind === "slot-lost").length;
  const back = t.events.filter((x) => x.kind === "slot-recovered").length;
  assert.deepEqual([lost, back], [20, 20]);
  assert.equal(t.events.filter((x) => x.kind === "all-slots-lost").length, 0);
  const last = t.submit({ correlationId: "last" });
  await flush();
  f.busy()?.done();
  await flush();
  assert.equal(code(last.value), "ok");
  assert.equal(clock.pending, 0, "a timer is left behind");
  await finish(t, clock);
  f.check();
});

// 6. Review findings: ended without an exit report, a bridge request before ready, and a subscriber that calls back in.
test("scheduler: an executor whose end is observed without an exit report frees its slot", async () => {
  // A one-shot executor can settle `ended` with no onExit first; the slot must not wait for a second end.
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  const a = t.submit({ correlationId: "a" });
  await flush();
  const e0 = f.execs[0];
  assert.ok(e0, "the fake factory was never asked to start: the test proved nothing");
  e0.settleEnd(); // no crash(): onExit is never called
  await flush();
  assert.equal(code(a.value), "host-error");
  assert.deepEqual(t.counts(), zero, "the slot was not freed");
  await clock.advance(1500);
  assert.deepEqual(
    kinds(t.events).filter((k) => k === "slot-lost" || k === "all-slots-lost"),
    [],
    "a slot whose end was already observed was reported lost",
  );
  const b = t.submit({ correlationId: "b" });
  await flush();
  assert.equal(code(b.value), "pending", "the next call was refused: the slot is still held");
  assert.equal(f.execs.length, 2, "no executor started on the freed slot");
  f.execs[1]?.done();
  await flush();
  assert.equal(code(b.value), "ok");
  assert.equal(clock.pending, 0, "a timer is left behind");
  f.check();
  await finish(t, clock);
});

// Green today: pins that a bridge request means the executor ran, so an exit after it is not a failed start.
test("scheduler: a bridge request before ready, then an exit, is host-error and not a failed start", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ autoReady: false });
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  const h = hold();
  const j = t.submit({ correlationId: "j", imports: h.imports });
  await flush();
  const e0 = f.execs[0];
  assert.ok(e0, "the fake factory was never asked to start: the test proved nothing");
  e0.bridge(1); // ready has not fired
  await flush();
  e0.crash("exit");
  await flush();
  assert.equal(
    code(j.value),
    "host-error",
    "a job that reached the bridge was reported as nothing-ran",
  );
  assert.deepEqual(
    kinds(t.events),
    ["executor-lost"],
    "the exit after a bridge request was classified as a failed start",
  );
  h.release();
  await finish(t, clock);
});

// An event is delivered after its slot is retired, so a call made from inside the event never reaches the dying slot.
for (const cause of ["executor-lost", "start-failed"] as const) {
  test(
    "scheduler: a subscriber that submits from inside " + cause + " does not reach the dying slot",
    async () => {
      const clock = new FakeClock();
      const f = fakeFactory({ autoReady: cause === "executor-lost" });
      let inner: ReturnType<typeof watch<Outcome<Uint8Array>>> | undefined;
      let fired = 0;
      // The submit runs inside the subscriber, as an embedder's retry handler would.
      // biome-ignore lint/style/useConst: the closure needs t, which needs this callback
      let t!: Awaited<ReturnType<typeof makeSched>>;
      t = await makeSched({
        size: 1,
        maxWorkers: 1,
        factory: f,
        clock,
        onEvent: (e) => {
          if (e.kind !== cause) return;
          fired++;
          inner = t.submit({ correlationId: "inner", deadlineMs: 5000 });
        },
      });
      const outer = t.submit({ correlationId: "outer" });
      await flush();
      const e0 = f.execs[0];
      assert.ok(e0, "the fake factory was never asked to start: the test proved nothing");
      e0.crash("exit");
      await flush();
      assert.equal(fired, 1, "the subscriber did not see " + cause);
      assert.ok(inner, "the subscriber's call was never made");
      assert.notEqual(code(outer.value), "pending");
      assert.equal(e0.sent.length, 1, "the call made inside the event was sent to the dying slot");
      await clock.advance(1100); // past a backoff, so a refused call is refused and a queued one has started
      if (!inner.done) {
        const next = f.execs.find((x) => x !== e0 && x.busy);
        assert.ok(next, "the call made inside the event is waiting on no executor");
        next.done();
        await flush();
        assert.equal(code(inner.value), "ok");
      } else {
        assert.equal(code(inner.value), "unavailable");
      }
      f.check();
      await finish(t, clock);
    },
  );
}

// ADR 0023 section 5: after a failed start nothing starts for the backoff period, even for a call made from inside start-failed.
test("scheduler: a call submitted from inside start-failed is refused, and the backoff is already set when events are read", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ autoReady: false });
  let inner: ReturnType<typeof watch<Outcome<Uint8Array>>> | undefined;
  let countsAtBackoff: Counts | undefined;
  const order: string[] = [];
  let t!: Awaited<ReturnType<typeof makeSched>>;
  t = await makeSched({
    size: 1,
    maxWorkers: 2, // a second place is free, so only the backoff can stop a second start
    factory: f,
    clock,
    onEvent: (e) => {
      if (e.kind === "start-failed") {
        order.push(e.kind);
        inner = t.submit({ correlationId: "inner", deadlineMs: 5000 });
      }
      if (e.kind === "backoff-entered") {
        order.push(e.kind);
        countsAtBackoff = t.counts();
      }
    },
  });
  const outer = t.submit({ correlationId: "outer" }); // the first start is on demand
  await flush();
  const e0 = f.execs[0];
  assert.ok(e0, "the fake factory was never asked to start: the test proved nothing");
  e0.crash("exit"); // exits before ready: a failed start
  await flush();
  assert.equal(code(outer.value), "unavailable");
  assert.deepEqual(order, ["start-failed", "backoff-entered"]);
  assert.ok(inner, "the subscriber's call was never made");
  assert.equal(f.execs.length, 1, "an executor was started inside the backoff");
  assert.equal(
    code(inner.value),
    "unavailable",
    "the call made inside start-failed was not refused at once",
  );
  assert.equal(
    countsAtBackoff?.backingOff,
    1,
    "backoff-entered was sent before the backoff state was set",
  );
  assert.equal(countsAtBackoff?.live, 0);
  await clock.advance(500);
  assert.equal(f.execs.length, 1, "an executor was started before the backoff period ended");
  f.check();
  await finish(t, clock);
});

test("scheduler: close with a lost slot resolves and leaves no timer", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  const t = await makeSched({ size: 2, maxWorkers: 2, factory: f, clock });
  const a = t.submit({ deadlineMs: 100, correlationId: "a" });
  await flush();
  await clock.advance(100);
  assert.equal(code(a.value), "timeout");
  await clock.advance(1000);
  assert.equal(t.counts().lost, 1, "the slot was not lost: the test proved nothing");
  await finish(t, clock); // the lost slot's end never comes; close must not wait on it past its bound
  assert.equal(clock.pending, 0, "a timer is left behind after close");
  f.check();
});

// The compose import's signal (#646): it aborts when the frame ends while that import is open.

// A compose import that records its arguments and answers when the test says so.
function composeRecorder() {
  const calls: unknown[][] = [];
  const answers: (() => void)[] = [];
  const invoke = (...a: unknown[]) => {
    calls.push(a);
    return new Promise<Uint8Array>((r) => answers.push(() => r(bytes("v"))));
  };
  return {
    calls,
    imports: { compose: { invoke } } as JobSpec["imports"],
    answer: (i = 0) => answers[i]?.(),
    signal(i = 0): AbortSignal {
      const s = (calls[i]?.[2] as { signal?: unknown } | undefined)?.signal;
      assert.ok(s instanceof AbortSignal, `compose import ${i} was given no signal`);
      return s;
    },
  };
}

async function composing(extra: JobSpec = {}) {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  const rec = composeRecorder();
  const w = t.submit({ deadlineMs: 1000, imports: rec.imports, ...extra });
  await flush();
  const e = f.execs[0];
  assert.ok(e, "no executor started");
  e.bridge(1, "compose");
  await flush();
  assert.equal(rec.calls.length, 1, "the compose import was not called");
  return { clock, f, t, rec, w, e };
}

test("scheduler: compose is handed remainingMs and an unaborted signal in one object", async () => {
  const r = await composing();
  assert.equal(r.rec.calls[0]?.length, 3, "the signal must not be a fourth argument");
  assert.deepEqual(Object.keys(r.rec.calls[0]?.[2] as object).sort(), ["remainingMs", "signal"]);
  assert.equal(r.rec.signal().aborted, false);
  r.rec.answer();
  await finish(r.t, r.clock);
});

type Composing = Awaited<ReturnType<typeof composing>>;
const LOSSES: [string, string, (r: Composing, ac: AbortController) => unknown][] = [
  ["its own timer", "timeout", (r) => r.clock.advance(1000)],
  ["the request's signal", "timeout", (_r, ac) => ac.abort()],
  ["a lost executor", "host-error", (r) => r.e.crash("exit")],
  ["a protocol breach", "host-error", (r) => r.e.post({ t: "nonsense" })],
];
for (const [name, want, lose] of LOSSES) {
  test(`scheduler: a frame ended by ${name} while compose is open aborts the signal`, async () => {
    const ac = new AbortController();
    const r = await composing({ signal: ac.signal });
    const signal = r.rec.signal();
    await lose(r, ac);
    await flush();
    assert.equal(code(r.w.value), want);
    assert.equal(signal.aborted, true);
    r.rec.answer();
    await finish(r.t, r.clock);
  });

  test(`scheduler: a nested frame ended by ${name} aborts the signal while its outcome is held`, async () => {
    const ac = new AbortController();
    const r = await composing({
      signal: ac.signal,
      tree: { token: "held-signal", tenant: "a".repeat(16), nested: true },
    });
    const signal = r.rec.signal();
    await lose(r, ac);
    await flush();
    assert.equal(signal.aborted, true);
    assert.equal(r.w.done, false, "the outcome is held until the import returns");
    r.rec.answer();
    await flush();
    assert.equal(code(r.w.value), want);
    await finish(r.t, r.clock);
  });
}

test("scheduler: a signal is not aborted once its compose import returned, whatever ends the frame", async () => {
  const r = await composing();
  const signal = r.rec.signal();
  r.rec.answer();
  await flush();
  await r.clock.advance(1000);
  assert.equal(code(r.w.value), "timeout");
  assert.equal(signal.aborted, false);
  await finish(r.t, r.clock);
});

test("scheduler: a normal end aborts no compose signal", async () => {
  const r = await composing();
  const signal = r.rec.signal();
  r.rec.answer();
  await flush();
  r.e.done();
  await flush();
  assert.equal(code(r.w.value), "ok");
  await r.clock.advance(120_000);
  assert.equal(signal.aborted, false);
  await finish(r.t, r.clock);
});

test("scheduler: each compose import has its own signal, and only the open one aborts", async () => {
  const r = await composing();
  const first = r.rec.signal(0);
  r.rec.answer(0);
  await flush();
  r.e.bridge(2, "compose");
  await flush();
  const second = r.rec.signal(1);
  assert.notEqual(first, second);
  await r.clock.advance(1000);
  assert.equal(second.aborted, true);
  assert.equal(first.aborted, false);
  r.rec.answer(1);
  await finish(r.t, r.clock);
});

// The abort comes after the frame's descendants were ended, so a queued child keeps its parent-ended answer.
test("scheduler: a queued child submitted with the signal still ends parent-ended", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 2, maxWorkers: 2, factory: f, clock });
  const tree = (nested: boolean) => ({ token: "t-signal", tenant: "a".repeat(16), nested });
  t.submit({ source: "other", deadlineMs: 60_000 });
  let child: ReturnType<typeof watch<Outcome<Uint8Array>>> | undefined;
  let signal: AbortSignal | undefined;
  const parent = t.submit({
    source: "parent",
    deadlineMs: 1000,
    tree: tree(false),
    imports: {
      compose: {
        invoke: (_v: string, _i: Uint8Array, call: { signal?: AbortSignal }) => {
          signal = call.signal;
          const p = t.s.submit({
            kind: "run",
            source: "child",
            input: bytes(""),
            deadlineMs: 60_000,
            signal: call.signal,
            tree: tree(true),
          } as never);
          child = watch(p);
          return p.then(() => bytes("v"));
        },
      },
    },
  });
  await flush();
  const e = f.execs.find((x) => (x.sent[0] as { source: string }).source === "parent");
  assert.ok(e, "the parent is on no executor");
  // The third job takes no executor while the parent holds its place.
  t.submit({ source: "filler", deadlineMs: 60_000 });
  await flush();
  e.bridge(1, "compose");
  await flush();
  assert.equal(child?.done, false, "setup: the child is not waiting");
  assert.ok(
    !f.execs.some((x) => x.sent.some((j) => (j as { source: string }).source === "child")),
    "setup: the child was started, not queued",
  );
  await clock.advance(1000);
  assert.equal(code(parent.value), "timeout");
  assert.equal(code(child?.value), "unavailable");
  assert.equal(signal?.aborted, true);
  await finish(t, clock);
});

test("control: an import other than compose is handed no added argument", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  const seen: unknown[][] = [];
  t.submit({ imports: { event: { publish: (...a: unknown[]) => void seen.push(a) } } });
  await flush();
  f.execs[0]?.bridge(1, "event");
  await flush();
  assert.equal(seen[0]?.length, 3);
  await finish(t, clock);
});

// The operator event sink (ADR 0023 section 5, ruling 20), driven through the scheduler with a fake executor and fake
// time (see scheduler-helpers.ts for the seam). The real pool's events are in pool.test.ts.
// protocol-breach is the dispatch module's (unit B2) and is not exercised here; the type of PoolEventKind is not
// checkable at runtime, so each kind is pinned by being emitted.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { bytes } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";
import {
  code,
  type Ev,
  FakeClock,
  fakeFactory,
  finish,
  flush,
  makeSched,
} from "./scheduler-helpers.ts";

const INPUT = "INPUT-MARKER-7f3a";
const SOURCE = "function invoke() { return 'SOURCE-MARKER-9c1e' }";
const STALL_FIX = "raise maxWorkers: every executor waits on a composed call";
const FIX = "every worker this pool ended is still running; restart the host process";
const ALLOWED = new Set([
  "kind",
  "slot",
  "correlationId",
  "classification",
  "security",
  "dropped",
  "fix",
  "untrustedHead",
  "at",
]);

// console.warn is replaced for the test; the returned lines are what the default sink printed.
function captureWarn() {
  const m = mock.method(console, "warn", () => {});
  return {
    lines: () => m.mock.calls.map((c) => c.arguments.map(String).join(" ")),
    args: () => m.mock.calls.map((c) => c.arguments.length),
    restore: () => m.mock.restore(),
  };
}

// One run that makes each of the eight scheduler kinds happen once, on a one-slot pool, in this order:
// start-failed + backoff-entered, backoff-left, executor-lost, slot-lost + all-slots-lost, slot-recovered, compose-stalled.
async function allKinds(onEvent: ((e: Ev) => void) | null) {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual" });
  f.throwOn = (n) => (n === 1 ? new Error("CTOR-DETAIL") : undefined);
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock, onEvent });
  const job = { source: SOURCE, input: bytes(INPUT) };
  const c1 = t.submit({ ...job, correlationId: "c1" });
  await flush();
  await clock.advance(1000);
  const c2 = t.submit({ ...job, correlationId: "c2" });
  await flush();
  const lost = f.busy();
  assert.ok(lost, "the second call never reached an executor");
  lost.crash("exit");
  await flush();
  await clock.advance(1100);
  const c3 = t.submit({ ...job, correlationId: "c3", deadlineMs: 100 });
  await flush();
  await clock.advance(100);
  await clock.advance(1000);
  f.execs.find((e) => e.endCalls > 0 && !e.gone)?.settleEnd();
  await flush();
  // compose-stalled: the one executor waits on a compose import and the child it composed is queued behind it.
  const tr = { token: "t4", tenant: "a".repeat(16) };
  t.submit({
    ...job,
    correlationId: "c4",
    tree: tr,
    imports: { compose: { invoke: () => new Promise<Uint8Array>(() => {}) } } as never,
  });
  await flush();
  const waiting = f.busy();
  assert.ok(waiting, "the parent never reached an executor");
  waiting.bridge(1);
  await flush();
  t.submit({ ...job, correlationId: "c5", tree: { ...tr, nested: true } });
  await flush();
  return { t, f, clock, outcomes: [c1.value, c2.value, c3.value] };
}

const expected: Record<string, Partial<Ev>> = {
  "start-failed": { slot: 0, correlationId: "c1", classification: "constructor-threw" },
  "backoff-entered": { slot: null, correlationId: null, classification: "failed-start" },
  "backoff-left": { slot: null, correlationId: null, classification: "period-ended" },
  "executor-lost": { slot: 0, correlationId: "c2", classification: "exit" },
  "slot-lost": { slot: 0, correlationId: "c3", classification: "end-not-observed" },
  "all-slots-lost": {
    slot: null,
    correlationId: null,
    classification: "end-not-observed",
    fix: FIX,
  },
  "slot-recovered": { slot: 0, correlationId: null, classification: "end-observed" },
  "compose-stalled": {
    slot: null,
    correlationId: "c5",
    classification: "every-slot-waiting",
    fix: STALL_FIX,
  },
};

test("events: each kind goes out once per state change with its slot, correlation id, classification, security and dropped", async () => {
  const r = await allKinds((_e) => {});
  const evs = r.t.events;
  assert.deepEqual([...new Set(evs.map((e) => e.kind))].sort(), Object.keys(expected).sort());
  for (const [kind, want] of Object.entries(expected)) {
    const got = evs.filter((e) => e.kind === kind);
    assert.equal(got.length, 1, kind + " was emitted " + got.length + " times");
    const e = got[0] as Ev;
    assert.equal(e.security, false, kind);
    assert.equal(e.dropped, 0, kind);
    for (const [k, v] of Object.entries(want))
      assert.deepEqual(e[k as keyof Ev], v, kind + "." + k);
    for (const k of Object.keys(e))
      assert.ok(ALLOWED.has(k), kind + " has an unexpected field " + k);
  }
  assert.deepEqual(r.outcomes.map(code), ["unavailable", "host-error", "timeout"]);
  r.f.check();
  await finish(r.t, r.clock);
});

test("events: no event and no printed line carries input bytes, source text or the executor's own text", async () => {
  // With a subscriber, and with the default sink (no subscriber).
  const a = await allKinds((_e) => {});
  const json = JSON.stringify(a.t.events);
  assert.ok(a.t.events.length >= 7, "no events were emitted: the test proved nothing");
  for (const m of [INPUT, "SOURCE-MARKER-9c1e", "CTOR-DETAIL"])
    assert.ok(!json.includes(m), "an event carries " + m);
  await finish(a.t, a.clock);

  const w = captureWarn();
  try {
    const b = await allKinds(null);
    const lines = w.lines();
    assert.ok(lines.length >= 7, "the default sink printed nothing: the test proved nothing");
    for (const m of [INPUT, "SOURCE-MARKER-9c1e", "CTOR-DETAIL"])
      assert.ok(!lines.join("\n").includes(m), "a printed line carries " + m);
    await finish(b.t, b.clock);
  } finally {
    w.restore();
  }
});

test("events: a per-call kind is coalesced to one in any 1,000 ms, the newest held, dropped = held - 1", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 4, maxWorkers: 4, factory: f, clock, onEvent: (_e) => {} });
  for (let k = 0; k < 4; k++) {
    t.submit({ correlationId: "c" + k });
    await flush();
  }
  assert.equal(f.execs.length, 4, "four executors were not started: the test proved nothing");
  const four = f.execs.slice(0, 4);
  for (const e of four) {
    e.crash("exit");
    await flush();
  }
  const lost = () => t.events.filter((e) => e.kind === "executor-lost");
  assert.equal(lost().length, 1, "the first goes out at once, the rest are held");
  assert.equal(lost()[0]?.correlationId, "c0");
  assert.equal(lost()[0]?.dropped, 0);
  await clock.advance(999);
  assert.equal(lost().length, 1, "a held event went out before its window ended");
  await clock.advance(1);
  assert.equal(lost().length, 2);
  const [first, second] = lost() as [Ev & { at: number }, Ev & { at: number }];
  assert.equal(second.correlationId, "c3", "the newest of the held events goes out");
  assert.equal(second.slot, four[3]?.slot);
  assert.equal(second.dropped, 2, "three held, one sent: two dropped");
  assert.ok(second.at - first.at >= 1000, "two events of a kind came less than a second apart");
  await clock.advance(5000);
  assert.equal(lost().length, 2, "a held event went out twice");
  await finish(t, clock);
});

test("events: one held event goes out when its window ends with dropped 0", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 2, maxWorkers: 2, factory: f, clock, onEvent: (_e) => {} });
  for (const id of ["a", "b"]) {
    t.submit({ correlationId: id });
    await flush();
  }
  f.execs[0]?.crash("exit");
  f.execs[1]?.crash("exit");
  await flush();
  assert.equal(t.events.filter((e) => e.kind === "executor-lost").length, 1);
  await clock.advance(1000);
  const lost = t.events.filter((e) => e.kind === "executor-lost");
  assert.deepEqual(
    lost.map((e) => [e.correlationId, e.dropped]),
    [
      ["a", 0],
      ["b", 0],
    ],
  );
  await finish(t, clock);
});

test("events: start-failed is coalesced like executor-lost, and backoff-entered is a state kind, once", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ autoReady: false });
  const t = await makeSched({ size: 3, maxWorkers: 3, factory: f, clock, onEvent: (_e) => {} });
  for (const id of ["a", "b", "c"]) {
    t.submit({ correlationId: id });
    await flush();
  }
  assert.equal(f.execs.length, 3, "three starts were not made: the test proved nothing");
  for (const e of f.execs.slice(0, 3)) e.crash("exit");
  await flush();
  const sf = () => t.events.filter((e) => e.kind === "start-failed");
  assert.equal(sf().length, 1);
  assert.equal(sf()[0]?.correlationId, "a");
  // AMBIGUOUS in the note: three failures at one instant enter the backoff once (a state change, not a per-call kind).
  assert.equal(t.events.filter((e) => e.kind === "backoff-entered").length, 1);
  await clock.advance(1000);
  assert.equal(sf().length, 2);
  assert.equal(sf()[1]?.correlationId, "c");
  assert.equal(sf()[1]?.dropped, 1);
  await finish(t, clock);
});

test("events: kinds do not share a window", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ autoReady: false });
  const t = await makeSched({ size: 2, maxWorkers: 2, factory: f, clock, onEvent: (_e) => {} });
  t.submit({ correlationId: "ready" });
  t.submit({ correlationId: "never" });
  await flush();
  assert.equal(f.execs.length, 2);
  f.execs[0]?.becomeReady();
  await flush();
  f.execs[0]?.crash("exit"); // lost mid-call
  f.execs[1]?.crash("exit"); // failed start
  await flush();
  assert.deepEqual(
    t.events
      .filter((e) => e.kind === "executor-lost" || e.kind === "start-failed")
      .map((e) => e.kind),
    ["executor-lost", "start-failed"],
  );
  await finish(t, clock);
});

test("events: a subscriber that throws or rejects touches no call and leaks no rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    for (const mode of ["throws", "rejects"]) {
      let calls = 0;
      const r = await allKinds(
        mode === "throws"
          ? () => {
              calls++;
              throw new Error("sink bug");
            }
          : async () => {
              calls++;
              throw new Error("sink rejected");
            },
      );
      await flush();
      assert.ok(calls >= 7, mode + ": the subscriber was called " + calls + " times");
      assert.deepEqual(r.outcomes.map(code), ["unavailable", "host-error", "timeout"], mode);
      assert.equal(r.t.counts().lost, 0, mode);
      await finish(r.t, r.clock);
    }
    await flush();
    assert.deepEqual(unhandled, [], "a rejection from the subscriber escaped");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("events: an onEvent that is not a function is a TypeError from createPool", async () => {
  for (const bad of ["log", 42, {}, true]) {
    await assert.rejects(makePool({ onEvent: bad } as never), TypeError, "onEvent " + String(bad));
  }
  const p = await makePool({ onEvent: () => {} });
  await p.close();
  const q = await makePool({ onEvent: undefined });
  await q.close();
});

// The default sink (ruling 20).
test("events: with no onEvent each event is one console.warn line: kind, slot, correlation, classification", async () => {
  const w = captureWarn();
  try {
    const r = await allKinds(null);
    const want = [
      "restact: start-failed slot=0 correlation=c1 classification=constructor-threw",
      "restact: backoff-entered slot=- correlation=- classification=failed-start",
      "restact: backoff-left slot=- correlation=- classification=period-ended",
      "restact: executor-lost slot=0 correlation=c2 classification=exit",
      "restact: slot-lost slot=0 correlation=c3 classification=end-not-observed",
      "restact: all-slots-lost slot=- correlation=- classification=end-not-observed: " + FIX,
      "restact: slot-recovered slot=0 correlation=- classification=end-observed",
      "restact: compose-stalled slot=- correlation=c5 classification=every-slot-waiting: " +
        STALL_FIX,
    ];
    assert.deepEqual([...w.lines()].sort(), [...want].sort());
    assert.ok(
      w.args().every((n) => n === 1),
      "a line was printed as several arguments",
    );
    await finish(r.t, r.clock);
  } finally {
    w.restore();
  }
});

test("events: a coalesced line ends with dropped=<n>", async () => {
  const w = captureWarn();
  try {
    const clock = new FakeClock();
    const f = fakeFactory();
    const t = await makeSched({ size: 4, maxWorkers: 4, factory: f, clock, onEvent: null });
    for (let k = 0; k < 4; k++) {
      t.submit({ correlationId: "c" + k });
      await flush();
    }
    for (const e of f.execs.slice(0, 4)) e.crash("exit");
    await flush();
    await clock.advance(1000);
    const lines = w.lines().filter((l) => l.startsWith("restact: executor-lost"));
    assert.equal(lines.length, 2);
    assert.equal(
      lines[0],
      "restact: executor-lost slot=" + f.execs[0]?.slot + " correlation=c0 classification=exit",
    );
    assert.equal(
      lines[1],
      "restact: executor-lost slot=" +
        f.execs[3]?.slot +
        " correlation=c3 classification=exit dropped=2",
    );
    await finish(t, clock);
  } finally {
    w.restore();
  }
});

test("events: with an onEvent the default sink stays quiet for a state or per-call kind", async () => {
  const w = captureWarn();
  try {
    const seen: Ev[] = [];
    const r = await allKinds((e) => void seen.push(e));
    assert.ok(seen.length >= 7, "the subscriber saw nothing: the test proved nothing");
    assert.deepEqual(w.lines(), [], "a non-security event was printed beside the subscriber");
    await finish(r.t, r.clock);
  } finally {
    w.restore();
  }
});

// untrustedHead: the executor's own text, escaped and cut, for the subscriber only.
test("events: an executor lost by error carries the escaped, cut message as untrustedHead, to the subscriber only", async () => {
  const w = captureWarn();
  try {
    for (const subscribed of [true, false]) {
      const clock = new FakeClock();
      const f = fakeFactory();
      const t = await makeSched({
        size: 1,
        maxWorkers: 1,
        factory: f,
        clock,
        onEvent: subscribed ? (_e) => {} : null,
      });
      t.submit({ correlationId: "req" });
      await flush();
      // C1 CSI (U+009B) and a bidi override (U+202E) must not reach the head raw.
      const message = "EXEC-TEXT-MARK \x9b\u{202e}" + "A".repeat(10_000) + "TAIL-AFTER-CUT";
      f.busy()?.crash("error", message);
      await flush();
      if (subscribed) {
        const e = t.events.find((x) => x.kind === "executor-lost");
        assert.ok(e, "no executor-lost event");
        assert.equal(e.classification, "error");
        const head = e.untrustedHead ?? "";
        assert.ok(head.includes("EXEC-TEXT-MARK"), "untrustedHead is missing");
        // The README says "the escaped first 4 KiB": no quote marks around it.
        assert.ok(
          !head.startsWith('"') && !head.endsWith('"'),
          "untrustedHead has surrounding quotes",
        );
        assert.ok(new TextEncoder().encode(head).length <= 4096, "untrustedHead is over 4 KiB");
        assert.ok(!head.includes("TAIL-AFTER-CUT"), "untrustedHead was not cut");
        assert.ok(
          !/[\x9b\u{202e}]/u.test(head),
          "a raw control or bidi character reached untrustedHead",
        );
        assert.ok(head.includes("\\" + "u009b"), "the control character was not escaped");
        const rest = JSON.stringify({ ...e, untrustedHead: undefined });
        assert.ok(!rest.includes("EXEC-TEXT-MARK"), "the executor's text is in another field");
      }
      assert.ok(
        !w.lines().join("\n").includes("EXEC-TEXT-MARK"),
        "untrustedHead was printed (subscribed: " + subscribed + ")",
      );
      await finish(t, clock);
    }
    assert.ok(w.lines().length >= 1, "the default sink printed nothing for the unsubscribed run");
  } finally {
    w.restore();
  }
});

test("events: an executor lost by messageerror has that classification and no untrustedHead", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock, onEvent: (_e) => {} });
  t.submit({ correlationId: "req" });
  await flush();
  f.busy()?.crash("messageerror");
  await flush();
  const e = t.events.find((x) => x.kind === "executor-lost");
  assert.equal(e?.classification, "messageerror");
  assert.equal(e?.untrustedHead, undefined);
  await finish(t, clock);
});

// ---- ADR 0042 X3b: an emitter that arms no timer ------------------------------------------------------------------

test("X3b.01 an emitter built with now only holds an event without a timer and frees it on the next one or close()", async () => {
  const { createEmitter } = await import("../src/events.ts");
  const clock = new FakeClock();
  const got: Ev[] = [];
  const breach = (n: number) => ({
    kind: "protocol-breach" as const,
    slot: null,
    correlationId: "c" + String(n),
    classification: "bad-frame-type",
    security: true,
  });
  // The options carry now and onEvent only: no setTimeout and no clearTimeout. The cast is the type change X3b makes.
  const opts = { onEvent: (e: Ev) => void got.push(e), now: clock.now };
  const warn = captureWarn();
  try {
    const em = createEmitter(opts as unknown as Parameters<typeof createEmitter>[0]);
    em.emit(breach(1));
    assert.equal(got.length, 1, "the first breach is delivered at once");
    clock.t = 500;
    em.emit(breach(2));
    assert.equal(got.length, 1, "a second breach inside the window is held");
    clock.t = 1_400;
    assert.equal(got.length, 1, "nothing arms a timer, so time passing delivers nothing");
    assert.equal(clock.pending, 0, "no timer was armed");
    clock.t = 1_500;
    em.emit(breach(3));
    assert.equal(got.length, 2, "the next event after the window is delivered");
    assert.equal(got[1]?.correlationId, "c3");
    assert.equal(got[1]?.dropped, 1, "it stands in for the held one");
    assert.equal(clock.pending, 0);

    // close() frees a held event.
    clock.t = 1_600;
    em.emit(breach(4));
    assert.equal(got.length, 2);
    em.close();
    assert.equal(got.length, 3, "close() delivers the held event");
    assert.equal(got[2]?.correlationId, "c4");
    assert.equal(clock.pending, 0);
  } finally {
    warn.restore();
  }
});

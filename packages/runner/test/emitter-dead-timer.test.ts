// #617: the window of a coalesced kind must reopen by the clock alone. A host whose timer never fires (workerd, when
// the request that armed it ends with nothing alive) would otherwise hold every later event of the kind, security
// events included, until close().
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmitter, type ExecutorEvent, type PendingEvent } from "../src/events.ts";
import { polluted } from "./pollute.ts";

const KINDS = [
  ["protocol-breach", true],
  ["start-failed", false],
  ["executor-lost", false],
  ["answer-too-large", false],
] as const;

const pending = (kind: PendingEvent["kind"], security: boolean, id: string): PendingEvent => ({
  kind,
  slot: 0,
  correlationId: id,
  classification: "test",
  security,
});

// A timer that records its callback and never runs it, with a clock the test moves.
function deadTimer() {
  let t = 10_000;
  const got: ExecutorEvent[] = [];
  const armed: Array<() => void> = [];
  const em = createEmitter({
    onEvent: (e) => void got.push(e),
    now: () => t,
    setTimeout: (fn) => {
      armed.push(fn);
      return armed.length;
    },
    clearTimeout: () => {},
  });
  return {
    em,
    got,
    armed,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const ids = (got: ExecutorEvent[]) => got.map((e) => [e.correlationId, e.dropped]);

for (const [kind, security] of KINDS) {
  test(`emitter: with a timer that never fires, the next ${kind} past the window goes out carrying the held count`, () => {
    const d = deadTimer();
    d.em.emit(pending(kind, security, "a"));
    d.em.emit(pending(kind, security, "b"));
    assert.ok(d.armed.length > 0, "no release timer was armed: the test proved nothing");
    assert.deepEqual(ids(d.got), [["a", 0]], "the second event is held inside the window");
    d.advance(1500);
    d.em.emit(pending(kind, security, "c"));
    assert.deepEqual(
      ids(d.got),
      [
        ["a", 0],
        ["c", 1],
      ],
      "the new event was not delivered with the held count, or the held one went out beside it",
    );
  });

  test(`emitter: with a timer that never fires, several held ${kind} events are counted in the new event's dropped`, () => {
    const d = deadTimer();
    for (const id of ["a", "b", "c", "d"]) d.em.emit(pending(kind, security, id));
    assert.deepEqual(ids(d.got), [["a", 0]]);
    d.advance(1500);
    d.em.emit(pending(kind, security, "e"));
    assert.deepEqual(ids(d.got), [
      ["a", 0],
      ["e", 3],
    ]);
  });
}

test("emitter: a live timer that has not run yet is cleared when an event arrives past the window", () => {
  let t = 10_000;
  const got: ExecutorEvent[] = [];
  const cbs: Array<() => void> = [];
  const cleared: unknown[] = [];
  const em = createEmitter({
    onEvent: (e) => void got.push(e),
    now: () => t,
    setTimeout: (fn) => {
      cbs.push(fn);
      return `handle-${cbs.length}`;
    },
    clearTimeout: (h) => void cleared.push(h),
  });
  for (const id of ["a", "b", "c"]) em.emit(pending("protocol-breach", true, id));
  assert.equal(cbs.length, 1, "one release timer was armed");
  t += 1500;
  em.emit(pending("protocol-breach", true, "d"));
  assert.deepEqual(ids(got), [
    ["a", 0],
    ["d", 2],
  ]);
  assert.deepEqual(cleared, ["handle-1"], "the armed timer was not cleared");
  cbs[0]?.();
  assert.deepEqual(
    ids(got),
    [
      ["a", 0],
      ["d", 2],
    ],
    "the stale timer delivered again",
  );
});

test("emitter: with a timer that never fires, close() still releases the held event", () => {
  const d = deadTimer();
  d.em.emit(pending("protocol-breach", true, "a"));
  d.em.emit(pending("protocol-breach", true, "b"));
  assert.deepEqual(ids(d.got), [["a", 0]]);
  d.em.close();
  assert.deepEqual(ids(d.got), [
    ["a", 0],
    ["b", 0],
  ]);
});

test("emitter: a live timer releases the held event at the window's end with its dropped count", () => {
  let t = 10_000;
  const got: ExecutorEvent[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const em = createEmitter({
    onEvent: (e) => void got.push(e),
    now: () => t,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout: () => {},
  });
  for (const id of ["a", "b", "c"]) em.emit(pending("protocol-breach", true, id));
  assert.deepEqual(ids(got), [["a", 0]]);
  assert.equal(timers.length, 1, "one release timer for the window");
  assert.equal(timers[0]?.ms, 1000);
  t += 1000;
  timers[0]?.fn();
  assert.deepEqual(ids(got), [
    ["a", 0],
    ["c", 1],
  ]);
  // The window restarted at the release: an event right after is held again.
  em.emit(pending("protocol-breach", true, "d"));
  assert.deepEqual(ids(got), [
    ["a", 0],
    ["c", 1],
  ]);
  t += 1000;
  timers[1]?.fn();
  assert.deepEqual(ids(got), [
    ["a", 0],
    ["c", 1],
    ["d", 0],
  ]);
});

for (const name of ["onEvent", "setTimeout", "clearTimeout"] as const)
  test(`emitter: an absent ${name} is not taken from Object.prototype`, () => {
    let called = 0;
    const options = {
      now: () => 10_000,
      onEvent: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    };
    const { [name]: _, ...rest } = options;
    const warn = console.warn;
    console.warn = () => {};
    try {
      polluted(
        name,
        () => {
          called++;
        },
        () => {
          const em = createEmitter(rest);
          em.emit(pending("start-failed", false, "a"));
          em.emit(pending("start-failed", false, "b"));
          em.close();
        },
      );
    } finally {
      console.warn = warn;
    }
    assert.equal(called, 0);
  });

test("emitter: a window with nothing held takes no inherited held event", () => {
  const d = deadTimer();
  polluted("held", pending("start-failed", false, "evil"), () => {
    d.em.emit(pending("start-failed", false, "a"));
    d.em.close();
  });
  assert.deepEqual(ids(d.got), [["a", 0]]);
});

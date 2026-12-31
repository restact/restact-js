// ADR 0042 slice X3b: the front's connect backoff (R11: 1 s doubling to 5 s). Test names carry an X3b number.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PendingEvent } from "../src/events.ts";
import { FakeClock } from "./scheduler-helpers.ts";

type Backoff = {
  admit(): { k: "blocked"; retryAfterMs: number } | { k: "go"; token: number };
  failed(token: number): number;
  connected(token: number): void;
};
type Mod = {
  CONNECT_STEPS_MS: readonly number[];
  createConnectBackoff(o: { now: () => number; emit: (e: PendingEvent) => void }): Backoff;
};

// A variable specifier: the failure then names the file while the module is absent.
async function load(): Promise<Mod> {
  const path = "../src/external/backoff.ts";
  try {
    return (await import(path)) as Mod;
  } catch (e) {
    assert.fail(path + " must exist and load: " + (e as Error).message);
  }
}

async function make() {
  const mod = await load();
  const clock = new FakeClock();
  const events: PendingEvent[] = [];
  const b = mod.createConnectBackoff({ now: clock.now, emit: (e) => events.push(e) });
  return { mod, clock, events, b };
}

const go = (b: Backoff): number => {
  const a = b.admit();
  assert.equal(a.k, "go", "admitted");
  return (a as { token: number }).token;
};

test("X3b.02 five failed probes report 1000, 2000, 4000, 5000 and 5000, each admitted only once until passes", async () => {
  const { mod, clock, b } = await make();
  assert.deepEqual([...mod.CONNECT_STEPS_MS], [1_000, 2_000, 4_000, 5_000]);
  for (const step of [1_000, 2_000, 4_000, 5_000, 5_000]) {
    const token = go(b);
    assert.equal(b.failed(token), step);
    assert.deepEqual(b.admit(), { k: "blocked", retryAfterMs: step });
    await clock.advance(step - 1);
    assert.deepEqual(b.admit(), { k: "blocked", retryAfterMs: 1 }, "one ms short of until");
    await clock.advance(1);
  }
  assert.equal(b.admit().k, "go");
});

test("X3b.03 a failure from a call admitted before the last failure leaves the step alone", async () => {
  const { clock, b } = await make();
  const early = go(b);
  const late = go(b); // two calls in flight on one epoch
  assert.equal(b.failed(late), 1_000);
  // The older call's own failure arrives after: no second step.
  const left = b.failed(early);
  assert.equal(left, 1_000, "the older token reports the time left, which is still 1000");
  await clock.advance(1_000);
  const probe = go(b);
  assert.equal(
    b.failed(probe),
    2_000,
    "the next probe's failure is the second step, so the older one moved nothing",
  );

  // A connected with an older token leaves the backoff in force; the current token resets it.
  await clock.advance(2_000);
  const stale = go(b);
  const current = go(b);
  assert.equal(b.failed(current), 4_000);
  b.connected(stale);
  assert.equal(b.admit().k, "blocked", "an older token's connected changes nothing");
  await clock.advance(4_000);
  const fresh = go(b);
  b.connected(fresh);
  assert.equal(b.admit().k, "go");
  assert.equal(b.failed(go(b)), 1_000, "after a reset the next failure is step 0 again");
});

test("X3b.04 backoff-entered once on leaving step 0, backoff-left once on reset, and no timer", async () => {
  const { clock, events, b } = await make();
  b.failed(go(b));
  assert.deepEqual(
    events.map((e) => e.kind),
    ["backoff-entered"],
  );
  await clock.advance(1_000);
  b.failed(go(b));
  assert.equal(events.length, 1, "a deeper step is not a second entry");
  await clock.advance(2_000);
  const t = go(b);
  b.connected(t);
  assert.deepEqual(
    events.map((e) => e.kind),
    ["backoff-entered", "backoff-left"],
  );
  b.connected(go(b));
  assert.equal(events.length, 2, "a connect with no backoff in force emits nothing");
  for (const e of events) {
    assert.equal(e.slot, null);
    assert.equal(e.security, false);
    assert.equal(e.classification, "connect");
  }
  assert.equal(clock.pending, 0, "the backoff arms no timer");
});

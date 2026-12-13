// Kill-rate backoff, the pure rule (ADR 0026 section 10; #317).
//
// Module under test: packages/runner/src/workerd/killrate.ts. It has no clock of its own: every timestamp comes from the
// caller, in milliseconds. It is loaded by a variable specifier so a missing module fails each test on its own assertion.
//
//   createKillRate() -> { kill(now), backingOff(now) }
//     kill(now)        records one child end that rejected, at `now`.
//     backingOff(now)  whether a backoff covers `now`. A backoff that starts at t for d ms covers [t, t + d).
//
// The rule: 4 kills within 60,000 ms, while not backing off, trip a backoff of min(30,000, 1,000 x 2^ladder) ms and the
// ladder rises by one. Kills during a backoff are recorded. The ladder returns to 0 after 60,000 ms with no kill once a
// backoff has ended. Time never runs backwards: a reading below the largest one seen counts as that largest one.
import assert from "node:assert/strict";
import { test } from "node:test";

type KillRate = { kill(now: number): void; backingOff(now: number): boolean };

async function create(): Promise<KillRate> {
  const spec = "../src/workerd/killrate.ts";
  const ns = (await import(spec).catch(() => undefined)) as Record<string, unknown> | undefined;
  assert.equal(
    typeof ns?.createKillRate,
    "function",
    "src/workerd/killrate.ts must export createKillRate",
  );
  return (ns as { createKillRate: () => KillRate }).createKillRate();
}

const T0 = 1_000_000;
const killN = (kr: KillRate, n: number, at: number) => {
  for (let i = 0; i < n; i++) kr.kill(at);
};
// Trips the rule with 4 kills at `at` and returns the backoff's length, measured from the answers alone.
function tripLength(kr: KillRate, at: number, expected: number): number {
  killN(kr, 4, at);
  assert.equal(kr.backingOff(at + expected - 1), true, `not backing off at +${expected - 1} ms`);
  assert.equal(kr.backingOff(at + expected), false, `still backing off at +${expected} ms`);
  return expected;
}

test("three kills in a minute do not trip; the fourth does, for 1,000 ms", async () => {
  const kr = await create();
  for (const dt of [0, 20_000, 40_000]) {
    kr.kill(T0 + dt);
    assert.equal(kr.backingOff(T0 + dt), false, `tripped after ${dt} ms with fewer than 4 kills`);
  }
  kr.kill(T0 + 59_999);
  assert.equal(kr.backingOff(T0 + 59_999), true, "the 4th kill within 60 s did not trip");
  assert.equal(kr.backingOff(T0 + 59_999 + 999), true, "the backoff ended before 1,000 ms");
  assert.equal(kr.backingOff(T0 + 59_999 + 1000), false, "the backoff outlasted 1,000 ms");
});

test("a fourth kill more than a minute after the first does not trip, and the window slides", async () => {
  const kr = await create();
  // 25 s apart: any 4 consecutive kills span 75 s, so the rate never reaches 4 in 60 s.
  for (let i = 0; i < 12; i++) {
    kr.kill(T0 + i * 25_000);
    assert.equal(kr.backingOff(T0 + i * 25_000), false, `tripped at kill ${i + 1}`);
  }
});

test("kills 61 s apart never trip", async () => {
  const kr = await create();
  for (let i = 0; i < 10; i++) {
    kr.kill(T0 + i * 61_000);
    assert.equal(kr.backingOff(T0 + i * 61_000), false, `tripped at kill ${i + 1}`);
  }
});

test("successive trips back off 1, 2, 4, 8, 16, 30 and 30 seconds", async () => {
  const kr = await create();
  let at = T0;
  for (const secs of [1, 2, 4, 8, 16, 30, 30]) {
    const ms = tripLength(kr, at, secs * 1000);
    at += ms;
  }
});

test("a trip right after a backoff ends, with no quiet minute, keeps climbing the ladder", async () => {
  const kr = await create();
  let at = T0;
  for (const secs of [1, 2, 4]) at += tripLength(kr, at, secs * 1000);
  // 30 s of quiet is not 60 s: the next trip is the fourth rung, 8 s.
  at += 30_000;
  tripLength(kr, at, 8000);
});

test("after a backoff ends and 60 s pass with no kill, the next trip is 1 s again", async () => {
  const kr = await create();
  let at = T0;
  for (const secs of [1, 2, 4]) at += tripLength(kr, at, secs * 1000);
  at += 61_000;
  assert.equal(kr.backingOff(at), false);
  tripLength(kr, at, 1000);
});

test("kills made during a backoff do not extend it, and they count toward the next window", async () => {
  const kr = await create();
  killN(kr, 4, T0);
  killN(kr, 6, T0 + 500);
  assert.equal(kr.backingOff(T0 + 999), true);
  assert.equal(kr.backingOff(T0 + 1000), false, "kills during the backoff lengthened it");
  // The kills recorded during the backoff are still inside the minute, so one more trips the second rung at once.
  kr.kill(T0 + 1000);
  assert.equal(kr.backingOff(T0 + 1000), true, "kills during a backoff were not remembered");
  assert.equal(kr.backingOff(T0 + 1000 + 1999), true);
  assert.equal(kr.backingOff(T0 + 1000 + 2000), false, "the second trip was not 2 s");
});

test("a clock that steps back does not end a backoff early", async () => {
  const kr = await create();
  killN(kr, 4, T0);
  assert.equal(kr.backingOff(T0 + 900), true);
  // The reading falls 5 s behind the one before it.
  assert.equal(kr.backingOff(T0 + 900 - 5000), true, "a reading in the past ended the backoff");
  assert.equal(kr.backingOff(T0 + 999), true);
  assert.equal(kr.backingOff(T0 + 1000), false);
});

test("a clock that steps back does not drop a kill from the window early", async () => {
  const kr = await create();
  kr.kill(T0 + 5000);
  // Two kills read 5 s early: they count as made at T0 + 5000, not at T0.
  kr.kill(T0);
  kr.kill(T0);
  // 59,000 ms after T0 + 5000. Taken at face value the two early kills are 64,000 ms old and fall out of the window.
  kr.kill(T0 + 64_000);
  assert.equal(
    kr.backingOff(T0 + 64_000),
    true,
    "kills read from a stepped-back clock left the window early",
  );
});

test("kills made during a backoff stay in the window: the fourth of them, a minute on, trips again", async () => {
  const kr = await create();
  killN(kr, 4, T0);
  killN(kr, 3, T0 + 500);
  // The last four kills are the three above and this one, 59,900 ms apart end to end.
  kr.kill(T0 + 60_400);
  assert.equal(
    kr.backingOff(T0 + 60_400),
    true,
    "kills made during the first backoff were dropped from the window",
  );
});

test("a kill read from a clock behind one already seen counts at the later time: the backoff", async () => {
  const kr = await create();
  assert.equal(kr.backingOff(T0 + 5000), false);
  // Four kills read 5 s early are made at T0 + 5000, so the backoff covers [T0 + 5000, T0 + 6000).
  killN(kr, 4, T0);
  assert.equal(kr.backingOff(T0 + 5999), true, "a stale reading started the backoff in the past");
  assert.equal(kr.backingOff(T0 + 6000), false);
});

test("a kill read from a clock behind one already seen counts at the later time: the window", async () => {
  const kr = await create();
  assert.equal(kr.backingOff(T0 + 5000), false);
  // The first kill reads 5 s early, so it counts at T0 + 5000 and the fourth, 59,000 ms later, is inside the minute.
  kr.kill(T0);
  kr.kill(T0 + 20_000);
  kr.kill(T0 + 40_000);
  kr.kill(T0 + 64_000);
  assert.equal(kr.backingOff(T0 + 64_000), true, "a stale kill aged out of the window early");
});

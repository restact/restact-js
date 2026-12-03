// CONTRACT, the adaptive poll interval of the workerd front (ADR 0026 section 5, W5 decisions section 3).
//
// Module: packages/runner/src/workerd/pollk.ts, pure: no clock, no timers, no I/O. The module does not exist yet; each
// test loads it by a variable specifier so the failure is a named missing module, not a typecheck error.
//
//   createPollK({ sentAt, deadlineAt }) -> { answer(arrivedAt): { stop: true } | { stop: false, k } }
//     sentAt      when the front sent session.run (the front cannot see when the child's interval began)
//     deadlineAt  the call's limit on the same clock
//     answer(t)   one poll that arrived at t. Constants: K0 256, K_MIN 16, K_CAP 65536, SLICE 150 ms, SLACK 20 ms,
//                 R0 14 ms, growth at most 4 times a poll.
//       left = deadlineAt - t; left <= 0 is stop.
//       poll 1: est = max(0.001, t - sentAt - R0) / K0, used for this answer only, never kept.
//       poll i >= 2: gap = t - lastAt; r = min(r, gap); e = max(0.001, gap - r); tau = max(tau, e / kPrev); est = tau.
//       k = clamp(floor(min(SLICE, left + SLACK) / est), K_MIN, min(4 * kPrev, K_CAP)); kPrev starts at K0.
import assert from "node:assert/strict";
import { test } from "node:test";

type Answer = { stop: true } | { stop: false; k: number };
type PollK = { answer(arrivedAt: number): Answer };
type Make = (o: { sentAt: number; deadlineAt: number }) => PollK;

async function load(): Promise<Make> {
  let ns: Record<string, unknown>;
  try {
    // A variable specifier: the module does not exist yet, and a literal path would fail typecheck, not the test.
    const path = "../src/workerd/pollk.ts";
    ns = (await import(path)) as Record<string, unknown>;
  } catch (e) {
    assert.fail(`src/workerd/pollk.ts must exist and load: ${(e as Error).message}`);
  }
  assert.equal(typeof ns.createPollK, "function", "src/workerd/pollk.ts must export createPollK");
  return ns.createPollK as Make;
}

const ks = (answers: Answer[]) =>
  answers.map((a) => {
    assert.equal(a.stop, false, "an answer stopped a call that had time left");
    return (a as { k: number }).k;
  });
// Float division in the rule makes an unclamped k land within a count of the ideal, so those are compared loosely.
const near = (k: number, ideal: number) =>
  assert.ok(Math.abs(k - ideal) <= Math.max(2, ideal * 0.01), `k ${k} is not near ${ideal}`);

test("pollk: poll 1 reads the cost from the time since the send, minus the 14 ms round trip, over 256 ticks", async () => {
  const make = await load();
  // 64 ms of compute over 256 ticks is 0.25 ms a tick, so 150 ms holds 600 ticks.
  const p = make({ sentAt: 0, deadlineAt: 1e9 });
  assert.deepEqual(p.answer(78), { stop: false, k: 600 });
});

test("pollk: a poll 1 that arrives inside the round-trip allowance grows at most 4 times from K0", async () => {
  const make = await load();
  const p = make({ sentAt: 0, deadlineAt: 1e9 });
  // t - sentAt - R0 is negative: the 0.001 floor keeps the estimate finite and the 4x bound holds the answer.
  assert.deepEqual(p.answer(5), { stop: false, k: 1024 });
});

test("pollk: poll 1 keeps no tau, so K recovers at most 4 times a poll after a 2 s cold start", async () => {
  const make = await load();
  const p = make({ sentAt: 0, deadlineAt: 1e9 });
  const out: Answer[] = [];
  // The cold start puts 2 s between the send and poll 1; the provisional estimate is about 7.8 ms a tick.
  let t = 2000;
  out.push(p.answer(t));
  const first = ks(out)[0] as number;
  assert.ok(first >= 16 && first <= 25, `poll 1 after a cold start answered ${first}`);
  // The child's real tick is 0.05 ms: each interval is a 14 ms round trip plus k ticks.
  for (let i = 0; i < 5; i++) {
    t += 14 + (ks(out).at(-1) as number) * 0.05;
    out.push(p.answer(t));
  }
  const got = ks(out);
  for (let i = 1; i < got.length; i++)
    assert.ok(
      (got[i] as number) <= 4 * (got[i - 1] as number),
      `poll ${i + 1} grew more than 4x: ${got.join(", ")}`,
    );
  // Had poll 1's 7.8 ms been kept as tau, K would sit near 19 for the whole call.
  assert.ok(
    (got[1] as number) >= 4 * first - 4,
    `K did not recover from the cold start: ${got.join(", ")}`,
  );
  near(got.at(-1) as number, 3000);
});

test("pollk: with no compute between polls K grows by 4 each poll to the cap of 65,536", async () => {
  const make = await load();
  const p = make({ sentAt: 0, deadlineAt: 1e9 });
  const out = [p.answer(1)];
  let t = 1;
  for (let i = 0; i < 5; i++) {
    t += 14; // a bare round trip: the floor keeps the estimate positive
    out.push(p.answer(t));
  }
  assert.deepEqual(ks(out), [1024, 4096, 16384, 65536, 65536, 65536]);
});

test("pollk: a tick cost above 9.4 ms clamps K to the floor of 16", async () => {
  const make = await load();
  const p = make({ sentAt: 0, deadlineAt: 1e9 });
  // 2560 ms of compute over 256 ticks is 10 ms a tick; 150 / 10 is 15, under the floor.
  assert.deepEqual(p.answer(2574), { stop: false, k: 16 });
});

test("pollk: the answer aims just past the deadline, so the window is the time left plus 20 ms", async () => {
  const make = await load();
  const p = make({ sentAt: 0, deadlineAt: 88 });
  // left is 10 ms, window 30 ms, tick 0.25 ms.
  assert.deepEqual(p.answer(78), { stop: false, k: 120 });
});

test("pollk: after poll 1 the estimate is the largest cost seen, and one heavy interval keeps K low", async () => {
  const make = await load();
  const p = make({ sentAt: 0, deadlineAt: 1e9 });
  const a1 = ks([p.answer(78)])[0] as number; // 600
  let t = 78;
  // A cheap interval: 600 ticks at 0.25 ms.
  t += 14 + a1 * 0.25;
  const a2 = ks([p.answer(t)])[0] as number;
  near(a2, 600);
  // One heavy interval: the same ticks now cost 2 ms each.
  t += 14 + a2 * 2;
  const a3 = ks([p.answer(t)])[0] as number;
  near(a3, 75); // 150 / 2
  // Cheap again: tau is a running maximum, so K stays at the heavy answer, not back at 600.
  t += 14 + a3 * 0.25;
  const a4 = ks([p.answer(t)])[0] as number;
  assert.ok(a4 <= a3 + 2, `K rose after one heavy tick: ${a3} then ${a4}`);
});

test("pollk: the smallest gap seen becomes the round trip, so later gaps count less of it as compute", async () => {
  const make = await load();
  const p = make({ sentAt: 0, deadlineAt: 1e9 });
  assert.deepEqual(p.answer(2574), { stop: false, k: 16 });
  // A 12 ms gap: r drops from 14 to 12 and the interval counts as no compute, so K grows to its 4x bound.
  assert.deepEqual(p.answer(2586), { stop: false, k: 64 });
  // A 62 ms gap is 50 ms of compute over 64 ticks against r = 12 (0.78125 ms a tick, K 192); with r left at 14 it
  // would read 48 ms and answer 200.
  assert.deepEqual(p.answer(2648), { stop: false, k: 192 });
});

test("pollk: at or past the deadline the answer is stop", async () => {
  const make = await load();
  assert.deepEqual(make({ sentAt: 0, deadlineAt: 100 }).answer(100), { stop: true });
  assert.deepEqual(make({ sentAt: 0, deadlineAt: 100 }).answer(250), { stop: true });
  const p = make({ sentAt: 0, deadlineAt: 100 });
  assert.equal(p.answer(60).stop, false);
  assert.deepEqual(p.answer(100.5), { stop: true });
});

// A child that counts k ticks between polls at a fixed cost. The poll costs a 14 ms round trip, and the child starts
// computing coldMs after the send. Returns when the front's stop answer arrived.
function stopAt(make: Make, tickMs: number, deadlineMs: number, coldMs: number): number {
  const p = make({ sentAt: 0, deadlineAt: deadlineMs });
  let k = 256;
  let t = coldMs;
  for (let i = 0; i < 100_000; i++) {
    t += k * tickMs + 14;
    const a = p.answer(t);
    if (a.stop) return t;
    k = a.k;
  }
  assert.fail("the simulated call was never stopped");
}

for (const [tickMs, label] of [
  [0.043, "43 us"],
  [1.1, "1.1 ms"],
] as const) {
  test(`pollk: a child at ${label} a tick is stopped within 160 ms past the deadline`, async () => {
    const make = await load();
    for (const deadlineMs of [300, 1000, 30_000]) {
      for (const coldMs of [0, 2000]) {
        if (coldMs >= deadlineMs) continue;
        const t = stopAt(make, tickMs, deadlineMs, coldMs);
        assert.ok(t >= deadlineMs, `stopped at ${t}, before the ${deadlineMs} ms deadline`);
        assert.ok(
          t - deadlineMs <= 160,
          `${label}: stop arrived ${t - deadlineMs} ms past a ${deadlineMs} ms deadline`,
        );
      }
    }
  });
}

// 16 ticks at 42 ms is 672 ms: the floor K_MIN bounds the overrun, so the promise here is 1 s, not 160 ms. Note for
// the architect: the W5 brief's "160 ms at 42 ms a tick" cannot hold with K_MIN 16 (ADR 0026 section 5 says 1 s).
test("pollk: a child at 42 ms a tick is stopped within 1 s past a 30 s deadline", async () => {
  const make = await load();
  const t = stopAt(make, 42, 30_000, 0);
  assert.ok(t >= 30_000, `stopped at ${t}, before the deadline`);
  assert.ok(t - 30_000 <= 1000, `stop arrived ${t - 30_000} ms past the deadline`);
});

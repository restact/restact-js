// The front's budget ledger (ADR 0026 section 10, #317): leases child time from the BUDGET object ahead of
// a frame, spends it locally, and returns what is unspent. Fake stub, clocks and timers; no Cloudflare, no workerd.
//
// A scenario that needs the unspent balance as a number reads it from the give-back: a first busy period leases a large
// block and releases it, so 210,000 ms sit idle (u is 10,000 for the 3,600 s figure); a second, small period then ends
// and gives back everything above its own keep. What it gives is exactly what the charges left.
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { pollutedAsync } from "./pollute.ts";
import {
  type Any,
  DAY1,
  DAY2,
  END1,
  END2,
  fakeClock,
  fakeStub,
  flush,
  grantWant,
  makeLedger,
  makeObject,
  NEVER,
} from "./workerd-budget-helpers.ts";

// A hold that never settles must fail the test, not hang the run.
const test = (name: string, fn: () => Promise<void>) => nodeTest(name, { timeout: 10_000 }, fn);

const FIGURE = 3_600_000; // 3,600 s, so u = 10,000 ms
const U = 10_000;

// Leaves 210,000 ms idle and no hold outstanding.
async function withIdle(o: Parameters<typeof makeLedger>[0] = {}) {
  const w = await makeLedger({ figureMs: FIGURE, ...o });
  const big = w.ledger.reserve(200_000, NEVER);
  assert.deepEqual(await big.ready, { ok: true });
  big.release();
  await flush();
  assert.equal(w.stub.leases.length, 1);
  assert.deepEqual(w.stub.gives, [], "an idle balance equal to the keep is not given back");
  return w;
}

// Runs one small frame and returns what the ledger gave back afterwards.
async function giveAfter(
  w: Awaited<ReturnType<typeof withIdle>>,
  frame: (hold: Any, clock: ReturnType<typeof fakeClock>) => void,
) {
  const hold = w.ledger.reserve(1000, NEVER);
  assert.deepEqual(await hold.ready, { ok: true });
  frame(hold, w.clock);
  await flush();
  assert.equal(w.stub.leases.length, 1, "the idle balance covered the frame: no second lease");
  assert.equal(w.stub.gives.length, 1);
  return w.stub.gives[0]?.req;
}
// The keep of that small period is its largest reservation (1,000) plus u.
const KEEP = 1000 + U;

async function giveAfterNoCheck(w: Awaited<ReturnType<typeof withIdle>>) {
  const hold = w.ledger.reserve(1000, NEVER);
  await hold.ready;
  hold.release();
  await flush();
}

// ---------------------------------------------------------------------------------------------------------------------
// Reserving and leasing

test("a reservation the idle balance covers makes no call", async () => {
  const w = await withIdle();
  const h = w.ledger.reserve(50_000, NEVER);
  assert.deepEqual(await h.ready, { ok: true });
  assert.equal(w.stub.leases.length, 1);
});

test("the stub is built on the first lease, never at construction", async () => {
  const w = await makeLedger({ figureMs: FIGURE });
  assert.equal(w.stub.factoryCalls, 0);
  const h = w.ledger.reserve(1000, NEVER);
  await h.ready;
  assert.equal(w.stub.factoryCalls, 1);
});

test("a shortfall makes one lease: needMs is the shortfall, wantMs the shortfall plus u, and the call carries v and the figure", async () => {
  const w = await makeLedger({ figureMs: FIGURE });
  const h = w.ledger.reserve(13_000, NEVER);
  await h.ready;
  assert.deepEqual(w.stub.leases[0]?.req, {
    v: 1,
    needMs: 13_000,
    wantMs: 13_000 + U,
    figureMs: FIGURE,
  });
});

test("a partial shortfall leases the shortfall only, plus u", async () => {
  const w = await makeLedger({ figureMs: FIGURE });
  const a = w.ledger.reserve(13_000, NEVER); // grant 23,000: 10,000 idle after A
  await a.ready;
  const b = w.ledger.reserve(13_000, NEVER);
  await b.ready;
  assert.equal(w.stub.leases.length, 2);
  assert.deepEqual(w.stub.leases[1]?.req, {
    v: 1,
    needMs: 3000,
    wantMs: 3000 + U,
    figureMs: FIGURE,
  });
});

test("concurrent shortfalls share one lease in flight, and each waiter is served in order from its grant", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub() });
  const a = w.ledger.reserve(13_000, NEVER);
  await flush();
  const b = w.ledger.reserve(5000, NEVER);
  const c = w.ledger.reserve(3000, NEVER);
  await flush();
  assert.equal(w.stub.leases.length, 1, "one lease at a time per isolate");
  const order: string[] = [];
  for (const [name, h] of [
    ["a", a],
    ["b", b],
    ["c", c],
  ] as const)
    void h.ready.then(() => order.push(name));
  w.stub.leases[0]?.resolve({ status: "granted", grantedMs: 23_000, day: DAY1, endsAt: END1 });
  await flush();
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.equal(w.stub.leases.length, 1, "13,000 + 5,000 + 3,000 fits the grant: no second lease");
});

test("a waiter that is still short after a grant starts the next lease", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub() });
  const a = w.ledger.reserve(13_000, NEVER);
  await flush();
  const b = w.ledger.reserve(13_000, NEVER);
  await flush();
  w.stub.leases[0]?.resolve({ status: "granted", grantedMs: 23_000, day: DAY1, endsAt: END1 });
  await flush();
  assert.deepEqual(await a.ready, { ok: true });
  assert.equal(w.stub.leases.length, 2);
  w.stub.leases[1]?.resolve({ status: "granted", grantedMs: 13_000, day: DAY1, endsAt: END1 });
  assert.deepEqual(await b.ready, { ok: true });
});

test("a waiter whose gone settles leaves the queue; a grant nobody waits for goes to the idle balance", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub() });
  let leave: () => void = () => undefined;
  const gone = new Promise<void>((r) => (leave = r));
  const a = w.ledger.reserve(13_000, gone);
  await flush();
  leave();
  const refusal = await a.ready;
  assert.equal(refusal.ok, false);
  assert.equal(refusal.reason, "gone");
  w.stub.leases[0]?.resolve({ status: "granted", grantedMs: 23_000, day: DAY1, endsAt: END1 });
  await flush();
  const b = w.ledger.reserve(20_000, NEVER);
  assert.deepEqual(await b.ready, { ok: true });
  assert.equal(w.stub.leases.length, 1, "the abandoned grant paid for the next frame");
});

// ---------------------------------------------------------------------------------------------------------------------
// Charging

test("settle charges the front's wall time from the send, rounded up, and gives the rest back", async () => {
  const w = await withIdle();
  const g = await giveAfter(w, (h, c) => {
    h.shrink(500);
    c.advance(200.5);
    h.settle("answered");
  });
  assert.equal(g.ms, 210_000 - 201 - KEEP);
});

test("a frame answered in under a millisecond is charged 1 ms", async () => {
  const w = await withIdle();
  const g = await giveAfter(w, (h) => {
    h.shrink(500);
    h.settle("answered");
  });
  assert.equal(g.ms, 210_000 - 1 - KEEP);
});

test("a charge never exceeds R, the size the hold shrank to", async () => {
  const w = await withIdle();
  const g = await giveAfter(w, (h, c) => {
    h.shrink(500);
    c.advance(4000);
    h.settle("answered");
  });
  assert.equal(g.ms, 210_000 - 500 - KEEP);
});

test("a frame whose run rejected is charged R, however fast it failed", async () => {
  const w = await withIdle();
  const g = await giveAfter(w, (h, c) => {
    h.shrink(500);
    c.advance(10);
    h.settle("rejected");
  });
  assert.equal(g.ms, 210_000 - 500 - KEEP);
});

test("a hold released before send charges nothing", async () => {
  const w = await withIdle();
  const g = await giveAfter(w, (h) => h.release());
  assert.equal(g.ms, 210_000 - KEEP);
});

test("shrinking at send returns the difference to the idle balance at once", async () => {
  const w = await makeLedger({ figureMs: FIGURE });
  const a = w.ledger.reserve(100_000, NEVER); // grant 110,000: 10,000 idle after A
  await a.ready;
  a.shrink(5000);
  const b = w.ledger.reserve(100_000, NEVER);
  assert.deepEqual(await b.ready, { ok: true });
  assert.equal(w.stub.leases.length, 1, "A returned 95,000 at send: B is covered with no call");
});

// ---------------------------------------------------------------------------------------------------------------------
// Give-back

test("the balance is lowered before give is called", async () => {
  const w = await withIdle();
  let probe: Any;
  w.stub.onGive = () => {
    // A frame reserved from inside give must find the balance already lowered, so it has to lease.
    probe = w.ledger.reserve(50_000, NEVER);
  };
  await giveAfterNoCheck(w);
  assert.ok(probe, "give was called");
  assert.equal(
    w.stub.leases.length,
    2,
    "the probe leased: the 50,000 was not still on the balance when give ran",
  );
});

test("the give carries v, the day of the grant and the amount", async () => {
  const w = await withIdle();
  const g = await giveAfter(w, (h) => h.release());
  assert.deepEqual(g, { v: 1, day: DAY1, ms: 210_000 - KEEP });
});

test("nothing is given back while a hold is outstanding", async () => {
  const w = await withIdle();
  const a = w.ledger.reserve(1000, NEVER);
  const b = w.ledger.reserve(1000, NEVER);
  await Promise.all([a.ready, b.ready]);
  a.release();
  await flush();
  assert.deepEqual(w.stub.gives, [], "B is still outstanding");
  b.release();
  await flush();
  assert.equal(w.stub.gives.length, 1);
});

test("nothing is given back while a lease is in flight", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub() });
  const big = w.ledger.reserve(200_000, NEVER);
  await flush();
  w.stub.leases[0]?.resolve({ status: "granted", grantedMs: 210_000, day: DAY1, endsAt: END1 });
  await big.ready;
  big.release();
  await flush();
  const small = w.ledger.reserve(1000, NEVER);
  await small.ready;
  void w.ledger.reserve(900_000, NEVER); // short: a second lease goes out and stays pending
  await flush();
  assert.equal(w.stub.leases.length, 2, "the second lease is in flight");
  small.release();
  await flush();
  assert.deepEqual(w.stub.gives, []);
});

test("a give that rejects, or throws, changes nothing locally and leaves no unhandled rejection", async () => {
  for (const impl of [
    () => Promise.reject(new Error("object unreachable")),
    () => {
      throw new Error("sync");
    },
  ]) {
    const w = await withIdle();
    w.stub.giveImpl = impl;
    await giveAfter(w, (h) => h.release());
    await flush();
    // The amount stays off the local balance: the object keeps counting it, so a frame needing it must lease again.
    const h = w.ledger.reserve(50_000, NEVER);
    await flush();
    assert.equal(w.stub.leases.length, 2, "a failed give is lost, not restored");
    void h;
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Unit size

for (const [seconds, expected] of [
  [3600, 10_000],
  [86_400, 86_400],
  [10_000_000, 300_000],
] as const) {
  test(`u is ${expected} ms for a figure of ${seconds} s`, async () => {
    const w = await makeLedger({ figureMs: seconds * 1000 });
    await w.ledger.reserve(1000, NEVER).ready;
    assert.equal(w.stub.leases[0]?.req.wantMs, 1000 + expected);
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The object cannot be reached

test("a grant above wantMs is clamped to wantMs", async () => {
  const w = await makeLedger({
    figureMs: FIGURE,
    stub: fakeStub({
      grant: (req: Any) => ({
        status: "granted",
        grantedMs: req.wantMs * 10,
        day: DAY1,
        endsAt: END1,
      }),
    }),
  });
  const a = w.ledger.reserve(1000, NEVER); // want 11,000
  await a.ready;
  const b = w.ledger.reserve(10_001, NEVER); // idle is 10,000 if clamped, 98,000 if not
  await b.ready;
  assert.equal(w.stub.leases.length, 2);
});

const BAD_ANSWERS: [string, (req: Any) => unknown][] = [
  [
    "a grant below needMs",
    (r) => ({ status: "granted", grantedMs: r.needMs - 1, day: DAY1, endsAt: END1 }),
  ],
  ["a grant of 0", () => ({ status: "granted", grantedMs: 0, day: DAY1, endsAt: END1 })],
  ["null", () => null],
  ["a string", () => "granted"],
  ["an empty object", () => ({})],
  ["an unknown status", () => ({ status: "maybe", grantedMs: 5000, day: DAY1, endsAt: END1 })],
  ["a granted answer without grantedMs", () => ({ status: "granted", day: DAY1, endsAt: END1 })],
  [
    "a grantedMs that is a string",
    () => ({ status: "granted", grantedMs: "5000", day: DAY1, endsAt: END1 }),
  ],
  [
    "a grantedMs of NaN",
    () => ({ status: "granted", grantedMs: Number.NaN, day: DAY1, endsAt: END1 }),
  ],
  [
    "a grantedMs that is not an integer",
    () => ({ status: "granted", grantedMs: 5000.5, day: DAY1, endsAt: END1 }),
  ],
  ["a granted answer without endsAt", () => ({ status: "granted", grantedMs: 5000, day: DAY1 })],
  ["a granted answer without day", () => ({ status: "granted", grantedMs: 5000, endsAt: END1 })],
  ["an unavailable answer", () => ({ status: "unavailable", reason: "bad-request" })],
];

for (const [name, answer] of BAD_ANSWERS) {
  test(`${name} refuses with budget-unreachable and a 1,000 ms backoff`, async () => {
    const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub({ grant: answer }) });
    const r = await w.ledger.reserve(1000, NEVER).ready;
    assert.deepEqual(
      { ok: r.ok, reason: r.reason, retryAfterMs: r.retryAfterMs },
      { ok: false, reason: "budget-unreachable", retryAfterMs: 1000 },
    );
  });
}

test("a wire mismatch from the object refuses as budget-wire-mismatch", async () => {
  const w = await makeLedger({
    figureMs: FIGURE,
    stub: fakeStub({ grant: () => ({ status: "unavailable", reason: "wire-mismatch" }) }),
  });
  const r = await w.ledger.reserve(1000, NEVER).ready;
  assert.equal(r.ok, false);
  assert.equal(r.reason, "budget-wire-mismatch");
  assert.ok(r.retryAfterMs >= 1000);
});

test("an answer whose status is an accessor grants nothing while Object.prototype has a value", async () => {
  const stub = fakeStub({
    grant: (req) => {
      const { grantedMs, day, endsAt } = grantWant()(req);
      return {
        get status() {
          return "granted";
        },
        grantedMs,
        day,
        endsAt,
      };
    },
  });
  const w = await makeLedger({ stub });
  const r = await pollutedAsync("value", "granted", () => w.ledger.reserve(1000, NEVER).ready);
  assert.equal((r as Any).ok, false);
  assert.equal((r as Any).reason, "budget-unreachable");
});

test("a rejected call refuses with budget-unreachable", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub() });
  const h = w.ledger.reserve(1000, NEVER);
  await flush();
  w.stub.leases[0]?.reject(new Error("object unreachable"));
  const r = await h.ready;
  assert.deepEqual(
    { ok: r.ok, reason: r.reason, retryAfterMs: r.retryAfterMs },
    { ok: false, reason: "budget-unreachable", retryAfterMs: 1000 },
  );
});

test("a call that hangs is cut at 5,000 ms on the front's timer and refuses with budget-unreachable", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub() });
  const h = w.ledger.reserve(1000, NEVER);
  let result = undefined as Any;
  void h.ready.then((r: unknown) => (result = r));
  await flush();
  w.clock.advance(4999);
  await flush();
  assert.equal(result as unknown, undefined, "still waiting at 4,999 ms");
  w.clock.advance(1);
  await flush();
  assert.deepEqual(
    {
      ok: (result as Any)?.ok,
      reason: (result as Any)?.reason,
      retryAfterMs: (result as Any)?.retryAfterMs,
    },
    { ok: false, reason: "budget-unreachable", retryAfterMs: 1000 },
  );
});

test("the backoff doubles from 1,000 ms to 30,000 ms, and no call is made during it", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub({ grant: () => null }) });
  const seen: number[] = [];
  for (let i = 0; i < 8; i++) {
    const r = await w.ledger.reserve(1000, NEVER).ready;
    seen.push(r.retryAfterMs);
    const calls = w.stub.leases.length;
    w.clock.advance(r.retryAfterMs - 1);
    const during = await w.ledger.reserve(1000, NEVER).ready;
    assert.equal(during.reason, "budget-unreachable");
    assert.equal(during.retryAfterMs, 1, "the backoff left");
    assert.equal(w.stub.leases.length, calls, "no lease inside the backoff");
    w.clock.advance(1);
  }
  assert.deepEqual(seen, [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
});

test("a grant ends the backoff and the next failure starts at 1,000 ms again", async () => {
  let fail = true;
  const w = await makeLedger({
    figureMs: FIGURE,
    stub: fakeStub({
      grant: (req: Any) =>
        fail ? null : { status: "granted", grantedMs: req.wantMs, day: DAY1, endsAt: END1 },
    }),
  });
  assert.equal((await w.ledger.reserve(1000, NEVER).ready).retryAfterMs, 1000);
  w.clock.advance(1000);
  assert.equal((await w.ledger.reserve(1000, NEVER).ready).retryAfterMs, 2000);
  w.clock.advance(2000);
  fail = false;
  const ok = w.ledger.reserve(1000, NEVER);
  assert.deepEqual(await ok.ready, { ok: true });
  ok.release();
  await flush();
  // Drop the grant's day so the next frame must lease: the day ends.
  w.clock.advance(END1 - w.clock.wall + 1);
  fail = true;
  assert.equal((await w.ledger.reserve(1000, NEVER).ready).retryAfterMs, 1000);
});

test("check answers a refusal synchronously inside the backoff when the idle balance cannot cover the need", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub({ grant: () => null }) });
  assert.equal(w.ledger.check(1000), undefined, "nothing is known yet");
  await w.ledger.reserve(1000, NEVER).ready;
  const r = w.ledger.check(1000);
  assert.deepEqual(
    { reason: r?.reason, retryAfterMs: r?.retryAfterMs },
    { reason: "budget-unreachable", retryAfterMs: 1000 },
  );
  w.clock.advance(1000);
  assert.equal(w.ledger.check(1000), undefined, "the backoff is over");
});

test("granted time stays usable inside the backoff: check passes and a covered reservation runs", async () => {
  let fail = false;
  const w = await makeLedger({
    figureMs: FIGURE,
    stub: fakeStub({
      grant: (req: Any) =>
        fail ? null : { status: "granted", grantedMs: req.wantMs, day: DAY1, endsAt: END1 },
    }),
  });
  const a = w.ledger.reserve(1000, NEVER); // idle 10,000 after A
  await a.ready;
  fail = true;
  const b = w.ledger.reserve(20_000, NEVER);
  assert.equal((await b.ready).ok, false);
  assert.equal(w.ledger.check(5000), undefined, "the idle balance covers 5,000");
  assert.equal(w.ledger.check(20_000)?.reason, "budget-unreachable");
  const c = w.ledger.reserve(5000, NEVER);
  assert.deepEqual(await c.ready, { ok: true });
});

// ---------------------------------------------------------------------------------------------------------------------
// The day's figure is spent

const spent =
  (leftMs: number, day = DAY1, endsAt = END1) =>
  () => ({ status: "spent", leftMs, day, endsAt });

nodeTest("a front can lease again after another front returns a burst's unused time", async (t) => {
  const clock = fakeClock();
  t.mock.method(Date, "now", clock.wallNow);
  const { obj, storage } = await makeObject();
  const stub = fakeStub({ grant: (req) => obj.lease(req) });
  stub.giveImpl = (req) => obj.give(req);
  const opts = { clock, stub, figureMs: 100_000 };
  const { ledger: a } = await makeLedger(opts);
  const { ledger: b } = await makeLedger(opts);
  const burst = Array.from({ length: 3 }, () => a.reserve(33_000, NEVER));
  for (const hold of burst) {
    assert.deepEqual(await hold.ready, { ok: true });
    hold.shrink(33_000);
  }
  assert.equal((await b.reserve(5000, NEVER).ready).reason, "budget-spent");
  const calls = stub.leases.length;
  clock.advance(50);
  for (const hold of burst) hold.settle("answered");
  await flush();
  assert.equal(storage.puts.at(-1)?.value.grantedMs, 43_150);

  clock.advance(59_949);
  assert.equal((await b.reserve(5000, NEVER).ready).reason, "budget-spent");
  assert.equal(stub.leases.length, calls);
  clock.advance(1);
  assert.equal(b.check(5000), undefined);
  assert.deepEqual(await b.reserve(5000, NEVER).ready, { ok: true });
  assert.equal(stub.leases.length, calls + 1);
});

test("spent expires at UTC midnight when it comes before the next retry", async () => {
  const clock = fakeClock(END1 - 5000);
  const w = await makeLedger({ clock, stub: fakeStub({ grant: spent(500) }) });
  assert.deepEqual(await w.ledger.reserve(1000, NEVER).ready, {
    ok: false,
    reason: "budget-spent",
    retryAfterMs: 5000,
  });
  clock.advance(4999);
  assert.equal(w.ledger.check(600)?.retryAfterMs, 1);
  clock.advance(1);
  assert.equal(w.ledger.check(600), undefined);
});

test("a still-spent budget gets one lease per minute on demand, even for a burst", async () => {
  const w = await makeLedger({ stub: fakeStub({ grant: spent(500) }) });
  for (let round = 1; round <= 3; round++) {
    assert.equal(w.ledger.check(600), undefined);
    assert.equal(w.stub.leases.length, round - 1, "no background lease");
    const burst = Array.from({ length: 10 }, () => w.ledger.reserve(600, NEVER));
    for (const hold of burst) {
      assert.deepEqual(await hold.ready, {
        ok: false,
        reason: "budget-spent",
        retryAfterMs: 60_000,
      });
    }
    w.clock.advance(59_999);
    assert.deepEqual(w.ledger.check(600), { reason: "budget-spent", retryAfterMs: 1 });
    assert.equal((await w.ledger.reserve(600, NEVER).ready).retryAfterMs, 1);
    assert.equal(w.stub.leases.length, round);
    w.clock.advance(1);
  }
  assert.equal(w.events.length, 1, "one backoff-entered for the day");
  assert.equal(w.events[0].retryAfterMs, 60_000);
});

test("a need at or below leftMs asks the object again", async () => {
  // An honest object answers spent only when less than the need is left, then grants what a smaller need asks for.
  const stub = fakeStub({
    grant: (req: Any, n: number) => (n === 0 ? spent(500)() : grantWant()(req)),
  });
  const w = await makeLedger({ figureMs: FIGURE, stub });
  await w.ledger.reserve(1000, NEVER).ready;
  const calls = w.stub.leases.length;
  assert.equal(w.ledger.check(500), undefined);
  assert.deepEqual(await w.ledger.reserve(500, NEVER).ready, { ok: true });
  assert.equal(w.stub.leases.length, calls + 1);
});

test("spent with leftMs at or above the need is a bad answer: unreachable, one lease, one backoff", async () => {
  const stub = fakeStub({
    grant: (req: Any) => ({ status: "spent", leftMs: req.needMs, day: DAY1, endsAt: END1 }),
  });
  const w = await makeLedger({ figureMs: FIGURE, stub });
  const r = await Promise.race([w.ledger.reserve(5000, NEVER).ready, flush().then(() => "hung")]);
  assert.equal((r as Any).reason, "budget-unreachable");
  assert.equal(w.stub.leases.length, 1, "the ask is not repeated");
  assert.deepEqual(
    w.events.map((e: Any) => [e.kind, e.classification]),
    [["backoff-entered", "budget-unreachable"]],
  );
});

// ---------------------------------------------------------------------------------------------------------------------
// The day rolls

test("at endsAt the balance drops and the next need leases, though the old balance would cover it", async () => {
  const w = await makeLedger({ figureMs: FIGURE });
  const a = w.ledger.reserve(1000, NEVER); // idle 10,000 after A
  await a.ready;
  a.release();
  await flush();
  const before = w.stub.leases.length;
  assert.deepEqual(await w.ledger.reserve(5000, NEVER).ready, { ok: true });
  assert.equal(w.stub.leases.length, before, "inside the day the balance covers it");
  w.clock.advance(END1 - w.clock.wall);
  const h = w.ledger.reserve(1000, NEVER);
  await h.ready;
  assert.equal(w.stub.leases.length, before + 1, "at endsAt the day's balance is gone");
});

test("a hold from the old day returns nothing into the new day's balance", async () => {
  const stub = fakeStub({
    grant: (req: Any, n: number) => grantWant(n === 0 ? DAY1 : DAY2, n === 0 ? END1 : END2)(req),
  });
  const w = await makeLedger({ figureMs: FIGURE, stub });
  const old = w.ledger.reserve(1000, NEVER);
  await old.ready;
  w.clock.advance(END1 - w.clock.wall);
  const fresh = w.ledger.reserve(1000, NEVER);
  await fresh.ready;
  assert.equal(stub.leases.length, 2);
  old.shrink(500);
  old.settle("answered");
  fresh.shrink(500);
  w.clock.advance(100);
  fresh.settle("answered");
  await flush();
  // Day 2 balance: 11,000 - 1,000 + 500 + 400 = 10,900, below the keep of 11,000. Any return from the old hold would
  // lift it above and show up as a give.
  assert.deepEqual(stub.gives, []);
});

// ---------------------------------------------------------------------------------------------------------------------
// Events

const entered = (ev: Any[], c?: string) =>
  ev.filter((e) => e.kind === "backoff-entered" && (c === undefined || e.classification === c));
const left = (ev: Any[], c?: string) =>
  ev.filter((e) => e.kind === "backoff-left" && (c === undefined || e.classification === c));

test("one backoff-entered per unreachable backoff and one backoff-left (period-ended) at the first lease after it", async () => {
  let fail = true;
  const w = await makeLedger({
    figureMs: FIGURE,
    stub: fakeStub({
      grant: (req: Any) =>
        fail ? null : { status: "granted", grantedMs: req.wantMs, day: DAY1, endsAt: END1 },
    }),
  });
  await w.ledger.reserve(1000, NEVER).ready;
  assert.equal(entered(w.events, "budget-unreachable").length, 1);
  for (let i = 0; i < 5; i++) await w.ledger.reserve(1000, NEVER).ready; // refused inside the backoff
  assert.equal(entered(w.events).length, 1, "a refusal inside the backoff is not a new backoff");
  assert.equal(left(w.events).length, 0);
  w.clock.advance(1000);
  fail = false;
  assert.deepEqual(await w.ledger.reserve(1000, NEVER).ready, { ok: true });
  assert.equal(left(w.events, "period-ended").length, 1);
  assert.equal(left(w.events).length, 1);
  assert.equal(entered(w.events).length, 1);
});

test("a spent day emits one backoff-entered (budget-spent), and one backoff-left (day-rolled) at the next day's first grant", async () => {
  const stub = fakeStub({
    grant: (req: Any, n: number) =>
      n < 1 ? { status: "spent", leftMs: 0, day: DAY1, endsAt: END1 } : grantWant(DAY2, END2)(req),
  });
  const w = await makeLedger({ figureMs: FIGURE, stub });
  for (let i = 0; i < 3; i++) await w.ledger.reserve(1000, NEVER).ready;
  assert.equal(
    entered(w.events, "budget-spent").length,
    1,
    "one per day, however many frames are refused",
  );
  assert.equal(left(w.events).length, 0);
  w.clock.advance(END1 - w.clock.wall);
  assert.deepEqual(await w.ledger.reserve(1000, NEVER).ready, { ok: true });
  assert.equal(left(w.events, "day-rolled").length, 1);
  assert.equal(left(w.events).length, 1);
});

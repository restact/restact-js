// Review fixes for the budget ledger (ADR 0026 section 10, #317). Each test names the way a frame was wrongly refused,
// wrongly given back, or sent to a broken stub, and asserts the behaviour the design allows. Fake stub, clocks and
// timers; no Cloudflare, no workerd.
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  type Any,
  DAY1,
  DAY2,
  END1,
  END2,
  fakeStub,
  flush,
  grantWant,
  makeLedger,
  NEVER,
} from "./workerd-budget-helpers.ts";

// A hold that never settles must fail the test, not hang the run.
const test = (name: string, fn: () => Promise<void>) => nodeTest(name, { timeout: 10_000 }, fn);

const FIGURE = 3_600_000; // u is 10,000 ms

// Resolves with the hold's answer, or "pending" if it has not settled after the macrotasks a settle needs.
const peek = (h: Any): Promise<Any> => Promise.race([h.ready, flush().then(() => "pending")]);

const grantNeed = (req: Any) => ({
  status: "granted",
  grantedMs: req.wantMs,
  day: DAY1,
  endsAt: END1,
});

// A manual stub with one reserved frame granted: 11,000 ms leased, 1,000 held, 10,000 idle.
async function withHeldOne() {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub() });
  const s = w.ledger.reserve(1000, NEVER);
  await flush();
  w.stub.leases[0]?.resolve({ status: "granted", grantedMs: 11_000, day: DAY1, endsAt: END1 });
  assert.deepEqual(await s.ready, { ok: true });
  return { ...w, s };
}

// ---------------------------------------------------------------------------------------------------------------------
// A spent or failed lease refuses only what the object and the idle balance cannot pay for

test("spent: a queued waiter whose own shortfall is within leftMs is not refused, and asks again", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub() });
  const a = w.ledger.reserve(10_000, NEVER);
  await flush();
  const b = w.ledger.reserve(3000, NEVER);
  await flush();
  w.stub.leases[0]?.resolve({ status: "spent", leftMs: 5000, day: DAY1, endsAt: END1 });
  await flush();
  assert.equal((await a.ready).reason, "budget-spent", "the head asked for more than is left");
  const rb = await peek(b);
  assert.notEqual(
    rb?.reason,
    "budget-spent",
    "B needs 3,000 and 5,000 are left; the head's need is not B's",
  );
  assert.equal(w.stub.leases.length, 2, "B asks the object for what it needs");
  assert.equal(w.stub.leases[1]?.req.needMs, 3000);
  w.stub.leases[1]?.resolve(grantNeed(w.stub.leases[1].req));
  assert.deepEqual(await b.ready, { ok: true });
});

test("a failed lease does not refuse a waiter the idle balance covers", async () => {
  const w = await withHeldOne();
  const a = w.ledger.reserve(20_000, NEVER); // short by 10,000: lease 2
  await flush();
  const b = w.ledger.reserve(5000, NEVER); // idle 10,000 covers it, but it queued behind A
  await flush();
  w.stub.leases[1]?.reject(new Error("object unreachable"));
  assert.equal((await peek(a)).reason, "budget-unreachable");
  assert.equal(w.ledger.check(5000), undefined, "check already says the idle balance covers 5,000");
  assert.deepEqual(await peek(b), { ok: true }, "granted time stays usable in a backoff");
});

for (const leave of ["gone", "release"] as const) {
  test(`when the head leaves by ${leave}, a waiter the idle balance covers is served at once`, async () => {
    const w = await withHeldOne();
    let go: () => void = () => undefined;
    const gone = new Promise<void>((r) => (go = r));
    const a = w.ledger.reserve(20_000, gone);
    await flush();
    const b = w.ledger.reserve(5000, NEVER);
    let got: Any;
    void b.ready.then((r: unknown) => (got = r));
    if (leave === "gone") go();
    else a.release();
    await flush();
    assert.equal((await a.ready).reason, "gone");
    assert.deepEqual(got, { ok: true }, "B was covered by idle and waited on a lease for nothing");
    // The lease still in the air answers spent: B already holds its time and is not refused after the fact.
    w.stub.leases[1]?.resolve({ status: "spent", leftMs: 0, day: DAY1, endsAt: END1 });
    await flush();
    assert.deepEqual(got, { ok: true });
  });
}

test("spent: the head's shortfall is judged against the idle balance now, not at the time of the call", async () => {
  const w = await withHeldOne();
  const a = w.ledger.reserve(13_000, NEVER); // idle is 10,000: the lease asks for 3,000
  await flush();
  assert.equal(w.stub.leases[1]?.req.needMs, 3000);
  w.s.release(); // idle rises to 11,000: A is now short by 2,000
  w.stub.leases[1]?.resolve({ status: "spent", leftMs: 2500, day: DAY1, endsAt: END1 });
  await flush();
  const ra = await peek(a);
  assert.notEqual(ra?.reason, "budget-spent", "A is short by 2,000 and 2,500 are left");
  assert.equal(w.stub.leases.length, 3);
  assert.equal(w.stub.leases[2]?.req.needMs, 2000);
  w.stub.leases[2]?.resolve(grantNeed(w.stub.leases[2].req));
  assert.deepEqual(await a.ready, { ok: true });
});

// ---------------------------------------------------------------------------------------------------------------------
// A stub that failed is not used again (Cloudflare: a stub that threw is broken)

type Mode = "reject" | "throw" | "hang";
const fresh = (req: Any) => Promise.resolve(grantNeed(req));

for (const mode of ["reject", "throw", "hang"] as const satisfies readonly Mode[]) {
  test(`a lease that ${mode === "hang" ? "times out" : mode === "throw" ? "throws" : "rejects"} drops the stub: the next lease builds a new one`, async () => {
    const stub = fakeStub();
    const calls = { n: 0 };
    stub.factory = () => {
      stub.factoryCalls++;
      const first = calls.n++ === 0;
      return {
        lease(req: Any) {
          if (!first) return fresh(req);
          if (mode === "throw") throw new Error("broken stub");
          if (mode === "reject") return Promise.reject(new Error("broken stub"));
          return new Promise(() => undefined);
        },
        give: () => Promise.resolve({}),
      } as Any;
    };
    const w = await makeLedger({ figureMs: FIGURE, stub });
    const h = w.ledger.reserve(1000, NEVER);
    await flush();
    if (mode === "hang") w.clock.advance(5000);
    assert.equal((await h.ready).reason, "budget-unreachable");
    w.clock.advance(1000); // the backoff is over
    assert.deepEqual(await peek(w.ledger.reserve(1000, NEVER)), { ok: true });
    assert.equal(stub.factoryCalls, 2, "the broken stub must not take the next lease");
  });
}

for (const mode of ["reject", "throw"] as const) {
  test(`a give that ${mode === "throw" ? "throws" : "rejects"} drops the stub: the next lease builds a new one`, async () => {
    const stub = fakeStub();
    const calls = { n: 0 };
    stub.factory = () => {
      stub.factoryCalls++;
      const first = calls.n++ === 0;
      return {
        lease: (req: Any) => fresh(req),
        give() {
          if (!first) return Promise.resolve({});
          if (mode === "throw") throw new Error("broken stub");
          return Promise.reject(new Error("broken stub"));
        },
      } as Any;
    };
    const w = await makeLedger({ figureMs: FIGURE, stub });
    const big = w.ledger.reserve(200_000, NEVER);
    await big.ready;
    big.release();
    await flush();
    const small = w.ledger.reserve(1000, NEVER);
    await small.ready;
    small.release(); // the period ends: the give goes out and fails
    await flush();
    assert.equal(stub.factoryCalls, 1);
    // The lowered balance cannot cover 50,000: a lease.
    assert.deepEqual(await peek(w.ledger.reserve(50_000, NEVER)), { ok: true });
    assert.equal(stub.factoryCalls, 2, "the stub whose give failed must not take the next lease");
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The day and its end come from the object's answer, not from this isolate's clock

test("the give carries the day the object granted, not the day this clock reads", async () => {
  const w = await makeLedger({
    figureMs: FIGURE,
    stub: fakeStub({ grant: grantWant(DAY2, END2) }),
  });
  assert.ok(w.clock.wall < END1, "the clock reads 2026-12-13");
  const big = w.ledger.reserve(200_000, NEVER);
  await big.ready;
  big.release();
  await flush();
  const small = w.ledger.reserve(1000, NEVER);
  await small.ready;
  small.release();
  await flush();
  assert.equal(w.stub.gives.length, 1);
  assert.equal(w.stub.gives[0]?.req.day, DAY2);
});

test("a balance the object granted for a later day survives this clock's midnight", async () => {
  const w = await makeLedger({
    figureMs: FIGURE,
    stub: fakeStub({ grant: grantWant(DAY2, END2) }),
  });
  const big = w.ledger.reserve(200_000, NEVER);
  await big.ready;
  big.release();
  await flush();
  w.clock.advance(END1 - w.clock.wall + 1); // this isolate's clock passes 2026-12-14; the grant runs to END2
  assert.deepEqual(await w.ledger.reserve(50_000, NEVER).ready, { ok: true });
  assert.equal(w.stub.leases.length, 1, "the grant's own endsAt governs: no new lease");
});

// ---------------------------------------------------------------------------------------------------------------------
// One give-back per lease answer

test("a busy period that ends inside a spent answer gives back nothing the keep covers", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub() });
  const a = w.ledger.reserve(40_000, NEVER);
  await flush();
  w.stub.leases[0]?.resolve({ status: "granted", grantedMs: 50_000, day: DAY1, endsAt: END1 });
  await a.ready;
  a.release(); // idle 50,000, keep 50,000: no give
  await flush();
  assert.deepEqual(w.stub.gives, []);
  const b = w.ledger.reserve(100_000, NEVER); // short by 50,000
  await flush();
  w.stub.leases[1]?.resolve({ status: "spent", leftMs: 0, day: DAY1, endsAt: END1 });
  assert.equal((await b.ready).reason, "budget-spent");
  await flush();
  // B reserved 100,000, so the keep is 110,000 and the 50,000 idle is all inside it.
  assert.deepEqual(w.stub.gives, [], "the period's largest reservation counts once, not twice");
});

// ---------------------------------------------------------------------------------------------------------------------
// Events: one budget-spent per day

test("a same-day grant after spent is not a day roll, and a second spent that day is not a second event", async () => {
  const answers = [
    () => ({ status: "spent", leftMs: 500, day: DAY1, endsAt: END1 }),
    (r: Any) => ({ status: "granted", grantedMs: r.needMs, day: DAY1, endsAt: END1 }),
    () => ({ status: "spent", leftMs: 0, day: DAY1, endsAt: END1 }),
  ];
  const stub = fakeStub({ grant: (r: Any, n: number) => (answers[Math.min(n, 2)] as Any)(r) });
  const w = await makeLedger({ figureMs: FIGURE, stub });
  assert.equal((await w.ledger.reserve(1000, NEVER).ready).reason, "budget-spent");
  const h = w.ledger.reserve(300, NEVER); // within leftMs: asks again and is granted
  assert.deepEqual(await h.ready, { ok: true });
  h.release();
  await flush();
  assert.equal((await w.ledger.reserve(20_000, NEVER).ready).reason, "budget-spent");
  const spent = w.events.filter(
    (e: Any) => e.kind === "backoff-entered" && e.classification === "budget-spent",
  );
  assert.equal(spent.length, 1, "one per day");
  assert.deepEqual(
    w.events.filter((e: Any) => e.kind === "backoff-left"),
    [],
    "the day did not roll",
  );
});

// ---------------------------------------------------------------------------------------------------------------------
// A need that is not a number

for (const [name, need] of [
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["-Infinity", Number.NEGATIVE_INFINITY],
] as const) {
  test(`a need of ${name} is refused locally and never sent to the object`, async () => {
    const w = await makeLedger({ figureMs: FIGURE });
    const r = await w.ledger.reserve(need, NEVER).ready;
    assert.equal(r.ok, false);
    assert.equal(typeof r.reason, "string");
    assert.equal(w.stub.leases.length, 0, "the object is not asked");
    assert.equal(w.stub.factoryCalls, 0);
    // The refusal is not a backoff and leaves no queue entry: the next frame runs.
    assert.deepEqual(await w.ledger.reserve(1000, NEVER).ready, { ok: true });
    assert.equal(Number.isFinite(w.stub.leases[0]?.req.needMs), true);
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// A gone promise that rejects

test("a gone that rejects leaves no unhandled rejection", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub() });
  let fail: (e: unknown) => void = () => undefined;
  const gone = new Promise<void>((_, rej) => (fail = rej));
  void w.ledger.reserve(13_000, gone);
  await flush();
  let unhandled = 0;
  const on = () => unhandled++;
  process.on("unhandledRejection", on);
  try {
    fail(new Error("the request's signal failed"));
    await flush();
  } finally {
    process.off("unhandledRejection", on);
  }
  assert.equal(unhandled, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// Give-back waits for a lease in flight even when no waiter is left

test("nothing is given back while a lease is in flight and the queue is empty", async () => {
  const w = await makeLedger({ figureMs: FIGURE, stub: fakeStub() });
  const big = w.ledger.reserve(200_000, NEVER);
  await flush();
  w.stub.leases[0]?.resolve({ status: "granted", grantedMs: 210_000, day: DAY1, endsAt: END1 });
  await big.ready;
  big.release(); // idle 210,000 is the keep: no give, no hold outstanding
  await flush();
  let go: () => void = () => undefined;
  const gone = new Promise<void>((r) => (go = r));
  void w.ledger.reserve(900_000, gone); // short: lease 2 goes out and stays pending
  await flush();
  assert.equal(w.stub.leases.length, 2, "the second lease is in flight");
  go(); // the only waiter leaves; no hold is outstanding and the queue is empty, but the lease is in the air
  await flush();
  const small = w.ledger.reserve(1000, NEVER); // the idle balance covers it
  assert.deepEqual(await small.ready, { ok: true });
  small.release();
  await flush();
  assert.deepEqual(w.stub.gives, [], "a give-back now would race the lease in flight");
});

// ---------------------------------------------------------------------------------------------------------------------
// A closed day's idle is not spent after endsAt

test("a waiter queued before midnight is not served from the old day's idle when the head leaves after endsAt", async () => {
  const w = await withHeldOne();
  let go: () => void = () => undefined;
  const gone = new Promise<void>((r) => (go = r));
  const a = w.ledger.reserve(20_000, gone);
  await flush();
  const b = w.ledger.reserve(5000, NEVER);
  await flush();
  w.clock.wall = END1 + 1000;
  go();
  await flush();
  assert.equal((await a.ready).reason, "gone");
  assert.equal(await peek(b), "pending", "the old day's 10,000 are gone; B waits on a lease");
});

test("a lease that fails after endsAt does not serve a waiter from the old day's idle", async () => {
  const w = await withHeldOne();
  const a = w.ledger.reserve(20_000, NEVER);
  await flush();
  const b = w.ledger.reserve(5000, NEVER);
  await flush();
  w.clock.wall = END1 + 1000;
  w.stub.leases[1]?.reject(new Error("down"));
  await flush();
  assert.equal((await a.ready).reason, "budget-unreachable");
  assert.equal(
    (await b.ready).reason,
    "budget-unreachable",
    "B is refused, not paid from the closed day",
  );
});

test("a spent answer after endsAt does not serve a waiter from the old day's idle", async () => {
  const w = await withHeldOne();
  const a = w.ledger.reserve(20_000, NEVER);
  await flush();
  const b = w.ledger.reserve(5000, NEVER);
  await flush();
  w.clock.wall = END1 + 1000;
  w.stub.leases[1]?.resolve({ status: "spent", leftMs: 0, day: DAY2, endsAt: END2 });
  await flush();
  assert.equal((await a.ready).reason, "budget-spent");
  assert.equal((await b.ready).reason, "budget-spent");
});

test("a waiting hold released after endsAt does not let the next waiter take the old day's idle", async () => {
  const w = await withHeldOne();
  const a = w.ledger.reserve(20_000, NEVER);
  await flush();
  const b = w.ledger.reserve(5000, NEVER);
  await flush();
  w.clock.wall = END1 + 1000;
  a.release();
  await flush();
  assert.equal(await peek(b), "pending");
});

// ---------------------------------------------------------------------------------------------------------------------
// A need that cannot be priced is refused before anything is sent

for (const need of [2 ** 60, Number.MAX_VALUE, 2 ** 53 - 0.5]) {
  test(`a need of ${need} is refused as bad-need: nothing sent, no backoff`, async () => {
    const w = await makeLedger({ figureMs: FIGURE });
    const r = await w.ledger.reserve(need, NEVER).ready;
    assert.deepEqual(r, { ok: false, reason: "bad-need" });
    assert.equal(w.stub.leases.length, 0);
    assert.equal(w.stub.factoryCalls, 0);
    assert.deepEqual(w.events, []);
    assert.equal(w.ledger.check(1000), undefined, "no backoff was entered");
    assert.deepEqual(await w.ledger.reserve(1000, NEVER).ready, { ok: true });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// A give goes out through a fresh stub after a failed lease dropped the old one

test("a give after a dropped stub builds a fresh stub", async () => {
  const stub = fakeStub();
  const made: { gives: Any[] }[] = [];
  stub.factory = () => {
    stub.factoryCalls++;
    const rec = { gives: [] as Any[] };
    made.push(rec);
    const first = made.length === 1;
    return {
      lease: (req: Any) =>
        first ? Promise.reject(new Error("broken")) : Promise.resolve(grantNeed(req)),
      give(req: Any) {
        rec.gives.push(req);
        return Promise.resolve({});
      },
    } as Any;
  };
  const w = await makeLedger({ figureMs: FIGURE, stub });
  assert.equal((await w.ledger.reserve(1000, NEVER).ready).reason, "budget-unreachable");
  w.clock.advance(1000);
  const big = w.ledger.reserve(200_000, NEVER);
  await big.ready;
  big.release();
  await flush();
  const small = w.ledger.reserve(1000, NEVER);
  await small.ready;
  small.release();
  await flush();
  assert.equal(made.length, 2, "one stub for the failed lease, one for the rest");
  assert.equal(made[0]?.gives.length, 0, "the dropped stub is not used for the give");
  assert.ok((made[1]?.gives.length ?? 0) >= 1, "the give went through the fresh stub");
});

test("a lost lease and timer cannot strand the next request, and a late grant is not spendable", async () => {
  const w = await makeLedger({ stub: fakeStub() });
  const first = w.ledger.reserve(1000, NEVER);
  first.release();
  // The request's clock advanced, but the platform discarded the timeout with the request.
  w.clock.t += 5001;
  w.clock.wall += 5001;
  const refused = w.ledger.reserve(1000, NEVER);
  assert.equal((await refused.ready).reason, "budget-unreachable");
  w.stub.leases[0]?.resolve(grantNeed(w.stub.leases[0]?.req));
  await flush();
  w.clock.advance(1000);
  const fresh = w.ledger.reserve(1000, NEVER);
  assert.equal(w.stub.leases.length, 2);
  w.stub.leases[1]?.resolve(grantNeed(w.stub.leases[1]?.req));
  assert.deepEqual(await fresh.ready, { ok: true });
  fresh.release();
});

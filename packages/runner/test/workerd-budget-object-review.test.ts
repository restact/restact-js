// Review fixes for the BUDGET object (ADR 0026 section 10, #317): the day comes from the object's own clock, a stored
// record is trusted only when it reads, and the constructor guard names what is missing. Fake ctx and storage; Date is
// mocked for the UTC day. No Cloudflare, no workerd.
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  type Any,
  BUDGET_OBJECT,
  FakeDurableObject,
  fakeStorage,
  lease,
  loadModule,
  makeObject,
} from "./workerd-budget-helpers.ts";

const test = (name: string, fn: (t: Any) => Promise<void>) =>
  nodeTest(name, { timeout: 10_000 }, fn);

const at = (iso: string) => Date.parse(iso);
const DAY = "2026-12-13";
const MIDNIGHT = Date.UTC(2026, 11, 14);

function mockDate(t: Any, iso: string) {
  t.mock.timers.enable({ apis: ["Date"], now: at(iso) });
}

// ---------------------------------------------------------------------------------------------------------------------
// The caller does not name the day

test("a lease takes its day and endsAt from the object's clock, whatever day the caller sends", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj } = await makeObject();
  for (const day of ["2026-12-14", "2020-01-01", "not a day", 5, null]) {
    const r = await obj.lease(lease({ needMs: 1, wantMs: 10, figureMs: 1000, day, endsAt: 1 }));
    assert.equal(r.status, "granted");
    assert.equal(r.day, DAY, `a caller's day ${String(day)} must be ignored`);
    assert.equal(r.endsAt, MIDNIGHT);
  }
});

test("a lease that names another day does not move the count to that day", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj } = await makeObject();
  await obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000, day: "2026-12-20" }));
  // The count belongs to 2026-12-13: a give for that day lowers it.
  await obj.give({ v: 1, day: DAY, ms: 600 });
  const r = await obj.lease(lease({ needMs: 1, wantMs: 1000, figureMs: 1000 }));
  assert.equal(r.grantedMs, 1000);
});

// ---------------------------------------------------------------------------------------------------------------------
// The stored record rolls forward only, and an unreadable one refuses

test("a stored day later than the object's clock keeps its count: the clock does not reset the day", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const storage = fakeStorage(new Map([["budget", { v: 1, day: "2026-12-14", grantedMs: 900 }]]));
  const { obj } = await makeObject(storage);
  const r = await obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 }));
  const grantedMs = r.status === "granted" ? r.grantedMs : 0;
  assert.ok(grantedMs <= 100, `granted ${grantedMs} of the 100 left on the stored day`);
});

test("a stored day earlier than the object's clock starts the new day from 0", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const storage = fakeStorage(new Map([["budget", { v: 1, day: "2026-12-12", grantedMs: 900 }]]));
  const { obj } = await makeObject(storage);
  const r = await obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 }));
  assert.equal(r.grantedMs, 600);
});

const UNREADABLE: [string, unknown][] = [
  ["a negative count", { v: 1, day: DAY, grantedMs: -5 }],
  ["a count that is a string", { v: 1, day: DAY, grantedMs: "900" }],
  ["a count that is not an integer", { v: 1, day: DAY, grantedMs: 1.5 }],
  ["a count that is NaN", { v: 1, day: DAY, grantedMs: Number.NaN }],
  ["a record without a count", { v: 1, day: DAY }],
  ["a record without a day", { v: 1, grantedMs: 900 }],
  ["a day that is a number", { v: 1, day: 20261213, grantedMs: 900 }],
  ["a day that is not a day", { v: 1, day: "not a day", grantedMs: 900 }],
  ["a day that is not on the calendar", { v: 1, day: "2026-02-30", grantedMs: 900 }],
  ["a record without a version", { day: DAY, grantedMs: 900 }],
  ["a string", "budget"],
  ["a number", 900],
];

for (const [name, record] of UNREADABLE) {
  test(`${name} in storage refuses leases and writes nothing`, async (t) => {
    mockDate(t, "2026-12-13T10:00:00Z");
    const storage = fakeStorage(new Map([["budget", record]]));
    const { obj } = await makeObject(storage);
    const r = await obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 }));
    assert.ok(
      r.status === "spent" || r.status === "unavailable",
      `an unreadable record must refuse, got ${JSON.stringify(r)}`,
    );
    assert.equal(storage.puts.length, 0, "the unreadable record is not overwritten");
  });
}

for (const [name, record] of UNREADABLE) {
  test(`a give on ${name} writes nothing`, async (t) => {
    mockDate(t, "2026-12-13T10:00:00Z");
    const storage = fakeStorage(new Map([["budget", record]]));
    const { obj } = await makeObject(storage);
    const day = (record as { day?: unknown } | null)?.day;
    await obj.give({ v: 1, day: typeof day === "string" ? day : DAY, ms: 5 });
    assert.equal(storage.puts.length, 0);
    assert.deepEqual(storage.map.get("budget"), record, "the record is left as found");
  });
}

test("a stored day later than the object's clock answers with that day and its own end", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const storage = fakeStorage(new Map([["budget", { v: 1, day: "2026-12-14", grantedMs: 900 }]]));
  const { obj } = await makeObject(storage);
  const r = await obj.lease(lease({ needMs: 1, wantMs: 50, figureMs: 1000 }));
  assert.equal(r.status, "granted");
  assert.equal(r.day, "2026-12-14");
  assert.equal(r.endsAt, Date.UTC(2026, 11, 15));
  const s = await obj.lease(lease({ needMs: 500, wantMs: 500, figureMs: 1000 }));
  assert.equal(s.status, "spent");
  assert.equal(s.day, "2026-12-14");
  assert.equal(s.endsAt, Date.UTC(2026, 11, 15));
});

test("no stored record at all is a fresh object: it grants", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj } = await makeObject(fakeStorage());
  assert.equal((await obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 }))).grantedMs, 600);
});

// ---------------------------------------------------------------------------------------------------------------------
// defineBudget names what it needs

for (const [name, arg] of [
  ["no argument", undefined],
  ["an empty object", {}],
  ["a DurableObject that is a string", { DurableObject: "DurableObject" }],
  ["a DurableObject that is an object", { DurableObject: {} }],
  ["a null DurableObject", { DurableObject: null }],
] as const) {
  test(`defineBudget with ${name} throws a TypeError that names DurableObject`, async () => {
    const define = await loadModule(BUDGET_OBJECT, "defineBudget");
    assert.throws(
      () => define(arg),
      (e: Error) => e instanceof TypeError && /DurableObject/.test(e.message),
    );
  });
}

test("defineBudget with a class returns a class", async () => {
  const define = await loadModule(BUDGET_OBJECT, "defineBudget");
  assert.equal(typeof define({ DurableObject: FakeDurableObject }), "function");
});

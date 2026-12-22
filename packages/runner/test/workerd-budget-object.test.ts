// The BUDGET Durable Object (ADR 0026 section 10, #317): a durable per-day count of the child time it has granted. A fake
// ctx and a Map-backed storage stand in for the platform; Date is mocked for the UTC day. No Cloudflare, no workerd.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PKG } from "./helpers.ts";
import { pollutedAsync } from "./pollute.ts";
import {
  type Any,
  BUDGET_LEDGER,
  BUDGET_OBJECT,
  FakeDurableObject,
  fakeCtx,
  fakeStorage,
  flush,
  lease,
  loadModule,
  makeObject,
} from "./workerd-budget-helpers.ts";

const at = (iso: string) => Date.parse(iso);
const DAY = "2026-12-13";
const MIDNIGHT = Date.UTC(2026, 11, 14);

// Date alone is mocked: the fake storage and the flush use real macrotasks.
function mockDate(t: { mock: { timers: { enable(o: Any): void } } }, iso: string) {
  t.mock.timers.enable({ apis: ["Date"], now: at(iso) });
}

test("a lease within the figure grants wantMs and stores the new total before the reply resolves", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj, storage } = await makeObject();
  let release: () => void = () => undefined;
  storage.gate = () => new Promise<void>((r) => (release = r));
  let settled = false;
  const p = obj.lease(lease({ needMs: 100, wantMs: 300, figureMs: 1000 })).then((r: Any) => {
    settled = true;
    return r;
  });
  await flush();
  assert.equal(storage.puts.length, 1, "the grant must be written");
  assert.equal(storage.puts[0]?.value.grantedMs, 300);
  assert.equal(
    settled,
    false,
    "the reply must wait for the write: an output gate holds it, but the object also orders it",
  );
  release();
  const r = await p;
  assert.equal(r.status, "granted");
  assert.equal(r.grantedMs, 300);
  assert.deepEqual(storage.log, ["put-start", "put-done"]);
});

test("past the figure a lease grants what is left when that covers needMs, else it answers spent and writes nothing", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj, storage } = await makeObject();
  assert.equal(
    (await obj.lease(lease({ needMs: 100, wantMs: 700, figureMs: 1000 }))).grantedMs,
    700,
  );
  const part = await obj.lease(lease({ needMs: 100, wantMs: 500, figureMs: 1000 }));
  assert.equal(part.status, "granted");
  assert.equal(part.grantedMs, 300, "left is 300: grant it rather than refuse");
  const puts = storage.puts.length;
  const spent = await obj.lease(lease({ needMs: 100, wantMs: 500, figureMs: 1000 }));
  assert.deepEqual(
    { status: spent.status, leftMs: spent.leftMs, day: spent.day, endsAt: spent.endsAt },
    { status: "spent", leftMs: 0, day: DAY, endsAt: MIDNIGHT },
  );
  assert.equal(storage.puts.length, puts, "a refusal writes nothing");
});

test("spent reports the time left when left is below needMs, and writes nothing", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj, storage } = await makeObject();
  await obj.lease(lease({ needMs: 100, wantMs: 700, figureMs: 1000 }));
  const puts = storage.puts.length;
  const r = await obj.lease(lease({ needMs: 301, wantMs: 400, figureMs: 1000 }));
  assert.equal(r.status, "spent");
  assert.equal(r.leftMs, 300);
  assert.equal(storage.puts.length, puts);
});

test("day is the UTC date and endsAt the next UTC midnight, at 23:59:59.999 and at 00:00:00.000", async (t) => {
  mockDate(t, "2026-12-13T23:59:59.999Z");
  const { obj } = await makeObject();
  const last = await obj.lease(lease({ needMs: 1, wantMs: 1000, figureMs: 1000 }));
  assert.equal(last.day, "2026-12-13");
  assert.equal(last.endsAt, Date.UTC(2026, 11, 14));
  assert.equal(last.grantedMs, 1000);
  // Whatever the day's clock says, the figure is spent for 2026-12-13.
  assert.equal((await obj.lease(lease({ needMs: 1, wantMs: 1, figureMs: 1000 }))).status, "spent");
  t.mock.timers.setTime(at("2026-12-14T00:00:00.000Z"));
  const first = await obj.lease(lease({ needMs: 1, wantMs: 1000, figureMs: 1000 }));
  assert.equal(first.day, "2026-12-14");
  assert.equal(first.endsAt, Date.UTC(2026, 11, 15));
  assert.equal(first.status, "granted");
  assert.equal(first.grantedMs, 1000, "the first lease of a new day starts from 0");
});

test("100 concurrent leases never grant more than the figure in total", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj, storage } = await makeObject();
  // Writes finish in a scrambled order, so a count read after an await would let leases pass the figure.
  let n = 0;
  storage.gate = async () => {
    const turns = (n++ * 7) % 5;
    for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
  };
  const figureMs = 10_000;
  const replies: Any[] = await Promise.all(
    Array.from({ length: 100 }, () => obj.lease(lease({ needMs: 100, wantMs: 300, figureMs }))),
  );
  const granted = replies.filter((r) => r.status === "granted");
  const total = granted.reduce((s, r) => s + r.grantedMs, 0);
  assert.ok(total <= figureMs, `granted ${total} of ${figureMs}`);
  assert.ok(
    figureMs - total < 100,
    "what is left is below needMs: nothing was refused while it could be granted",
  );
  for (const r of replies.filter((x) => x.status !== "granted")) assert.equal(r.status, "spent");
});

test("a new instance on the same storage keeps the total", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const first = await makeObject();
  assert.equal(
    (await first.obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 }))).grantedMs,
    600,
  );
  const second = await makeObject(first.storage);
  const r = await second.obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 }));
  assert.equal(r.grantedMs, 400, "the reset instance reloads 600 and grants the 400 left");
});

test("a put that rejects makes the lease reject, and the next lease still counts the failed grant", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj, storage } = await makeObject();
  storage.failNext = true;
  await assert.rejects(obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 })));
  const r = await obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 }));
  // The grant was counted in memory before the write and never answered: the over-count errs closed.
  assert.equal(r.grantedMs, 400);
});

test("a failed write is not in the storage a reset instance loads", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj, storage } = await makeObject();
  storage.failNext = true;
  await assert.rejects(obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 })));
  const again = await makeObject(storage);
  assert.equal(
    (await again.obj.lease(lease({ needMs: 1, wantMs: 1000, figureMs: 1000 }))).grantedMs,
    1000,
  );
});

test("give lowers the total for the same day and never below 0", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const a = await makeObject();
  await a.obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 }));
  await a.obj.give({ v: 1, day: DAY, ms: 200 });
  assert.equal(
    (await a.obj.lease(lease({ needMs: 1, wantMs: 1000, figureMs: 1000 }))).grantedMs,
    600,
    "total 400, so 600 is left",
  );
  const b = await makeObject();
  await b.obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 }));
  await b.obj.give({ v: 1, day: DAY, ms: 10_000 });
  assert.equal(
    (await b.obj.lease(lease({ needMs: 1, wantMs: 1000, figureMs: 1000 }))).grantedMs,
    1000,
    "the total stops at 0",
  );
  assert.ok(b.storage.puts.at(-1)?.value.grantedMs >= 0);
});

test("give ignores another day, another wire version, and amounts of 0, -1, 1.5 and a string", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const ignored: Record<string, unknown>[] = [
    { v: 1, day: "2026-12-12", ms: 200 },
    { v: 1, day: "2026-12-14", ms: 200 },
    { v: 2, day: DAY, ms: 200 },
    { v: 1, day: DAY, ms: 0 },
    { v: 1, day: DAY, ms: -1 },
    { v: 1, day: DAY, ms: 1.5 },
    { v: 1, day: DAY, ms: "5" },
    { v: 1, day: DAY },
  ];
  for (const g of ignored) {
    const { obj } = await makeObject();
    await obj.lease(lease({ needMs: 1, wantMs: 600, figureMs: 1000 }));
    await obj.give(g);
    const r = await obj.lease(lease({ needMs: 1, wantMs: 1000, figureMs: 1000 }));
    assert.equal(r.grantedMs, 400, `give ${JSON.stringify(g)} must change nothing`);
  }
});

test("a v other than 1 answers wire-mismatch and writes nothing", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj, storage } = await makeObject();
  for (const v of [2, 0, "1", undefined, null]) {
    const r = await obj.lease(lease({ v }));
    assert.deepEqual(r, { status: "unavailable", reason: "wire-mismatch" }, `v=${String(v)}`);
  }
  assert.equal(storage.puts.length, 0);
});

test("a malformed field answers bad-request and writes nothing", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj, storage } = await makeObject();
  const bad: Record<string, unknown>[] = [
    { needMs: 1.5 },
    { needMs: -1 },
    { needMs: 0 },
    { needMs: "100" },
    { needMs: Number.NaN },
    { needMs: Number.POSITIVE_INFINITY },
    { needMs: 2 ** 53 },
    { needMs: undefined },
    { wantMs: 1.5 },
    { wantMs: "300" },
    { wantMs: Number.NaN },
    { needMs: 400, wantMs: 300 },
    { figureMs: 0 },
    { figureMs: -1 },
    { figureMs: 0.5 },
    { figureMs: "10000" },
    { figureMs: undefined },
  ];
  for (const b of bad) {
    const r = await obj.lease(lease(b));
    assert.deepEqual(
      r,
      { status: "unavailable", reason: "bad-request" },
      JSON.stringify(b, (_k, v) => (v === undefined ? "undefined" : v)),
    );
  }
  assert.equal(storage.puts.length, 0);
  // None of that counted: the whole figure is still there.
  assert.equal(
    (await obj.lease(lease({ needMs: 1, wantMs: 1000, figureMs: 1000 }))).grantedMs,
    1000,
  );
});

test("only own data properties are read: an inherited or accessor field is as good as absent", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj, storage } = await makeObject();
  let reads = 0;
  const trap = {
    get needMs() {
      reads++;
      return 100;
    },
    get wantMs() {
      reads++;
      return 300;
    },
  };
  const inherited = Object.assign(Object.create(trap), { v: 1, figureMs: 10_000 });
  assert.deepEqual(await obj.lease(inherited), { status: "unavailable", reason: "bad-request" });
  const own = { v: 1, wantMs: 300, figureMs: 10_000 };
  Object.defineProperty(own, "needMs", {
    enumerable: true,
    get() {
      reads++;
      return 100;
    },
  });
  assert.deepEqual(await obj.lease(own), { status: "unavailable", reason: "bad-request" });
  const protoV = Object.assign(Object.create({ v: 1 }), {
    needMs: 100,
    wantMs: 300,
    figureMs: 10_000,
  });
  assert.deepEqual(await obj.lease(protoV), { status: "unavailable", reason: "wire-mismatch" });
  assert.equal(reads, 0, "a getter must never run");
  assert.equal(storage.puts.length, 0);
});

test("an accessor stays absent while Object.prototype has a value", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const { obj, storage } = await makeObject();
  const req = {
    v: 1,
    wantMs: 300,
    figureMs: 10_000,
    get needMs() {
      return 100;
    },
  };
  const r = await pollutedAsync("value", 100, () => obj.lease(req));
  assert.deepEqual(r, { status: "unavailable", reason: "bad-request" });
  assert.equal(storage.puts.length, 0);
});

test("the object reads no env and sets no alarm", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const define = await loadModule(BUDGET_OBJECT, "defineBudget");
  const Cls = define({ DurableObject: FakeDurableObject });
  const touched: string[] = [];
  const env = new Proxy(
    {},
    {
      get: (_t, k) => {
        touched.push(String(k));
        return undefined;
      },
      has: (_t, k) => {
        touched.push(String(k));
        return false;
      },
    },
  );
  const fc = fakeCtx(fakeStorage());
  const alarms: string[] = [];
  Object.assign(fc.ctx.storage, { setAlarm: () => alarms.push("setAlarm") });
  const obj = new Cls(fc.ctx, env);
  await fc.ready();
  await obj.lease(lease());
  assert.deepEqual(touched, []);
  assert.deepEqual(alarms, []);
});

test("defineBudget loads state under blockConcurrencyWhile, not in a call", async (t) => {
  mockDate(t, "2026-12-13T10:00:00Z");
  const define = await loadModule(BUDGET_OBJECT, "defineBudget");
  const Cls = define({ DurableObject: FakeDurableObject });
  const fc = fakeCtx(fakeStorage());
  let guarded = 0;
  const orig = fc.ctx.blockConcurrencyWhile;
  fc.ctx.blockConcurrencyWhile = <T>(fn: () => Promise<T>) => {
    guarded++;
    return orig(fn);
  };
  new Cls(fc.ctx, {});
  assert.equal(
    guarded,
    1,
    "the constructor must load the stored total under blockConcurrencyWhile",
  );
});

// ---------------------------------------------------------------------------------------------------------------------
// The entry

test("defineBudget is exported from ./workerd, and neither new module imports node: or cloudflare:", async () => {
  // Read as text: loading index.ts pulls in the front and the generated runner, which this test has no need of.
  const entry = readFileSync(join(PKG, "src", "workerd", "index.ts"), "utf8");
  assert.match(
    entry,
    /export\s*\{[^}]*\bdefineBudget\b[^}]*\}\s*from\s*["']\.\/budget-object\.ts["']/,
    "src/workerd/index.ts must export defineBudget from ./budget-object.ts",
  );
  for (const file of [BUDGET_OBJECT, BUDGET_LEDGER]) {
    assert.ok(existsSync(file), `${file} is missing`);
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(
      text,
      /from\s+["'](?:node|cloudflare):/,
      `${file} imports a platform module`,
    );
    assert.doesNotMatch(text, /import\s*\(\s*["'](?:node|cloudflare):/);
  }
});

test("the object's name is a constant the front can import: restact-budget", async () => {
  assert.ok(existsSync(BUDGET_OBJECT), "budget-object.ts is missing");
  const ns = (await import(BUDGET_OBJECT)) as Record<string, unknown>;
  assert.ok(
    Object.values(ns).includes("restact-budget"),
    "budget-object.ts must export the object name restact-budget",
  );
});

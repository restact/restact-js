// Real front, ledgers and Budget objects over fake storage. Two drivers share only the namespace.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { BudgetStub } from "../src/workerd/budget.ts";
import { defineBudget, BUDGET_OBJECT_NAME as GLOBAL } from "../src/workerd/budget-object.ts";
import { FakeDurableObject, fakeCtx, flush } from "./workerd-budget-helpers.ts";
import {
  type Driver,
  deferred,
  errOf,
  GRANT,
  IN,
  isErr,
  mk,
  okRun,
  SRC,
  TENANT,
  TENANT_KEY,
  wasmCall,
} from "./workerd-front-helpers.ts";

const OTHER = "c".repeat(32);
const ANON = `${GLOBAL}:anon`;
const bucket = `${GLOBAL}:${TENANT}`;
const limits = { childSecondsPerTenantPerDay: 4, anonymousChildSecondsPerDay: 4 };
const tree = (tenant?: string) => ({ token: crypto.randomUUID(), tenant });
const call = (d: Driver, tenant?: string, deadlineMs = 1000) =>
  d.invoke(SRC, IN, { tree: tree(tenant), deadlineMs });

function clock(t: TestContext) {
  let wall = Date.UTC(2026, 11, 31, 12);
  let now = 10_000;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => now);
  return (ms: number) => {
    wall += ms;
    now += ms;
  };
}

function budgets() {
  const Budget = defineBudget({ DurableObject: FakeDurableObject });
  const objects = new Map<string, BudgetStub>();
  const leases: { name: string; needMs: number; figureMs: number }[] = [];
  const gives: { name: string; ms: number }[] = [];
  const namespace = {
    idFromName: (name: string) => name,
    get(name: string) {
      const existing = objects.get(name);
      if (existing) return existing;
      const fc = fakeCtx();
      const obj = new Budget(fc.ctx, {}) as BudgetStub;
      const stub: BudgetStub = {
        async lease(req) {
          leases.push({ name, needMs: req.needMs, figureMs: req.figureMs });
          await fc.ready();
          return obj.lease(req);
        },
        async give(req) {
          gives.push({ name, ms: req.ms });
          await fc.ready();
          return obj.give(req);
        },
      };
      objects.set(name, stub);
      return stub;
    },
  };
  return { namespace, leases, gives, budget: { namespace, childSecondsPerDay: 1000, ...limits } };
}

test("the caps are independent, opt-in positive whole seconds with the deployment range", async () => {
  const { namespace, leases } = budgets();
  const base = { namespace, childSecondsPerDay: 60 };
  for (const key of Object.keys(limits)) {
    for (const bad of [null, false, "4", 0, -1, 1.5, NaN, Infinity, 2 ** 31]) {
      await assert.rejects(mk({}, { budget: { ...base, [key]: bad } }), {
        name: "TypeError",
        message: new RegExp(key),
      });
    }
    await mk({}, { budget: { ...base, [key]: 2 ** 31 - 1 } });
  }
  assert.equal(leases.length, 0);
  const a = await mk({}, { budget: { ...base, childSecondsPerTenantPerDay: 1 } });
  assert.ok(isErr(await call(a.driver, TENANT), "quota"));
  assert.equal((await call(a.driver)).ok, true);
  const b = await mk({}, { budget: { ...base, anonymousChildSecondsPerDay: 1 } });
  assert.ok(isErr(await call(b.driver), "quota"));
  assert.equal((await call(b.driver, OTHER)).ok, true);
  assert.deepEqual(
    leases.map((x) => x.name),
    [bucket, GLOBAL, ANON, GLOBAL],
  );
});

test("the anonymous bucket is shared, and each identified caller has its own keyed object", async (t) => {
  clock(t);
  const { budget, leases } = budgets();
  const records: unknown[] = [];
  const { driver, fake, events } = await mk(
    {},
    { budget, tenantKey: TENANT_KEY, diagnostics: (d: unknown) => records.push(d) },
  );
  assert.equal((await call(driver, TENANT)).ok, true);
  assert.ok(isErr(await call(driver, TENANT), "quota"));
  assert.equal((await call(driver, OTHER)).ok, true);
  assert.equal((await call(driver)).ok, true);
  const refusal = await call(driver, "anon");
  assert.ok(isErr(refusal, "quota"));
  assert.deepEqual(errOf(refusal), {
    code: "quota",
    minted: true,
    retryAfterMs: 60_000,
    message: "the caller's daily child-time quota cannot cover this call and nothing ran",
  });
  const before = [fake.log.length, leases.length];
  assert.ok(isErr(await driver.validate(SRC), "quota"));
  assert.ok(isErr(await driver.wasmVerbs.compile(IN, { recompile: false }), "quota"));
  assert.ok(
    isErr(await driver.wasmVerbs.invoke(IN, IN, wasmCall({ tree: tree(TENANT) })), "quota"),
  );
  assert.deepEqual(
    [fake.log.length, leases.length],
    before,
    "cached refusals precede encoding and admission",
  );
  const names = new Set(leases.map((x) => x.name));
  assert.ok(names.has(ANON) && names.has(GLOBAL));
  assert.equal(names.size, 4);
  assert.match(leases[0]?.name ?? "", /^restact-budget:[0-9a-f]{32}$/);
  assert.ok(!JSON.stringify(leases).includes(TENANT));
  assert.ok(events.some((x) => x.kind === "start-failed" && x.classification === "quota-spent"));
  assert.ok(!JSON.stringify([records, events]).includes(TENANT));
  assert.equal((records.at(-1) as { cause: string }).cause, "quota-spent");
  assert.equal(fake.sessions.flatMap((s) => s.runs).length, 3);
});

test("validate and compile use the same tenant allowance as invokes, including the 13 s reservation", async (t) => {
  clock(t);
  const { budget, leases } = budgets();
  budget.childSecondsPerTenantPerDay = 13;
  const { driver } = await mk({}, { budget });
  assert.equal((await call(driver, TENANT)).ok, true);
  assert.ok(isErr(await driver.validate(SRC, { tree: tree(TENANT) }), "quota"));
  assert.ok(
    isErr(
      await driver.wasmVerbs.compile(new Uint8Array(8), { tree: tree(TENANT), recompile: true }),
      "quota",
    ),
  );
  assert.equal(leases.at(-1)?.needMs, 1);
  assert.equal(leases.at(-1)?.name, bucket);
  assert.equal((await driver.validate(SRC, { tree: tree(OTHER) })).ok, true);
  assert.equal(leases.find((x) => x.name.endsWith(OTHER))?.needMs, 13_000);
});

test("concurrent fronts cannot overspend the same quota or strand deployment time on a quota refusal", async (t) => {
  clock(t);
  const { budget, leases } = budgets();
  const a = await mk({}, { budget });
  const b = await mk({}, { budget });
  const out = await Promise.all([call(a.driver, TENANT), call(b.driver, TENANT)]);
  assert.equal(out.filter((o) => o.ok).length, 1);
  assert.equal(out.filter((o) => isErr(o, "quota")).length, 1);
  assert.equal(leases.filter((l) => l.name === GLOBAL).length, 1);
  assert.equal((await call(b.driver, OTHER)).ok, true);
});

test("an exhausted deployment stays a 503 for every tenant, and releases the unsent quota hold", async (t) => {
  clock(t);
  const { budget, leases } = budgets();
  budget.childSecondsPerDay = 4;
  budget.childSecondsPerTenantPerDay = 6;
  const { driver } = await mk({}, { budget });
  assert.equal((await call(driver, TENANT)).ok, true);
  assert.ok(isErr(await call(driver, OTHER), "unavailable"));
  assert.ok(isErr(await call(driver), "unavailable"));
  assert.equal((await call(driver, OTHER, 999)).ok, true);
  assert.equal(leases.filter((l) => l.name.endsWith(OTHER)).length, 1);
});

test("a broken quota object fails closed without branding a caller over quota or blocking others", async (t) => {
  clock(t);
  const { budget, namespace, leases } = budgets();
  namespace.get(bucket).lease = async () => {
    throw new Error("private");
  };
  const { driver } = await mk({}, { budget });
  const out = await call(driver, TENANT);
  assert.ok(isErr(out, "unavailable"));
  assert.doesNotMatch(errOf(out).message, /private/);
  assert.equal(leases.length, 0);
  assert.equal((await call(driver, OTHER)).ok, true);
});

test("a nested frame needs its own reservation and cannot borrow from its suspended parent", async (t) => {
  clock(t);
  const { budget } = budgets();
  const began = deferred<void>();
  const end = deferred();
  const { driver, fake } = await mk(
    {
      run: () => {
        began.resolve();
        return end.promise;
      },
    },
    { budget },
  );
  const root = tree(TENANT);
  const first = driver.invoke(SRC, IN, { tree: root, deadlineMs: 1000 });
  await began.promise;
  const nested = await driver.invoke(SRC, IN, {
    tree: { ...root, nested: true },
    deadlineMs: 1000,
  });
  assert.ok(isErr(nested, "quota"));
  assert.equal(fake.sessions[0]?.runs.length, 1);
  end.resolve(okRun());
  assert.equal((await first).ok, true);
});

test("the two balances release unsent frames, shrink at dispatch and charge wall time or a full rejection", async (t) => {
  const advance = clock(t);
  const { budget, leases } = budgets();
  budget.childSecondsPerTenantPerDay = 1000;
  let sent = 0;
  const { driver } = await mk(
    {
      tryAdmit: (_s, _a, n) => {
        if (!n) return { status: "unavailable" };
        advance(500);
        return GRANT;
      },
      run: () => {
        advance(40);
        if (++sent === 2) throw new Error("lost");
        return okRun();
      },
    },
    { budget },
  );
  assert.ok(isErr(await call(driver, TENANT), "unavailable"));
  assert.equal((await call(driver, TENANT)).ok, true);
  assert.equal((await call(driver, TENANT)).ok, false);
  // 14,000 leased, 40 charged for the answer and 3,500 for the rejection. A need of 10,461 is short by one.
  assert.equal((await call(driver, TENANT, 7461)).ok, true);
  assert.deepEqual(
    leases.map((l) => [l.name, l.needMs]),
    [
      [bucket, 4000],
      [GLOBAL, 4000],
      [bucket, 1],
      [GLOBAL, 1],
    ],
  );
});

test("a refunded burst lets a second front recheck the quota on demand after 60 s (#1040)", async (t) => {
  const advance = clock(t);
  const { budget, leases, gives } = budgets();
  budget.childSecondsPerTenantPerDay = 100;
  const started = deferred<void>();
  const end = deferred();
  let running = 0;
  const a = await mk(
    {
      run: () => {
        if (++running === 3) started.resolve();
        return end.promise;
      },
    },
    { budget },
  );
  const b = await mk({}, { budget });
  const burst = Promise.all(Array.from({ length: 3 }, () => call(a.driver, TENANT, 30_000)));
  await started.promise;
  const next = () => call(b.driver, TENANT, 2000);
  assert.ok(isErr(await next(), "quota"));
  const before = leases.length;
  advance(50);
  end.resolve(okRun());
  assert.ok((await burst).every((x) => x.ok));
  await flush();
  assert.ok(gives.some((x) => x.name === bucket && x.ms === 56_850));
  advance(59_949);
  assert.ok(isErr(await next(), "quota"));
  assert.equal(leases.length, before);
  advance(1);
  assert.equal((await next()).ok, true);
  assert.equal(leases[before]?.name, bucket);
});

test("midnight clears a cached refusal and yesterday's late settlement cannot fund today", async (t) => {
  const advance = clock(t);
  const { budget } = budgets();
  const started = deferred<void>();
  const end = deferred();
  let first = true;
  const { driver } = await mk(
    {
      run: () => {
        if (!first) return okRun();
        first = false;
        started.resolve();
        return end.promise;
      },
    },
    { budget },
  );
  advance(12 * 3600_000 - 100);
  const pending = call(driver);
  await started.promise;
  const out = await call(driver);
  assert.ok(isErr(out, "quota"));
  assert.equal((errOf(out) as { retryAfterMs?: number }).retryAfterMs, 100);
  advance(100);
  assert.equal((await call(driver)).ok, true);
  end.resolve(okRun());
  assert.equal((await pending).ok, true);
  assert.ok(isErr(await call(driver), "quota"));
});

test("cancelling while the deployment lease waits releases both holds exactly once", async (t) => {
  clock(t);
  const { budget, namespace } = budgets();
  const deployment = namespace.get(GLOBAL);
  const original = deployment.lease;
  const started = deferred<void>();
  const resume = deferred<void>();
  deployment.lease = async (req) => {
    started.resolve();
    await resume.promise;
    return original(req);
  };
  budget.childSecondsPerDay = 4;
  const { driver, fake } = await mk({}, { budget });
  const ac = new AbortController();
  const pending = driver.invoke(SRC, IN, {
    deadlineMs: 1000,
    tree: tree(TENANT),
    signal: ac.signal,
  });
  await started.promise;
  ac.abort();
  assert.equal((await pending).ok, false);
  resume.resolve();
  await flush();
  assert.equal(fake.sessions.flatMap((s) => s.runs).length, 0);
  assert.equal((await call(driver, TENANT)).ok, true);
  assert.ok(isErr(await call(driver, TENANT), "quota"));
  assert.ok(isErr(await call(driver, OTHER), "unavailable"));
});

test("evicting a live ledger cannot reset its quota and returns only unused time after settlement", async (t) => {
  clock(t);
  const { budget, gives } = budgets();
  // Keep the live frame open while a slow machine cycles through the cache.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  budget.childSecondsPerDay = 100_000;
  const started = deferred<void>();
  const end = deferred();
  let first = true;
  const { driver } = await mk(
    {
      run: () => {
        if (!first) return okRun();
        first = false;
        started.resolve();
        return end.promise;
      },
    },
    { budget },
  );
  const pending = call(driver, TENANT);
  await started.promise;
  for (let i = 1; i <= 1024; i++)
    assert.equal((await call(driver, i.toString(16).padStart(16, "0"))).ok, true);
  assert.ok(isErr(await call(driver, TENANT), "quota"));
  assert.equal(gives.filter((x) => x.name === bucket).length, 0);
  end.resolve(okRun());
  assert.equal((await pending).ok, true);
  await flush();
  assert.deepEqual(
    gives.filter((x) => x.name === bucket),
    [{ name: bucket, ms: 3999 }],
  );
  const next = await mk({}, { budget });
  assert.ok(isErr(await call(next.driver, TENANT), "quota"));
  assert.equal((await call(next.driver, TENANT, 999)).ok, true);
});

test("only names and balances cross requests, never a Durable Object I/O stub", async (t) => {
  clock(t);
  const { budget, namespace, gives, leases } = budgets();
  budget.childSecondsPerTenantPerDay = 1000;
  let request = 0;
  const get = namespace.get;
  namespace.get = (name) => {
    const owner = request;
    const object = get(name);
    return {
      async lease(req) {
        if (owner !== request) throw new Error("lease from a different request");
        return object.lease(req);
      },
      async give(req) {
        if (owner !== request) throw new Error("give from a different request");
        return object.give(req);
      },
    };
  };
  const { driver } = await mk({}, { budget, tenantKey: TENANT_KEY });
  assert.equal((await call(driver, TENANT, 20_000)).ok, true);
  request++;
  // A small call spends from both balances and returns their excess to the two objects.
  assert.equal((await call(driver, TENANT)).ok, true);
  await flush();
  assert.equal(gives.length, 2);
  request++;
  assert.equal((await call(driver, TENANT, 20_000)).ok, true);
  assert.equal(leases.length, 4);
});

test("quota transitions for many tenants produce only coalesced start-failed events", async (t) => {
  clock(t);
  const { budget } = budgets();
  budget.childSecondsPerTenantPerDay = 1;
  const { driver, events } = await mk({}, { budget });
  for (let i = 0; i < 32; i++)
    assert.ok(isErr(await call(driver, i.toString(16).padStart(16, "0")), "quota"));
  assert.deepEqual(
    events.map((e) => [e.kind, e.classification]),
    [["start-failed", "quota-spent"]],
  );
});

test("waitUntil releases a hung lease at the five-second backstop", async (t) => {
  clock(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { budget, namespace } = budgets();
  const hung = deferred();
  namespace.get(ANON).lease = () => hung.promise;
  budget.anonymousChildSecondsPerDay = 20;
  const held: Promise<void>[] = [];
  const { driver } = await mk({}, { budget, waitUntil: (p: Promise<void>) => held.push(p) });
  held.length = 0;
  const pending = call(driver, undefined, 10_000);
  await flush();
  assert.equal(held.length, 1);
  let done = false;
  void held[0]?.then(() => {
    done = true;
  });
  t.mock.timers.tick(4999);
  await flush();
  assert.equal(done, false);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(done, true);
  assert.ok(isErr(await pending, "unavailable"));
});

test("a hung refund is held for at most five seconds and is never retried", async (t) => {
  clock(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { budget, namespace } = budgets();
  const hung = deferred();
  let gives = 0;
  budget.anonymousChildSecondsPerDay = 100;
  for (const name of [GLOBAL, ANON])
    namespace.get(name).give = () => {
      gives++;
      return hung.promise;
    };
  const held: Promise<void>[] = [];
  const { driver } = await mk({}, { budget, waitUntil: (p: Promise<void>) => held.push(p) });
  assert.equal((await call(driver, undefined, 20_000)).ok, true);
  held.length = 0;
  assert.equal((await call(driver)).ok, true);
  assert.equal(held.length, 2);
  let completed = 0;
  for (const p of held)
    void p.then(() => {
      completed++;
    });
  t.mock.timers.tick(4999);
  await flush();
  assert.equal(completed, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(completed, 2);
  assert.equal(gives, 2);
});

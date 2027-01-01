// Shared by the budget ledger and BUDGET object tests. Not a test file: the test glob is *.test.ts.
//
// Nothing here is Cloudflare: the Durable Object storage, the context, the namespace stub and the clocks are fakes. Both
// modules under test are loaded by a variable specifier so a missing module fails each test on its own assertion and
// `pnpm typecheck` does not depend on a file the implementation adds.
//
// Shapes the tests fix (the decisions name the calls and the fields; these are the choices they leave open):
//   budget-object.ts:  defineBudget({ DurableObject }) -> class; new Cls(ctx, env); .lease(req) and .give(req).
//                      The day is the ISO date of Date.now() in UTC, "2026-12-13"; endsAt is the next UTC midnight.
//   budget.ts:         createLedger({ figureMs, stub, now, wallNow, setTimeout, clearTimeout, emit }).
//     stub()                       -> { lease(req), give(req) }, called on the first lease and never at construction
//     ledger.check(needMs)         -> undefined, or a refusal { reason, retryAfterMs }
//     ledger.reserve(needMs, gone) -> hold { ready, shrink(toMs), settle(outcome), release() }
//     hold.ready                   -> Promise of { ok: true } or { ok: false, reason, retryAfterMs? }; never rejects
//     hold.shrink(toMs)            -> the frame is sent now: the hold falls to toMs and the rest returns to the balance
//     hold.settle("answered"|"rejected") -> charges min(toMs, ceil(now - sentAt)), at least 1 ms, or toMs if rejected
//     hold.release()               -> before send: returns the whole hold, charges 0
//     refusal reasons: "budget-spent", "budget-unreachable", "budget-wire-mismatch"; a hold whose `gone` settled
//     first is { ok: false, reason: "gone" }.
//     emit({ kind, classification, ... }) gets the backoff-entered and backoff-left events.
import { join } from "node:path";
import { fileUrl, PKG } from "./helpers.ts";

// biome-ignore lint/suspicious/noExplicitAny: the modules are loaded by a variable specifier
export type Any = any;

const WORKERD = join(PKG, "src", "workerd");
export const BUDGET_OBJECT = join(WORKERD, "budget-object.ts");
export const BUDGET_LEDGER = join(WORKERD, "budget.ts");

export async function loadModule(path: string, exportName: string): Promise<Any> {
  let ns: Record<string, unknown>;
  try {
    ns = (await import(fileUrl(path))) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`${path} is missing or does not load: ${String(e)}`);
  }
  if (typeof ns[exportName] !== "function") throw new Error(`${path} must export ${exportName}`);
  return ns[exportName];
}

export const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

export class FakeDurableObject {
  ctx: unknown;
  env: unknown;
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}

// Map-backed storage that records every put. `gate` holds a put open until the test lets it go; `failNext` makes the
// next put reject.
export function fakeStorage(map: Map<string, unknown> = new Map()) {
  const puts: { key: string; value: Any; done: boolean }[] = [];
  const log: string[] = [];
  const st = {
    map,
    puts,
    log,
    gate: undefined as undefined | (() => Promise<void>),
    failNext: false,
    async get(key: string) {
      return map.get(key);
    },
    async put(key: string, value: unknown) {
      const rec = { key, value: structuredClone(value), done: false };
      puts.push(rec);
      log.push("put-start");
      if (st.gate) await st.gate();
      if (st.failNext) {
        st.failNext = false;
        log.push("put-failed");
        throw new Error("storage write failed");
      }
      map.set(key, rec.value);
      rec.done = true;
      log.push("put-done");
    },
  };
  return st;
}

// blockConcurrencyWhile runs its function at once and remembers the promise; `ready()` waits for every one, as the
// platform's input gate does before it delivers a call.
export function fakeCtx(storage = fakeStorage()) {
  const loading: Promise<unknown>[] = [];
  return {
    storage,
    ctx: {
      storage,
      blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
        const p = fn();
        loading.push(p);
        return p;
      },
    },
    ready: async () => {
      await Promise.all(loading);
    },
  };
}

export async function makeObject(storage = fakeStorage()) {
  const define = await loadModule(BUDGET_OBJECT, "defineBudget");
  const Cls = define({ DurableObject: FakeDurableObject });
  const fc = fakeCtx(storage);
  const obj = new Cls(fc.ctx, {});
  await fc.ready();
  return { obj, storage, Cls };
}

export const lease = (o: Record<string, unknown> = {}) => ({
  v: 1,
  needMs: 100,
  wantMs: 300,
  figureMs: 10_000,
  ...o,
});

// Fake clocks and timers. `now` is the monotonic clock, `wall` the epoch clock; advance() moves both and fires due timers
// in order.
export function fakeClock(wallStart = Date.UTC(2026, 11, 13, 12, 0, 0)) {
  const c = {
    t: 1_000,
    wall: wallStart,
    timers: [] as { at: number; fn: () => void; id: number; live: boolean }[],
    cleared: 0,
    nextId: 1,
    now: () => c.t,
    wallNow: () => c.wall,
    setTimeout(fn: () => void, ms: number) {
      const rec = { at: c.t + ms, fn, id: c.nextId++, live: true };
      c.timers.push(rec);
      return rec.id;
    },
    clearTimeout(id: unknown) {
      c.cleared++;
      const rec = c.timers.find((x) => x.id === id);
      if (rec) rec.live = false;
    },
    advance(ms: number) {
      const target = c.t + ms;
      for (;;) {
        const due = c.timers
          .filter((x) => x.live && x.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        due.live = false;
        c.wall += due.at - c.t;
        c.t = due.at;
        due.fn();
      }
      c.wall += target - c.t;
      c.t = target;
    },
  };
  return c;
}

export type Call = { req: Any; resolve: (v: unknown) => void; reject: (e: unknown) => void };

// A stub whose calls the test answers by hand, or by a rule. `grant` answers every lease at once with that function.
export function fakeStub(opts: { grant?: (req: Any, n: number) => unknown } = {}) {
  const leases: Call[] = [];
  const gives: { req: Any; at: number }[] = [];
  const s = {
    leases,
    gives,
    factoryCalls: 0,
    giveImpl: undefined as undefined | ((req: Any) => unknown),
    onGive: undefined as undefined | ((req: Any) => void),
    factory() {
      s.factoryCalls++;
      return {
        lease(req: Any) {
          const req2 = structuredClone(req);
          if (opts.grant) {
            const n = leases.length;
            leases.push({ req: req2, resolve: () => undefined, reject: () => undefined });
            return Promise.resolve().then(() =>
              (opts.grant as (r: Any, n: number) => unknown)(req2, n),
            );
          }
          return new Promise((resolve, reject) => leases.push({ req: req2, resolve, reject }));
        },
        give(req: Any) {
          const req2 = structuredClone(req);
          gives.push({ req: req2, at: leases.length });
          s.onGive?.(req2);
          if (s.giveImpl) return s.giveImpl(req2);
          return Promise.resolve({});
        },
      };
    },
  };
  return s;
}

export const DAY1 = "2026-12-13";
export const DAY2 = "2026-12-14";
export const END1 = Date.UTC(2026, 11, 14);
export const END2 = Date.UTC(2026, 11, 15);
// The answer a healthy object gives: it grants what was asked.
export const grantWant =
  (day = DAY1, endsAt = END1) =>
  (req: Any) => ({
    status: "granted",
    grantedMs: req.wantMs,
    day,
    endsAt,
  });

export async function makeLedger(
  o: {
    figureMs?: number;
    stub?: ReturnType<typeof fakeStub>;
    clock?: ReturnType<typeof fakeClock>;
  } = {},
) {
  const create = await loadModule(BUDGET_LEDGER, "createLedger");
  const clock = o.clock ?? fakeClock();
  const stub = o.stub ?? fakeStub({ grant: grantWant() });
  const events: Any[] = [];
  const ledger = create({
    figureMs: o.figureMs ?? 3_600_000,
    stub: () => stub.factory(),
    now: clock.now,
    wallNow: clock.wallNow,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    emit: (e: Any) => events.push(structuredClone(e)),
  });
  return { ledger, clock, stub, events };
}

export const NEVER: Promise<void> = new Promise(() => undefined);

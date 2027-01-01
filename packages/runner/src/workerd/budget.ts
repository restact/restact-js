// The front's side of the budget breaker: a lease ledger. A frame reserves its largest possible child time before it is
// sent; time is pre-paid from the BUDGET object in leases and spent from a local balance. Nothing here is flushed on a
// timer: a Workers isolate can be evicted without notice, so every count is made at a frame's start or end, and what an
// evicted isolate holds is lost as counted but unspent, which errs closed. No node: or cloudflare: import.
import { isObj, own } from "../own.ts";

const LEASE_TIMEOUT_MS = 5000;
const SPENT_RETRY_MS = 60_000;
const BACKOFF_FIRST_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
const UNIT_MIN_MS = 10_000;
const UNIT_MAX_MS = 300_000;

export type BudgetStub = {
  lease(req: { v: 1; needMs: number; wantMs: number; figureMs: number }): Promise<unknown>;
  give(req: { v: 1; day: string; ms: number }): Promise<unknown> | unknown;
};

export type BudgetEvent = {
  kind: "backoff-entered" | "backoff-left";
  classification: string;
  retryAfterMs?: number;
};

export type Refusal = {
  reason: "quota-spent" | "budget-spent" | "budget-unreachable" | "budget-wire-mismatch";
  retryAfterMs: number;
};

export type HoldResult = { ok: true } | { ok: false; reason: string; retryAfterMs?: number };

export type Hold = {
  /** Settles when the time is held or refused; never rejects. */
  ready: Promise<HoldResult>;
  /** The frame is sent now: the hold falls to `toMs` and the rest returns to the balance. */
  shrink(toMs: number, now?: number): void;
  /** The frame ended: charge the front's wall time since the send (at most the hold), or all of it if rejected. */
  settle(outcome: "answered" | "rejected", now?: number): void;
  /** The frame was never sent: return the whole hold, charge nothing. */
  release(): void;
};

export type LedgerOptions = {
  figureMs: number;
  quota?: boolean;
  /** Keep leases and returns alive for at most five seconds when their request ends. */
  waitUntil?: (promise: Promise<void>) => void;
  /** Called on the first lease, never at construction. */
  stub: () => BudgetStub;
  /** Monotonic clock, ms. */
  now: () => number;
  /** Epoch clock, ms. */
  wallNow: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
  emit: (e: BudgetEvent) => void;
};

export type Ledger = {
  /** Eviction stops new reservations here. Return all unused time once the last outstanding hold settles. */
  retire(): void;
  /** A synchronous refusal when this isolate already knows the need cannot be met; undefined otherwise. */
  check(needMs: number): Refusal | undefined;
  reserve(needMs: number, gone: Promise<unknown>): Hold;
};

type H = {
  need: number;
  amount: number;
  day: string | undefined;
  sentAt: number;
  state: "waiting" | "held" | "done";
  resolve: (r: HoldResult) => void;
};

type Grant = { grantedMs: number; day: string; endsAt: number };
type Answer =
  | { kind: "granted"; grant: Grant }
  | { kind: "spent"; leftMs: number; day: string; endsAt: number }
  | { kind: "wire" }
  | { kind: "bad" };

const int = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x);

// The object is another isolate's code: read own data properties only.
function parse(a: unknown, needMs: number, wantMs: number): Answer {
  if (!isObj(a)) return { kind: "bad" };
  const status = own(a, "status");
  const day = own(a, "day");
  const endsAt = own(a, "endsAt");
  if (status === "granted") {
    const g = own(a, "grantedMs");
    // A grant below what was needed cannot serve the head waiter: treat it as a broken object.
    if (!int(g) || g < needMs || typeof day !== "string" || !int(endsAt)) return { kind: "bad" };
    return { kind: "granted", grant: { grantedMs: Math.min(g, wantMs), day, endsAt } };
  }
  if (status === "spent") {
    const left = own(a, "leftMs");
    // An honest object answers spent only when less than the need is left; anything else would loop the ask.
    if (!int(left) || left < 0 || left >= needMs || typeof day !== "string" || !int(endsAt))
      return { kind: "bad" };
    return { kind: "spent", leftMs: left, day, endsAt };
  }
  if (status === "unavailable" && own(a, "reason") === "wire-mismatch") return { kind: "wire" };
  return { kind: "bad" };
}

export function createLedger(o: LedgerOptions): Ledger {
  const unit = Math.min(UNIT_MAX_MS, Math.max(UNIT_MIN_MS, Math.floor(o.figureMs / 1000)));

  const spentReason = o.quota ? "quota-spent" : "budget-spent";
  let retired = false;
  let stub: BudgetStub | undefined;
  let idle = 0;
  let day: string | undefined;
  let endsAt = 0;
  let outstanding = 0;
  let periodMax = 0;
  const queue: H[] = [];
  let inFlight: { until: number; expire: () => void } | undefined;
  let answering = false;
  // Unreachable (or wire-mismatch) backoff, on the monotonic clock.
  let backoffUntil = 0;
  let backoffMs = BACKOFF_FIRST_MS;
  let backoffReason: Refusal["reason"] = "budget-unreachable";
  let unreachableEntered = false;
  // Another isolate can give time back. Limit how long we trust the remainder without polling.
  let spent: { leftMs: number; endsAt: number; retryAt: number } | undefined;
  let spentEntered: string | undefined;

  const inBackoff = () => o.now() < backoffUntil;

  // The balance belongs to a UTC day; drop it the instant the day ends.
  function roll() {
    const wall = o.wallNow();
    if (day !== undefined && wall >= endsAt) {
      day = undefined;
      idle = 0;
    }
    if (spent && (wall >= spent.endsAt || o.now() >= spent.retryAt)) spent = undefined;
  }

  function refusalFor(need: number): Refusal | undefined {
    const short = Math.max(0, need - idle);
    if (spent && short > spent.leftMs)
      return {
        reason: spentReason,
        retryAfterMs: Math.max(1, Math.min(spent.endsAt - o.wallNow(), spent.retryAt - o.now())),
      };
    if (inBackoff() && short > 0)
      return { reason: backoffReason, retryAfterMs: Math.max(1, backoffUntil - o.now()) };
    return undefined;
  }

  function finish(h: H) {
    if (h.state === "done") return;
    h.state = "done";
    outstanding--;
    maybeGiveBack();
  }

  function refuse(h: H, r: HoldResult) {
    if (h.state !== "waiting") return;
    h.resolve(r);
    finish(h);
  }

  function take(h: H) {
    idle -= h.need;
    h.amount = h.need;
    h.day = day;
    h.state = "held";
    h.resolve({ ok: true });
  }

  // When the isolate goes quiet it keeps the busy period's largest reservation plus one unit and returns the rest. The
  // local balance is lowered first, so a frame arriving while the give is in the air leases rather than spends it.
  function maybeGiveBack() {
    // Inside an answer the give waits for the answer's end, so one answer gives back once.
    if (outstanding > 0 || inFlight || answering || queue.length > 0) return;
    roll();
    const keep = retired ? 0 : periodMax + unit;
    periodMax = 0;
    if (day === undefined || idle <= keep) return;
    const ms = idle - keep;
    idle = keep;
    // A stub that failed is broken (Cloudflare): the next call builds a new one. A lost give over-counts, which errs
    // closed.
    try {
      stub ??= o.stub();
      const s = stub;
      const returned = Promise.resolve(s.give({ v: 1, day, ms })).catch(() => drop(s));
      // The last frame usually ends its request here. Give the refund time to reach storage,
      // but never retry a lost reply: the object may already have credited it.
      o.waitUntil?.(
        new Promise<void>((resolve) => {
          const timer = o.setTimeout(resolve, LEASE_TIMEOUT_MS);
          void returned.then(() => {
            o.clearTimeout(timer);
            resolve();
          });
        }),
      );
    } catch {
      drop(stub);
    }
  }

  function drop(s: BudgetStub | undefined) {
    if (stub === s) stub = undefined;
  }

  // Idle belongs to a day: drop a closed day's balance before any waiter is paid from it. A grant just answered is
  // served as it stands: its endsAt is the object's clock, and rolling on this isolate's skewed clock would strand the
  // waiter that asked for it with no lease in the air.
  function serve(fresh = false) {
    if (!fresh) roll();
    while (queue.length > 0) {
      const h = queue[0] as H;
      if (idle < h.need) break;
      queue.shift();
      take(h);
    }
  }

  // Time already granted stays usable in a backoff: a waiter the idle balance covers is served even behind one it does not.
  function failLease(reason: Refusal["reason"]) {
    roll();
    backoffReason = reason;
    const ms = backoffMs;
    backoffUntil = o.now() + ms;
    backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs * 2);
    if (!unreachableEntered) {
      unreachableEntered = true;
      o.emit({ kind: "backoff-entered", classification: "budget-unreachable", retryAfterMs: ms });
    }
    for (const h of queue.splice(0)) {
      if (h.need <= idle) take(h);
      else refuse(h, { ok: false, reason, retryAfterMs: ms });
    }
  }

  function onAnswer(a: Answer) {
    if (a.kind === "granted") {
      const { grant } = a;
      if (grant.day !== day) {
        day = grant.day;
        idle = 0;
      }
      endsAt = grant.endsAt;
      idle += grant.grantedMs;
      backoffUntil = 0;
      backoffMs = BACKOFF_FIRST_MS;
      spent = undefined;
      if (spentEntered !== undefined && spentEntered !== grant.day) {
        spentEntered = undefined;
        o.emit({ kind: "backoff-left", classification: "day-rolled" });
      }
      serve(true);
    } else if (a.kind === "spent") {
      spent = { leftMs: a.leftMs, endsAt: a.endsAt, retryAt: o.now() + SPENT_RETRY_MS };
      const retryAfterMs = Math.max(1, Math.min(SPENT_RETRY_MS, a.endsAt - o.wallNow()));
      if (spentEntered !== a.day) {
        spentEntered = a.day;
        o.emit({
          kind: "backoff-entered",
          classification: spentReason,
          retryAfterMs,
        });
      }
      // What the idle balance covers is served first. Each waiter left is judged on its own shortfall, with the ones
      // already refused left out: one the day's remainder cannot cover with those before it is refused, the rest ask
      // again. A lease the object answers spent leaves less than its need, so every round refuses the head or follows
      // a rise in idle: the queue makes progress.
      serve();
      let kept = 0;
      for (const h of queue.splice(0)) {
        if (Math.max(0, kept + h.need - idle) > a.leftMs)
          refuse(h, {
            ok: false,
            reason: spentReason,
            retryAfterMs,
          });
        else {
          kept += h.need;
          queue.push(h);
        }
      }
      serve();
    } else failLease(a.kind === "wire" ? "budget-wire-mismatch" : "budget-unreachable");
  }

  function startLease() {
    if (inFlight || queue.length === 0) return;
    const head = queue[0] as H;
    if (inBackoff()) {
      // Time already granted stays usable, but nothing the balance cannot cover waits on a lease.
      for (const h of queue.splice(0))
        refuse(h, {
          ok: false,
          reason: backoffReason,
          retryAfterMs: Math.max(1, backoffUntil - o.now()),
        });
      return;
    }
    if (unreachableEntered) {
      unreachableEntered = false;
      o.emit({ kind: "backoff-left", classification: "period-ended" });
    }
    const total = queue.reduce((s, h) => s + h.need, 0);
    const needMs = Math.max(1, head.need - idle);
    const wantMs = Math.max(needMs, total - idle + unit);
    let complete: (() => void) | undefined;
    let over = false;
    let timer: unknown;
    const end = (a: Answer, broken = false) => {
      if (over) return;
      over = true;
      inFlight = undefined;
      complete?.();
      o.clearTimeout(timer);
      if (broken) drop(leased);
      answering = true;
      try {
        onAnswer(a);
      } finally {
        answering = false;
      }
      if (queue.length > 0) startLease();
      else maybeGiveBack();
    };
    let leased: BudgetStub | undefined;
    const expire = () => end({ kind: "bad" }, true);
    inFlight = { until: o.now() + LEASE_TIMEOUT_MS, expire };
    timer = o.setTimeout(expire, LEASE_TIMEOUT_MS);
    try {
      // Hold the lease only to its timeout. Holding the raw RPC could keep a dead request alive.
      o.waitUntil?.(
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
      );
      stub ??= o.stub();
      leased = stub;
      leased.lease({ v: 1, needMs, wantMs, figureMs: o.figureMs }).then(
        (a) => end(parse(a, needMs, wantMs)),
        () => end({ kind: "bad" }, true),
      );
    } catch {
      end({ kind: "bad" }, true);
    }
  }

  // A cancelled request may lose both the RPC and its timer. A later caller must not wait
  // on that lease forever. A late reply is ignored by the same guard as a normal timeout.
  function expireStaleLease() {
    if (inFlight && o.now() >= inFlight.until) inFlight.expire();
  }

  return {
    retire() {
      retired = true;
      maybeGiveBack();
    },

    check(needMs) {
      expireStaleLease();
      roll();
      return refusalFor(needMs);
    },

    reserve(needMs, gone) {
      expireStaleLease();
      // A need that is not a safe integer once rounded up cannot be priced: refuse it here, never ask the object.
      if (!Number.isSafeInteger(Math.ceil(needMs))) {
        const none = () => undefined;
        return {
          ready: Promise.resolve({ ok: false, reason: "bad-need" }),
          shrink: none,
          settle: none,
          release: none,
        };
      }
      roll();
      const need = Math.max(1, Math.ceil(needMs));
      let resolve: (r: HoldResult) => void = () => undefined;
      const ready = new Promise<HoldResult>((r) => (resolve = r));
      const h: H = { need, amount: 0, day: undefined, sentAt: 0, state: "waiting", resolve };
      outstanding++;
      periodMax = Math.max(periodMax, need);

      if (queue.length === 0 && idle >= need) {
        take(h);
        h.sentAt = o.now();
      } else {
        const r = refusalFor(need);
        if (r) refuse(h, { ok: false, ...r });
        else {
          queue.push(h);
          // A signal that fails counts as gone: the request cannot be told to still want the time.
          const leave = () => {
            if (h.state !== "waiting") return;
            const i = queue.indexOf(h);
            if (i >= 0) queue.splice(i, 1);
            refuse(h, { ok: false, reason: "gone" });
            serve();
          };
          gone.then(leave, leave);
          startLease();
        }
      }

      // A return belongs to the day the hold was taken on; after a roll it returns nowhere.
      const giveBack = (ms: number) => {
        roll();
        if (ms > 0 && h.day !== undefined && h.day === day) idle += ms;
      };
      return {
        ready,
        shrink(toMs, now) {
          if (h.state !== "held") return;
          const to = Math.max(0, Math.min(h.amount, Math.ceil(toMs)));
          giveBack(h.amount - to);
          h.amount = to;
          h.sentAt = now ?? o.now();
          if (queue.length > 0) {
            serve();
            startLease();
          }
        },
        settle(outcome, now) {
          if (h.state !== "held") return;
          const wall = Math.max(1, Math.ceil((now ?? o.now()) - h.sentAt));
          const charge = outcome === "rejected" ? h.amount : Math.min(h.amount, wall);
          giveBack(h.amount - charge);
          h.amount = 0;
          finish(h);
          if (queue.length > 0) {
            serve();
            startLease();
          }
        },
        release() {
          if (h.state === "waiting") {
            const i = queue.indexOf(h);
            if (i >= 0) queue.splice(i, 1);
            refuse(h, { ok: false, reason: "gone" });
            serve();
          } else if (h.state === "held") {
            giveBack(h.amount);
            h.amount = 0;
            finish(h);
            if (queue.length > 0) {
              serve();
              startLease();
            }
          }
        },
      };
    },
  };
}

// A ledger that records every call the core makes and can be made to misbehave (ADR 0029 section 3), so a test sees
// what the core asked of the store where HTTP cannot show it. The default behaviour is memoryLedger's.

import type {
  LedgerAnswer,
  LedgerCaps,
  LedgerClaim,
  LedgerReplay,
  RequestLedger,
} from "../src/index.ts";
import { memoryLedger } from "../src/index.ts";

type Maybe<T> = T | Promise<T>;
export type Settle = {
  scope: string;
  holder: string;
  // The accept's own clock and retention; a release carries neither.
  now?: number;
  retainUntil?: number;
  // The caps the core passed an accept; a release carries none.
  caps?: LedgerCaps;
  result: LedgerReplay | undefined;
  // Whether the request's signal was already aborted when the core called, so a test can tell a bound of its own from the request's.
  aborted: boolean | undefined;
  hadSignal: boolean;
};

export function recordingLedger(
  o: {
    inner?: RequestLedger;
    claim?: (c: LedgerClaim, inner: RequestLedger) => Maybe<LedgerAnswer>;
    sweep?: (now: number, limit: number, opts?: { signal?: AbortSignal }) => Maybe<number>;
    // true leaves the optional `sweep` method off the ledger.
    noSweep?: boolean;
    // A webhook ledger must be durable (the core refuses one that is not).
    durable?: boolean;
  } = {},
) {
  const inner = o.inner ?? memoryLedger();
  const claims: LedgerClaim[] = [];
  const accepts: Settle[] = [];
  const releases: Settle[] = [];
  const sweeps: { now: number; limit: number }[] = [];
  const charges: { owner: string; window: number; bound: number }[] = [];
  const waiters: (() => void)[] = [];
  const wake = () => {
    for (const w of waiters.splice(0)) w();
  };
  const ledger: RequestLedger = {
    durable: o.durable ?? false,
    claim: (c, opts) => {
      claims.push(c);
      wake();
      return o.claim ? o.claim(c, inner) : inner.claim(c, opts);
    },
    accept: (kind, scope, holder, now, retainUntil, caps, result, opts) => {
      accepts.push({
        scope,
        holder,
        now,
        retainUntil,
        caps,
        result,
        aborted: opts?.signal?.aborted,
        hadSignal: opts?.signal !== undefined,
      });
      wake();
      return inner.accept(kind, scope, holder, now, retainUntil, caps, result, opts);
    },
    release: (kind, scope, holder, now, opts) => {
      releases.push({
        scope,
        holder,
        result: undefined,
        aborted: opts?.signal?.aborted,
        hadSignal: opts?.signal !== undefined,
      });
      wake();
      return inner.release(kind, scope, holder, now, opts);
    },
    charge: (owner, window, bound, opts) => {
      charges.push({ owner, window, bound });
      return inner.charge(owner, window, bound, opts);
    },
    ...(o.noSweep
      ? {}
      : {
          sweep: (now: number, limit: number, opts?: { signal?: AbortSignal }) => {
            sweeps.push({ now, limit });
            wake();
            return o.sweep ? o.sweep(now, limit, opts) : (inner.sweep?.(now, limit, opts) ?? 0);
          },
        }),
  };
  // Resolves when `done()` holds after a ledger call, or rejects after `ms` (a backstop that fails a missing call; it
  // is never what ends a passing test).
  const until = (done: () => boolean, ms = 5000, what = "the ledger call") =>
    new Promise<void>((resolve, reject) => {
      if (done()) return resolve();
      const t = setTimeout(() => reject(new Error(`no ${what} within ${ms} ms`)), ms);
      const check = () => {
        if (done()) {
          clearTimeout(t);
          resolve();
        } else waiters.push(check);
      };
      waiters.push(check);
    });
  return { ledger, claims, accepts, releases, sweeps, charges, until };
}

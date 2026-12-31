// The oracle of ledgerScan.test.ts: a ledger that keeps no totals and walks every entry instead, so its answers are
// right by inspection. It drops the dead at the same calls, and in the same order, as memoryLedger must.
import type { LedgerAnswer, LedgerKind, LedgerReplay, RequestLedger } from "../src/index.ts";

type Entry = {
  kind: LedgerKind;
  owner: string;
  holder: string;
  done: boolean;
  fingerprint: string | undefined;
  leaseUntil: number;
  retainUntil: number;
  bytes: number;
  result: LedgerReplay | undefined;
};

export function scanLedger(): Pick<
  Required<RequestLedger>,
  "claim" | "accept" | "release" | "sweep"
> {
  const entries = new Map<string, Entry>();
  const at = (kind: string, scope: string) => JSON.stringify([kind, scope]);
  const live = (e: Entry, now: number) => e.retainUntil > now && (e.done || e.leaseUntil > now);
  const drop = (now: number, limit: number) => {
    let n = 0;
    for (const [k, e] of [...entries]) if (n < limit && !live(e, now) && entries.delete(k)) n++;
    return n;
  };
  const sum = (kind: LedgerKind, of: (e: Entry) => number) =>
    [...entries.values()].reduce((n, e) => n + (e.kind === kind ? of(e) : 0), 0);
  const held = (kind: LedgerKind, scope: string, holder: string, now: number) => {
    const e = entries.get(at(kind, scope));
    return e && !e.done && e.holder === holder && live(e, now) ? e : undefined;
  };
  return {
    claim(c): LedgerAnswer {
      const { kind, owner, holder, fingerprint, leaseUntil, retainUntil, reserveBytes, caps } = c;
      const e = entries.get(at(kind, c.scope));
      if (e && live(e, c.now)) {
        const both = fingerprint !== undefined && e.fingerprint !== undefined;
        if (both && fingerprint !== e.fingerprint) return { state: "mismatch" };
        if (!e.done) return { state: "in-flight" };
        return { state: "done", ...(e.result ? { result: e.result } : {}) };
      }
      drop(c.now, Number.POSITIVE_INFINITY);
      const mine = (n: number) => (x: Entry) => (x.owner === owner ? (n < 0 ? x.bytes : n) : 0);
      const full =
        sum(kind, mine(1)) + 1 > caps.ownerCount ||
        sum(kind, () => 1) + 1 > caps.totalCount ||
        (reserveBytes > 0 &&
          (sum(kind, mine(-1)) + reserveBytes > caps.ownerBytes ||
            sum(kind, (x) => (x.done ? x.bytes : 0)) + reserveBytes > caps.totalBytes));
      if (full) return { state: "full" };
      entries.set(at(kind, c.scope), {
        kind,
        owner,
        holder,
        done: false,
        fingerprint,
        leaseUntil,
        retainUntil,
        bytes: reserveBytes,
        result: undefined,
      });
      return { state: "claimed" };
    },
    accept(kind, scope, holder, now, retainUntil, caps, result) {
      const e = held(kind, scope, holder, now);
      if (!e) return false;
      const bytes = result
        ? result.body.length + new TextEncoder().encode(JSON.stringify(result.headers)).length
        : 0;
      if (bytes > 0) {
        drop(now, Number.POSITIVE_INFINITY);
        if (sum(kind, (x) => (x.done ? x.bytes : 0)) + bytes > caps.totalBytes) {
          entries.delete(at(kind, scope));
          return false;
        }
      }
      Object.assign(e, { done: true, retainUntil, bytes, result });
      return true;
    },
    release(kind, scope, holder, now) {
      return held(kind, scope, holder, now) !== undefined && entries.delete(at(kind, scope));
    },
    sweep: drop,
  };
}

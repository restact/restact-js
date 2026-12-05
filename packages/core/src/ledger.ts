import type {
  LedgerAnswer,
  LedgerClaim,
  LedgerKind,
  LedgerReplay,
  RequestLedger,
} from "./types.ts";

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

const enc = new TextEncoder();
const live = (e: Entry, now: number) => e.retainUntil > now && (e.done || e.leaseUntil > now);
// Counted as store-sql stores it: the body plus the headers as JSON text (ADR 0029 section 5).
const sizeOf = (r: LedgerReplay | undefined) =>
  r === undefined ? 0 : r.body.length + enc.encode(JSON.stringify(r.headers)).length;
// A copy in each direction, so no caller's buffer is shared with a stored result.
const copy = (r: LedgerReplay): LedgerReplay => ({
  status: r.status,
  headers: r.headers.map(([k, v]) => [k, v]),
  body: new Uint8Array(r.body),
});

// A ledger in this process's memory (ADR 0029): for development and a single-process host. It loses its entries on
// restart, and a second instance has its own.
export function memoryLedger(): RequestLedger {
  const entries = new Map<string, Entry>();
  // owner -> window -> count. A window with two newer ones is closed (charge refuses it), so only those are dropped.
  const charges = new Map<string, Map<number, number>>();
  const at = (kind: LedgerKind, scope: string) => `${kind}\0${scope}`;

  // Counted per kind, so one kind's entries never fill another's caps (ADR 0029 section 1).
  const totals = (now: number, kind: LedgerKind, owner: string) => {
    const t = { oc: 0, ob: 0, tc: 0, tb: 0 };
    // A dead entry is dropped on first sight, so stored entries stay bounded by the live set (ADR 0029 section 1).
    for (const [k, e] of entries) {
      if (!live(e, now)) {
        entries.delete(k);
        continue;
      }
      if (e.kind !== kind) continue;
      t.tc++;
      // Only stored results count against the total's bytes; a claim in flight counts one entry (ADR 0029 section 5).
      if (e.done) t.tb += e.bytes;
      if (e.owner === owner) {
        t.oc++;
        t.ob += e.bytes;
      }
    }
    return t;
  };
  const sweepEntries = (now: number, limit: number) => {
    let n = 0;
    for (const [k, e] of entries) {
      if (n >= limit) break;
      if (!live(e, now)) {
        entries.delete(k);
        n++;
      }
    }
    return n;
  };

  return {
    durable: false,
    claim(c: LedgerClaim): LedgerAnswer {
      const k = at(c.kind, c.scope);
      const e = entries.get(k);
      if (e !== undefined && live(e, c.now)) {
        if (
          c.fingerprint !== undefined &&
          e.fingerprint !== undefined &&
          c.fingerprint !== e.fingerprint
        ) {
          return { state: "mismatch" };
        }
        if (!e.done) return { state: "in-flight" };
        return e.result === undefined
          ? { state: "done" }
          : { state: "done", result: copy(e.result) };
      }
      const t = totals(c.now, c.kind, c.owner);
      const { caps } = c;
      // A claim that reserves no bytes is decided by the counts alone, as in store-sql (ADR 0029 section 5).
      const byBytes = c.reserveBytes > 0;
      if (
        t.oc + 1 > caps.ownerCount ||
        (byBytes && t.ob + c.reserveBytes > caps.ownerBytes) ||
        t.tc + 1 > caps.totalCount ||
        (byBytes && t.tb + c.reserveBytes > caps.totalBytes)
      ) {
        return { state: "full" };
      }
      // A lapsed or expired entry under this key is replaced; a refused claim above leaves it alone.
      entries.set(k, {
        kind: c.kind,
        owner: c.owner,
        holder: c.holder,
        done: false,
        fingerprint: c.fingerprint,
        leaseUntil: c.leaseUntil,
        retainUntil: c.retainUntil,
        bytes: c.reserveBytes,
        result: undefined,
      });
      return { state: "claimed" };
    },
    accept(kind, scope, holder, now, retainUntil, caps, result) {
      // Live means unexpired and unlapsed, so a holder past its lease cannot add an entry the caps no longer count.
      const e = entries.get(at(kind, scope));
      if (e === undefined || e.done || e.holder !== holder || !live(e, now)) return false;
      const size = sizeOf(result);
      // The claim is not stored yet, so the stored total excludes it. A result that no longer fits frees the key.
      // A result-less accept stores nothing, so it is never refused for a total that is already over the cap.
      if (size > 0 && totals(now, kind, e.owner).tb + size > caps.totalBytes) {
        entries.delete(at(kind, scope));
        return false;
      }
      e.done = true;
      e.retainUntil = retainUntil;
      e.result = result === undefined ? undefined : copy(result);
      e.bytes = size;
      return true;
    },
    release(kind, scope, holder, now) {
      const k = at(kind, scope);
      const e = entries.get(k);
      if (e === undefined || e.done || e.holder !== holder || !live(e, now)) return false;
      entries.delete(k);
      return true;
    },
    charge(owner, window, bound) {
      let w = charges.get(owner);
      if (w === undefined) {
        w = new Map();
        charges.set(owner, w);
      }
      // The newest two windows stay open, so a clock that lags by under one window still charges the shared window.
      const closed = (k: number) => {
        let newer = 0;
        for (const j of w.keys()) if (j > k) newer++;
        return newer >= 2;
      };
      for (const k of [...w.keys()]) if (closed(k)) w.delete(k);
      if (closed(window)) return false;
      const n = w.get(window) ?? 0;
      if (!(n < bound)) return false;
      w.set(window, n + 1);
      return true;
    },
    sweep(now, limit) {
      let n = sweepEntries(now, limit);
      for (const [owner, w] of charges) {
        if (n >= limit) break;
        const keys = [...w.keys()].sort((a, b) => b - a);
        for (const k of keys.slice(2)) {
          if (n >= limit) break;
          w.delete(k);
          n++;
        }
        if (w.size === 0) charges.delete(owner);
      }
      return n;
    },
  };
}

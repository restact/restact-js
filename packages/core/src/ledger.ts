import type {
  LedgerAnswer,
  LedgerClaim,
  LedgerKind,
  LedgerReplay,
  RequestLedger,
} from "./types.ts";

type Entry = {
  key: string;
  // Its place in the queue below.
  slot: number;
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
type Held = { count: number; bytes: number };

const enc = new TextEncoder();
// An entry is live while its end is after `now`: a claim ends with its lease or its retention, whichever is first, and a
// result with its retention.
const endOf = (e: Entry) => (e.done ? e.retainUntil : Math.min(e.leaseUntil, e.retainUntil));
const live = (e: Entry, now: number) => endOf(e) > now;
// Counted as store-sql stores it: the body plus the headers as JSON text (ADR 0029 section 5).
const sizeOf = (r: LedgerReplay | undefined) =>
  r === undefined ? 0 : r.body.length + enc.encode(JSON.stringify(r.headers)).length;
// A copy in each direction, so no caller's buffer is shared with a stored result.
const copy = (r: LedgerReplay): LedgerReplay => ({
  status: r.status,
  headers: r.headers.map(([k, v]) => [k, v]),
  body: new Uint8Array(r.body),
});

// A binary heap of the entries by their end, the earliest first. Each entry knows its slot, so a removed one leaves nothing
// behind.
function endQueue() {
  const q: Entry[] = [];
  const put = (e: Entry, i: number) => {
    q[i] = e;
    e.slot = i;
  };
  // Moves an entry whose end changed, or that was just placed, to where it belongs.
  const settle = (e: Entry) => {
    const end = endOf(e);
    let i = e.slot;
    while (i > 0) {
      const up = q[(i - 1) >> 1] as Entry;
      if (endOf(up) <= end) break;
      put(up, i);
      i = (i - 1) >> 1;
    }
    for (;;) {
      const [l, r] = [q[2 * i + 1], q[2 * i + 2]];
      const next = l && r && endOf(r) < endOf(l) ? r : l;
      if (next === undefined || endOf(next) >= end) break;
      const s = next.slot;
      put(next, i);
      i = s;
    }
    put(e, i);
  };
  return {
    first: () => q[0],
    settle,
    add(e: Entry) {
      put(e, q.length);
      settle(e);
    },
    remove(e: Entry) {
      const last = q.pop() as Entry;
      if (last === e) return;
      put(last, e.slot);
      settle(last);
    },
  };
}

// A ledger in this process's memory (ADR 0029): for development and a single-process host. It loses its entries on
// restart, and a second instance has its own.
export function memoryLedger(): RequestLedger {
  const entries = new Map<string, Entry>();
  // owner -> window -> count. A window with two newer ones is closed (charge refuses it), so only those are dropped.
  const charges = new Map<string, Map<number, number>>();
  const at = (kind: LedgerKind, scope: string) => `${kind}\0${scope}`;

  const queue = endQueue();
  // Counted per kind, so one kind's entries never fill another's caps (ADR 0029 section 1).
  const kinds = new Map<LedgerKind, { count: number; bytes: number; owners: Map<string, Held> }>();
  const count = (e: Entry, by: 1 | -1) => {
    let t = kinds.get(e.kind);
    if (t === undefined) {
      t = { count: 0, bytes: 0, owners: new Map() };
      kinds.set(e.kind, t);
    }
    t.count += by;
    // Only stored results count against the total's bytes; a claim in flight counts one entry (ADR 0029 section 5).
    if (e.done) t.bytes += by * e.bytes;
    const o = t.owners.get(e.owner) ?? { count: 0, bytes: 0 };
    o.count += by;
    o.bytes += by * e.bytes;
    if (o.count === 0) t.owners.delete(e.owner);
    else t.owners.set(e.owner, o);
  };
  const add = (e: Entry) => {
    entries.set(e.key, e);
    queue.add(e);
    count(e, 1);
  };
  const drop = (e: Entry) => {
    entries.delete(e.key);
    queue.remove(e);
    count(e, -1);
  };
  const totals = (now: number, kind: LedgerKind, owner: string) => {
    // Every dead entry is dropped first, so the totals count the live set and bound what is stored (ADR 0029 section 1).
    for (let e = queue.first(); e !== undefined && !live(e, now); e = queue.first()) drop(e);
    const t = kinds.get(kind);
    const o = t?.owners.get(owner);
    return { oc: o?.count ?? 0, ob: o?.bytes ?? 0, tc: t?.count ?? 0, tb: t?.bytes ?? 0 };
  };
  // Walks in the order claimed, which decides what a limit leaves.
  const sweepEntries = (now: number, limit: number) => {
    let n = 0;
    for (const e of entries.values()) {
      if (n >= limit) break;
      if (!live(e, now)) {
        drop(e);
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
      // A claim that reserves no bytes is decided by the counts alone, as in store-sql (ADR 0029 section 1).
      const byBytes = c.reserveBytes > 0;
      if (
        t.oc + 1 > caps.ownerCount ||
        (byBytes && t.ob + c.reserveBytes > caps.ownerBytes) ||
        t.tc + 1 > caps.totalCount ||
        (byBytes && t.tb + c.reserveBytes > caps.totalBytes)
      ) {
        return { state: "full" };
      }
      // A lapsed or expired entry under this key is gone: `totals` dropped it.
      add({
        key: k,
        slot: 0,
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
        drop(e);
        return false;
      }
      const kept = result === undefined ? undefined : copy(result);
      count(e, -1);
      e.done = true;
      e.retainUntil = retainUntil;
      e.result = kept;
      e.bytes = size;
      count(e, 1);
      queue.settle(e);
      return true;
    },
    release(kind, scope, holder, now) {
      const e = entries.get(at(kind, scope));
      if (e === undefined || e.done || e.holder !== holder || !live(e, now)) return false;
      drop(e);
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

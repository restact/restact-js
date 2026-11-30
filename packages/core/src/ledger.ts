import type {
  LedgerAnswer,
  LedgerClaim,
  LedgerKind,
  LedgerReplay,
  RequestLedger,
} from "./types.ts";

type Entry = {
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
const sizeOf = (r: LedgerReplay | undefined) =>
  r === undefined
    ? 0
    : r.body.length +
      r.headers.reduce((n, [k, v]) => n + enc.encode(k).length + enc.encode(v).length, 0);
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
  const charges = new Map<string, number>();
  const at = (kind: LedgerKind, scope: string) => `${kind}\0${scope}`;

  const totals = (now: number, owner: string) => {
    const t = { oc: 0, ob: 0, tc: 0, tb: 0 };
    for (const e of entries.values()) {
      if (!live(e, now)) continue;
      t.tc++;
      t.tb += e.bytes;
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
      const t = totals(c.now, c.owner);
      const { caps } = c;
      if (
        t.oc + 1 > caps.ownerCount ||
        t.ob + c.reserveBytes > caps.ownerBytes ||
        t.tc + 1 > caps.totalCount ||
        t.tb + c.reserveBytes > caps.totalBytes
      ) {
        return { state: "full" };
      }
      // A lapsed or expired entry under this key is replaced; a refused claim above leaves it alone.
      entries.set(k, {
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
    accept(kind, scope, holder, retainUntil, result) {
      // No clock here: the holder check is what keeps a lapsed holder from finishing a newer claim.
      const e = entries.get(at(kind, scope));
      if (e === undefined || e.done || e.holder !== holder) return false;
      e.done = true;
      e.retainUntil = retainUntil;
      e.result = result === undefined ? undefined : copy(result);
      e.bytes = sizeOf(result);
      return true;
    },
    release(kind, scope, holder) {
      const k = at(kind, scope);
      const e = entries.get(k);
      if (e === undefined || e.done || e.holder !== holder) return false;
      entries.delete(k);
      return true;
    },
    charge(owner, window, bound) {
      const k = `${owner}\0${window}`;
      const n = charges.get(k) ?? 0;
      if (!(n < bound)) return false;
      charges.set(k, n + 1);
      return true;
    },
    sweep(now, limit) {
      let n = sweepEntries(now, limit);
      // A window older than the owner's newest is never charged again.
      const newest = new Map<string, number>();
      for (const k of charges.keys()) {
        const i = k.lastIndexOf("\0");
        const o = k.slice(0, i);
        newest.set(o, Math.max(newest.get(o) ?? -Infinity, Number(k.slice(i + 1))));
      }
      for (const k of [...charges.keys()]) {
        if (n >= limit) break;
        const i = k.lastIndexOf("\0");
        if (Number(k.slice(i + 1)) < (newest.get(k.slice(0, i)) as number)) {
          charges.delete(k);
          n++;
        }
      }
      return n;
    },
  };
}

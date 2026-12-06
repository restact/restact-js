// The admission ledger (#248, ADR 0023 section 8): how many verb calls and bytes each root caller holds, and the
// server-wide byte total. Pure counting; nothing here reads a request, a clock of its own or a driver.

export type CallerKey = string & { readonly __callerKey: unique symbol };
export type Limit = { readonly calls: number; readonly bytes: number };
export type AdmissionLimits = {
  readonly maxBytes: number;
  readonly caller: Limit;
  readonly anonymous: Limit;
  /** How long past a tree's deadline its frames may stay counted; the next enter or charge after that releases them. */
  readonly graceMs: number;
  readonly now: () => number;
};
export type Refused = { readonly by: "caller" | "host" };
export type Frame = {
  /** Counts more bytes against the frame; a refusal keeps what it already held. Throws a RangeError unless bytes is a non-negative safe integer. */
  charge(bytes: number): Refused | undefined;
  /** Returns bytes this frame charged and no longer holds; false, and nothing changes, for a dead frame or more than it holds. */
  refund(bytes: number): boolean;
  /** Idempotent: frees the frame's call and bytes once. */
  release(): void;
};
export type Tree = {
  /** Throws a RangeError unless bytes is a non-negative safe integer. */
  enter(bytes: number): Frame | Refused;
};
export type Admission = {
  tree(key: CallerKey | null, deadlineAt: number): Tree;
  usage(key: CallerKey): { calls: number; bytes: number };
  /** The most bytes one frame of this key can ever hold: its share, or the server's total for a key-less tree. */
  capacity(key: CallerKey | null): number;
  totalBytes(): number;
  /** Live key entries, so a test can see the map does not grow with callers. */
  size(): number;
  /** Trees holding a live frame, so a test can see the expiry order does not grow with finished trees. */
  trees(): number;
};

type FrameRec = { tree: TreeRec; bytes: number; live: boolean };
type TreeRec = {
  deadlineAt: number;
  frames: Set<FrameRec>;
  entry: Entry | undefined;
  /** Position in the expiry heap, or -1 while the tree holds no live frame. */
  slot: number;
};
type Entry = { key: CallerKey; calls: number; bytes: number; limit: Limit };

const ANONYMOUS = "a" as CallerKey;

// The key comes only from the verified principal's subject. A "s:" prefix keeps a subject named like the
// anonymous bucket apart from it.
export function callerKey(p: { readonly sub: string | null }, configured: true): CallerKey;
export function callerKey(
  p: { readonly sub: string | null },
  configured: boolean,
): CallerKey | null;
export function callerKey(
  p: { readonly sub: string | null },
  configured: boolean,
): CallerKey | null {
  // With no provider configured there are no callers to tell apart (ADR 0036 R2), so a tree has no key and
  // only the server total counts.
  if (!configured) return null;
  return (p.sub === null ? ANONYMOUS : `s:${p.sub}`) as CallerKey;
}

// A verb owner's webhook account: a "w:" key cannot equal a caller's "s:" or the anonymous "a" key, and it takes a
// caller's share (ADR 0036 section 17).
export function webhookKey(owner: string, configured: boolean): CallerKey | null {
  return configured ? (`w:${owner}` as CallerKey) : null;
}

// Trees holding a live frame, a min-heap on deadline so a sweep touches only the expired ones and stops at the first live one.
function expiryHeap() {
  const a: TreeRec[] = [];
  const put = (t: TreeRec, i: number): void => {
    a[i] = t;
    t.slot = i;
  };
  const up = (start: number): void => {
    const t = a[start] as TreeRec;
    let i = start;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if ((a[p] as TreeRec).deadlineAt <= t.deadlineAt) break;
      put(a[p] as TreeRec, i);
      i = p;
    }
    put(t, i);
  };
  const down = (start: number): void => {
    const t = a[start] as TreeRec;
    let i = start;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= a.length) break;
      if (c + 1 < a.length && (a[c + 1] as TreeRec).deadlineAt < (a[c] as TreeRec).deadlineAt) c++;
      if (t.deadlineAt <= (a[c] as TreeRec).deadlineAt) break;
      put(a[c] as TreeRec, i);
      i = c;
    }
    put(t, i);
  };
  return {
    size: () => a.length,
    peek: (): TreeRec | undefined => a[0],
    add(t: TreeRec): void {
      a.push(t);
      up(a.length - 1);
    },
    remove(t: TreeRec): void {
      const i = t.slot;
      if (i < 0) return;
      t.slot = -1;
      const last = a.pop() as TreeRec;
      if (last === t) return;
      put(last, i);
      up(i);
      down(last.slot);
    },
  };
}

const checkBytes = (bytes: number): void => {
  if (!Number.isSafeInteger(bytes) || bytes < 0)
    throw new RangeError("admission: bytes must be a non-negative safe integer");
};

export function createAdmission(limits: AdmissionLimits): Admission {
  // A NaN or negative grace would hold expired trees forever or release live ones early.
  if (!Number.isSafeInteger(limits.graceMs) || limits.graceMs < 0)
    throw new RangeError("admission: graceMs must be a non-negative safe integer");
  const entries = new Map<CallerKey, Entry>();
  const live = expiryHeap();
  let total = 0;

  const release = (f: FrameRec): void => {
    if (!f.live) return;
    f.live = false;
    const t = f.tree;
    t.frames.delete(f);
    total -= f.bytes;
    if (t.frames.size === 0) live.remove(t);
    const e = t.entry;
    if (!e) return;
    e.calls -= 1;
    e.bytes -= f.bytes;
    if (e.calls === 0 && entries.get(e.key) === e) entries.delete(e.key);
  };
  const expired = (t: TreeRec, now: number): boolean => now > t.deadlineAt + limits.graceMs;

  // A driver that never releases would hold its bytes for good, so every enter and charge first releases every
  // tree past its deadline plus the grace, whatever its key (a null key has no entry to find it by).
  const sweep = (now: number): void => {
    for (let t = live.peek(); t && expired(t, now); t = live.peek())
      for (const f of [...t.frames]) release(f);
  };

  return {
    tree(key, deadlineAt) {
      // A NaN deadline would sort to the heap's root and never expire, stalling every later sweep.
      if (!Number.isFinite(deadlineAt))
        throw new RangeError("admission: deadlineAt must be a finite number");
      const rec: TreeRec = { deadlineAt, frames: new Set(), entry: undefined, slot: -1 };
      return {
        enter(bytes) {
          checkBytes(bytes);
          const now = limits.now();
          sweep(now);
          // An expired tree is dead; refusing by the host fails closed, as no caller limit applies to it.
          if (expired(rec, now)) return { by: "host" };
          let e = key === null ? undefined : entries.get(key);
          const limit = key === ANONYMOUS ? limits.anonymous : limits.caller;
          const used = e ?? { calls: 0, bytes: 0 };
          // A frame over both limits is refused by the caller's, the one it can act on (ADR 0036 R5).
          if (key !== null && (used.calls + 1 > limit.calls || used.bytes + bytes > limit.bytes))
            return { by: "caller" };
          if (total + bytes > limits.maxBytes) return { by: "host" };
          if (key !== null && !e) {
            e = { key, calls: 0, bytes: 0, limit };
            entries.set(key, e);
          }
          if (e) {
            e.calls += 1;
            e.bytes += bytes;
          }
          rec.entry = e;
          total += bytes;
          const f: FrameRec = { tree: rec, bytes, live: true };
          rec.frames.add(f);
          if (rec.slot < 0) live.add(rec);
          return {
            charge(more) {
              checkBytes(more);
              sweep(limits.now());
              // A released or expired frame is dead; refusing by the host fails closed rather than counting for it.
              if (!f.live) return { by: "host" };
              const en = rec.entry;
              // The caller's limit is checked before the server's here too (ADR 0036 R5).
              if (en && en.bytes + more > en.limit.bytes) return { by: "caller" };
              if (total + more > limits.maxBytes) return { by: "host" };
              if (en) en.bytes += more;
              total += more;
              f.bytes += more;
              return undefined;
            },
            refund(back) {
              checkBytes(back);
              if (!f.live || back > f.bytes) return false;
              const en = rec.entry;
              if (en) en.bytes -= back;
              total -= back;
              f.bytes -= back;
              return true;
            },
            release() {
              release(f);
            },
          };
        },
      };
    },
    usage(key) {
      const e = entries.get(key);
      return { calls: e?.calls ?? 0, bytes: e?.bytes ?? 0 };
    },
    capacity: (key) =>
      Math.min(
        limits.maxBytes,
        key === null ? Infinity : key === ANONYMOUS ? limits.anonymous.bytes : limits.caller.bytes,
      ),
    totalBytes: () => total,
    size: () => entries.size,
    trees: () => live.size(),
  };
}

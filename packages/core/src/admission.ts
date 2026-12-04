// The admission ledger (#248, ADR 0023 section 8): how many verb calls and bytes each root caller holds, and the
// server-wide byte total. Pure counting; nothing here reads a request, a clock of its own or a driver.

export type CallerKey = string & { readonly __callerKey: unique symbol };
export type Limit = { readonly calls: number; readonly bytes: number };
export type AdmissionLimits = {
  readonly maxBytes: number;
  readonly caller: Limit;
  readonly anonymous: Limit;
  /** How long past a tree's deadline its frames may stay counted before the next enter on the key releases them. */
  readonly graceMs: number;
  readonly now: () => number;
};
export type Refused = { readonly by: "caller" | "host" };
export type Frame = {
  /** Counts more bytes against the frame; a refusal keeps what it already held. */
  charge(bytes: number): Refused | undefined;
  /** Idempotent: frees the frame's call and bytes once. */
  release(): void;
};
export type Tree = {
  enter(bytes: number): Frame | Refused;
  /** Notes that the root settled. It frees nothing: a callee still running keeps its frame counted. */
  rootDone(): void;
};
export type Admission = {
  tree(key: CallerKey | null, deadlineAt: number): Tree;
  usage(key: CallerKey): { calls: number; bytes: number };
  totalBytes(): number;
  /** Live key entries, so a test can see the map does not grow with callers. */
  size(): number;
};

type FrameRec = { tree: TreeRec; bytes: number; live: boolean };
type TreeRec = { deadlineAt: number; frames: Set<FrameRec>; entry: Entry | undefined };
type Entry = { calls: number; bytes: number; trees: Set<TreeRec>; limit: Limit };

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
  // Open: an open question on #248 (choice 2): with no provider configured there are no callers to tell
  // apart, so the smallest behaviour is no per-caller key, leaving only the server total.
  if (!configured) return null;
  return (p.sub === null ? ANONYMOUS : `s:${p.sub}`) as CallerKey;
}

export function createAdmission(limits: AdmissionLimits): Admission {
  const entries = new Map<CallerKey, Entry>();
  let total = 0;

  const release = (f: FrameRec): void => {
    if (!f.live) return;
    f.live = false;
    const t = f.tree;
    t.frames.delete(f);
    total -= f.bytes;
    const e = t.entry;
    if (!e) return;
    e.calls -= 1;
    e.bytes -= f.bytes;
    if (t.frames.size === 0) e.trees.delete(t);
  };
  const drop = (key: CallerKey, e: Entry): void => {
    if (e.calls === 0 && entries.get(key) === e) entries.delete(key);
  };

  // Lazy backstop for a driver that never releases: only the next enter on the same key pays for it.
  const sweep = (key: CallerKey, e: Entry): void => {
    const now = limits.now();
    for (const t of [...e.trees]) {
      if (now > t.deadlineAt + limits.graceMs) for (const f of [...t.frames]) release(f);
    }
    drop(key, e);
  };

  return {
    tree(key, deadlineAt) {
      const rec: TreeRec = { deadlineAt, frames: new Set(), entry: undefined };
      return {
        enter(bytes) {
          let e: Entry | undefined;
          if (key !== null) {
            e = entries.get(key);
            if (e) sweep(key, e);
            e = entries.get(key);
          }
          const limit = key === ANONYMOUS ? limits.anonymous : limits.caller;
          const used = e ?? { calls: 0, bytes: 0 };
          // Open: an open question on #248 (choice 5): when both limits are exceeded this returns the caller's.
          if (key !== null && (used.calls + 1 > limit.calls || used.bytes + bytes > limit.bytes))
            return { by: "caller" };
          if (total + bytes > limits.maxBytes) return { by: "host" };
          if (key !== null && !e) {
            e = { calls: 0, bytes: 0, trees: new Set(), limit };
            entries.set(key, e);
          }
          if (e) {
            e.calls += 1;
            e.bytes += bytes;
            e.trees.add(rec);
          }
          rec.entry = e;
          total += bytes;
          const f: FrameRec = { tree: rec, bytes, live: true };
          rec.frames.add(f);
          return {
            charge(more) {
              if (!f.live) return undefined;
              const en = rec.entry;
              if (en && en.bytes + more > en.limit.bytes) return { by: "caller" };
              if (total + more > limits.maxBytes) return { by: "host" };
              if (en) en.bytes += more;
              total += more;
              f.bytes += more;
              return undefined;
            },
            release() {
              release(f);
              if (key !== null && rec.entry) drop(key, rec.entry);
            },
          };
        },
        rootDone() {},
      };
    },
    usage(key) {
      const e = entries.get(key);
      return { calls: e?.calls ?? 0, bytes: e?.bytes ?? 0 };
    },
    totalBytes: () => total,
    size: () => entries.size,
  };
}

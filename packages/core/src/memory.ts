import { copyTree, isTree } from "./copy.ts";
import type {
  Access,
  ArtifactStore,
  ObjectStore,
  Stored,
  VerbHeader,
  VerbRecord,
  VerbStore,
} from "./types.ts";
import { jsonBytes } from "./utf8.ts";

// How many segments of a pattern the trie indexes; see the trie below.
const TRIE_DEPTH = 8;
// How many of an object's ancestor paths index it; see `under` below.
const INDEX_DEPTH = 8;

// Compiled artifacts are rebuilt on a miss, so the cache may drop them; this bounds what an unbounded run of deploys
// can pin.
const DEFAULT_MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

// The first `n` of `keys` after the cursor, in `order`. It sorts at most `room` keys at a time, keeps n of them and passes
// over a later key that comes after the n-th, so a small page of many keys is no sort of them all. Keys often arrive in
// order or in the opposite one, and starting at the nearer end passes over the most.
function firstAfter(
  keys: string[],
  after: string | undefined,
  n: number,
  order: (a: string, b: string) => number,
): string[] {
  if (keys.length > 1 && order(keys[0] as string, keys.at(-1) as string) > 0) keys.reverse();
  const room = Math.max(4 * n, 1024);
  const held: string[] = [];
  let last: string | undefined;
  for (const k of keys) {
    if (after !== undefined && order(k, after) <= 0) continue;
    if (last !== undefined && order(k, last) > 0) continue;
    held.push(k);
    if (held.length < room) continue;
    held.sort(order);
    held.length = n;
    last = held[n - 1];
  }
  return held.sort(order).slice(0, n);
}

// Code-point order, which is UTF-8 byte order; the default sort and `<` compare UTF-16 code units.
const byCodePoint = (a: string, b: string) => {
  const x = a[Symbol.iterator]();
  const y = b[Symbol.iterator]();
  for (;;) {
    const p = x.next();
    const q = y.next();
    if (p.done || q.done) return p.done === q.done ? 0 : p.done ? -1 : 1;
    const d = (p.value.codePointAt(0) as number) - (q.value.codePointAt(0) as number);
    if (d !== 0) return d;
  }
};

// What each owner holds, a count and a size; an owner back at nothing is dropped.
function tally() {
  const held = new Map<string | null, { n: number; bytes: number }>();
  const move = (owner: string | null, n: number, bytes: number) => {
    const f = held.get(owner) ?? { n: 0, bytes: 0 };
    f.n += n;
    f.bytes += bytes;
    if (f.n === 0 && f.bytes === 0) held.delete(owner);
    else held.set(owner, f);
  };
  return { held, move };
}

// Every call checks and writes in one synchronous step on one thread, so the conditional write is
// atomic without a lock. Values are cloned on the way in and out so a caller cannot edit a stored one: structuredClone
// on every write, and on a read copyTree where the stored record is plain data.
export function memoryStore(opts: { maxArtifactBytes?: number } = {}): {
  objects: ObjectStore;
  verbs: VerbStore;
  artifacts: ArtifactStore;
} {
  const maxArtifactBytes = opts.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  if (!Number.isSafeInteger(maxArtifactBytes) || maxArtifactBytes < 1)
    throw new TypeError("memoryStore: maxArtifactBytes must be a positive integer");
  let counter = 0;
  const nextVersion = () => `v${++counter}`;

  const objs = new Map<string, Stored>();
  // The stored records, of objects and verbs, that copyTree copies as structuredClone would.
  const trees = new WeakSet<object>();
  // `v` is `record` or a part of it.
  const copyOf = <T>(record: object, v: T): T =>
    trees.has(record) ? copyTree(v) : structuredClone(v);
  // The keys below each ancestor path, so a read below a path does not pass over the whole store. A key is held under
  // its first INDEX_DEPTH ancestors only: whoever may write must not be able to make one object cost a set per segment
  // of a long path. A set keeps the order of `objs`, and an empty one is dropped.
  const under = new Map<string, Set<string>>();
  const ancestors = (path: string) => {
    const out: string[] = [];
    for (let at = path.indexOf("/", 1); at > 0 && out.length < INDEX_DEPTH; ) {
      out.push(path.slice(0, at));
      at = path.indexOf("/", at + 1);
    }
    return out;
  };
  const index = (path: string) => {
    for (const a of ancestors(path)) {
      const keys = under.get(a);
      if (keys) keys.add(path);
      else under.set(a, new Set([path]));
    }
  };
  const unindex = (path: string) => {
    for (const a of ancestors(path)) {
      const keys = under.get(a);
      keys?.delete(path);
      if (keys?.size === 0) under.delete(a);
    }
  };
  // The keys that start with `path/`. A path past the indexed depth reads the set of its deepest indexed ancestor.
  function* below(path: string): Generator<string> {
    const prefix = `${path}/`;
    const at = ancestors(prefix).at(-1);
    for (const k of at === undefined ? objs.keys() : (under.get(at) ?? []))
      if (k.startsWith(prefix)) yield k;
  }
  // Each owner's figures, moved in the same synchronous step as the write (ADR 0033). The core's own /@shared records
  // have no owner to charge, so an ownerless one stays out of the tally.
  const { held, move } = tally();
  const shared = (path: string, owner: string | null) =>
    owner === null && (path === "/@shared" || path.startsWith("/@shared/"));
  const sizeOf = (o: Stored | Omit<Stored, "version">) => jsonBytes(o.members);
  // deleteObject and deleteBound share it, so neither goes through a public member a host could replace.
  const dropObject = (path: string, ifVersion: string): boolean => {
    const was = objs.get(path);
    if (was?.version !== ifVersion) return false;
    if (!shared(path, was.owner)) move(was.owner, -1, -sizeOf(was));
    unindex(path);
    return objs.delete(path);
  };
  const objects: ObjectStore = {
    sync: true,
    consistency: "conditional",
    atomicConditional: true,
    getObject: (path) => {
      const o = objs.get(path);
      return o && copyOf(o, o);
    },
    getAccess: (path): Access | undefined => {
      const o = objs.get(path);
      if (!o) return undefined;
      const { owner, policy, version } = o;
      return copyOf(o, policy === undefined ? { owner, version } : { owner, policy, version });
    },
    putObject: (path, next, ifVersion) => {
      const was = objs.get(path);
      if ((was?.version ?? null) !== ifVersion) return false;
      const version = nextVersion();
      if (was && !shared(path, was.owner)) move(was.owner, -1, -sizeOf(was));
      const stored = { ...structuredClone(next), version };
      if (isTree(stored)) trees.add(stored);
      objs.set(path, stored);
      if (!was) index(path);
      if (!shared(path, next.owner)) move(next.owner, 1, sizeOf(next));
      return version;
    },
    deleteObject: dropObject,
    usage: (owner) => {
      const f = held.get(owner);
      return { objects: f?.n ?? 0, bytes: f?.bytes ?? 0 };
    },
    scanDescending: true,
    // Each call reads every key below the prefix; an index in order would cost each write and each prefix its memory.
    // Malformed input throws as store-sql's scan does.
    scan: (prefix, after, limit, o) => {
      for (const [v, what] of [
        [prefix, "scan prefix"],
        [after, "scan after"],
      ] as const) {
        if (v !== undefined && /[\0\p{Surrogate}]/u.test(v))
          throw new TypeError(`memoryStore: ${what} holds U+0000 or ill-formed text`);
      }
      if (!prefix.startsWith("/") || !prefix.endsWith("/"))
        throw new TypeError('memoryStore: scan prefix must start and end with "/"');
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new TypeError("memoryStore: limit must be a positive safe integer");
      const order =
        o?.descending === true ? (a: string, b: string) => byCodePoint(b, a) : byCodePoint;
      // One more than the page, for `more`.
      const keys = firstAfter([...below(prefix.slice(0, -1))], after, limit + 1, order);
      return {
        items: keys.slice(0, limit).map((k) => {
          const o = objs.get(k) as Stored;
          return { path: k, object: copyOf(o, o) };
        }),
        more: keys.length > limit,
      };
    },
    foreignBelow: (path, owner, limit) => {
      let read = 0;
      for (const k of below(path)) {
        if (objs.get(k)?.owner !== owner) return "found";
        if (++read > limit) return "bound";
      }
      return "none";
    },
    children: (path) => ({
      items: [...below(path)].filter((k) => !k.includes("/", path.length + 1)).sort(),
    }),
  };

  const recs = new Map<string, VerbRecord>();
  const { held: verbHeld, move: moveVerb } = tally();
  const key = (pattern: string, name: string) => `${pattern}\0${name}`;
  const headerOf = (r: VerbRecord): VerbHeader => {
    const { lang: _l, code: _c, artifactHashes: _a, ...header } = r;
    return copyOf(r, header);
  };

  // A segment trie of the patterns beside the record map, so a lookup costs the nodes along the path and not the
  // catalog. Maps, not objects, because a segment such as "__proto__" is data. Empty nodes are pruned on delete.
  // The trie is at most TRIE_DEPTH deep: whoever may deploy must not be able to make a lookup cost more than its
  // share. A deeper pattern sits at its depth-TRIE_DEPTH node, in `deep`, and is matched segment by segment.
  type Node = {
    kids: Map<string, Node>;
    recs: Map<string, VerbRecord>;
    deep?: Map<string, Map<string, VerbRecord>>;
  };
  const node = (): Node => ({ kids: new Map(), recs: new Map() });
  const root = node();
  const segsOf = (p: string) => (p === "" ? [] : p.split("/"));
  const insert = (rec: VerbRecord) => {
    const segs = segsOf(rec.pattern);
    let n = root;
    for (const s of segs.slice(0, TRIE_DEPTH)) {
      let k = n.kids.get(s);
      if (!k) {
        k = node();
        n.kids.set(s, k);
      }
      n = k;
    }
    if (segs.length <= TRIE_DEPTH) n.recs.set(rec.name, rec);
    else {
      n.deep ??= new Map();
      let byPattern = n.deep.get(rec.name);
      if (!byPattern) {
        byPattern = new Map();
        n.deep.set(rec.name, byPattern);
      }
      byPattern.set(rec.pattern, rec);
    }
  };
  const remove = (pattern: string, name: string) => {
    const segs = segsOf(pattern);
    const chain: [Node, string][] = [];
    let n = root;
    for (const s of segs.slice(0, TRIE_DEPTH)) {
      const k = n.kids.get(s);
      if (!k) return;
      chain.push([n, s]);
      n = k;
    }
    if (segs.length <= TRIE_DEPTH) n.recs.delete(name);
    else {
      const byPattern = n.deep?.get(name);
      byPattern?.delete(pattern);
      if (byPattern?.size === 0) n.deep?.delete(name);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const [parent, s] = chain[i] as [Node, string];
      const child = parent.kids.get(s) as Node;
      if (child.recs.size > 0 || child.kids.size > 0 || (child.deep?.size ?? 0) > 0) break;
      parent.kids.delete(s);
    }
  };
  // Whether a pattern deeper than TRIE_DEPTH matches the path: the first TRIE_DEPTH segments were matched by the walk,
  // the rest are compared here and the first mismatch ends it.
  const deepMatches = (pattern: string, path: readonly string[]) => {
    let at = 0;
    for (let i = 0; i < TRIE_DEPTH; i++) at = pattern.indexOf("/", at) + 1;
    for (let i = TRIE_DEPTH; at <= pattern.length; i++) {
      if (i >= path.length) return false;
      const end = pattern.indexOf("/", at);
      const stop = end < 0 ? pattern.length : end;
      if (stop - at !== 4 || !pattern.startsWith("{id}", at)) {
        if (path[i] !== pattern.slice(at, stop)) return false;
      }
      at = stop + 1;
    }
    return true;
  };
  // The headers anchored at `path`: the patterns `path` and `path/{id}...` (ADR 0027 section 3), found through the
  // anchor node's own records and the whole subtree of its {id} child.
  const anchoredAt = (path: string): VerbHeader[] => {
    const out: VerbHeader[] = [];
    const segs = segsOf(path);
    let n: Node | undefined = root;
    for (const s of segs.slice(0, TRIE_DEPTH)) {
      n = n.kids.get(s);
      if (!n) return out;
    }
    const prefix = `${path}/{id}`;
    const mine = (p: string) => p === path || p === prefix || p.startsWith(`${prefix}/`);
    const sub = (m: Node) => {
      for (const r of m.recs.values()) out.push(headerOf(r));
      for (const byPattern of m.deep?.values() ?? [])
        for (const r of byPattern.values()) out.push(headerOf(r));
      for (const c of m.kids.values()) sub(c);
    };
    if (segs.length <= TRIE_DEPTH) {
      for (const r of n.recs.values()) out.push(headerOf(r));
      const wild = n.kids.get("{id}");
      if (wild) sub(wild);
    }
    // Patterns deeper than the trie sit in `deep` at the depth-TRIE_DEPTH node, which is `n` when the path reaches it.
    if (segs.length >= TRIE_DEPTH) {
      for (const byPattern of n.deep?.values() ?? [])
        for (const r of byPattern.values()) if (mine(r.pattern)) out.push(headerOf(r));
    }
    return out;
  };
  // The one write path: putBound goes through it, never through the public member a host could replace.
  const putRec = (rec: Omit<VerbRecord, "version">, ifVersion: string | null): string | false => {
    const k = key(rec.pattern, rec.name);
    if ((recs.get(k)?.version ?? null) !== ifVersion) return false;
    const version = nextVersion();
    const was = recs.get(k);
    if (was) moveVerb(was.owner, -1, -was.code.length);
    moveVerb(rec.owner, 1, rec.code.length);
    const rest = structuredClone({ ...rec, code: undefined });
    const stored: VerbRecord = { ...rest, code: new Uint8Array(rec.code), version };
    if (isTree(rest)) trees.add(stored);
    recs.set(k, stored);
    insert(stored);
    return version;
  };
  const dropRec = (pattern: string, name: string) => {
    const was = recs.get(key(pattern, name)) as VerbRecord;
    moveVerb(was.owner, -1, -was.code.length);
    remove(pattern, name);
    return recs.delete(key(pattern, name));
  };
  const verbs: VerbStore = {
    sync: true,
    atomicConditional: true,
    anchors: objects,
    putBound: (rec, ifVersion, anchor) => {
      const o = objs.get(anchor.path);
      const k = key(rec.pattern, rec.name);
      if (!o || o.version !== anchor.version) return false;
      if ((recs.get(k)?.version ?? null) !== ifVersion) return false;
      const version = putRec(rec, ifVersion);
      if (version === false) return false;
      o.version = nextVersion();
      return version;
    },
    deleteBound: ({ path, version }) => {
      if (!dropObject(path, version)) return false;
      const at = path.replace(/^\//, "");
      if (!segsOf(at).includes("{id}")) for (const h of anchoredAt(at)) dropRec(h.pattern, h.name);
      return true;
    },
    anchored: (path) => {
      // Pattern form: a leading slash is a caller bug. A literal {id} segment names no object, so nothing anchors there.
      if (path.startsWith("/"))
        throw new TypeError("anchored: path takes the pattern form, no leading slash");
      if (segsOf(path).includes("{id}")) return { items: [] };
      const items = anchoredAt(path).sort((a, b) =>
        key(a.pattern, a.name) < key(b.pattern, b.name) ? -1 : 1,
      );
      return { items };
    },
    list: (verb) => ({
      items: [...recs.values()].filter((r) => verb === undefined || r.name === verb).map(headerOf),
    }),
    candidates: (path, name) => {
      const out: VerbHeader[] = [];
      const segs = segsOf(path);
      const take = (n: Node) => {
        if (name === undefined) for (const r of n.recs.values()) out.push(headerOf(r));
        else {
          const r = n.recs.get(name);
          if (r) out.push(headerOf(r));
        }
        if (!n.deep) return;
        for (const byPattern of name === undefined ? n.deep.values() : [n.deep.get(name)]) {
          for (const r of byPattern?.values() ?? [])
            if (deepMatches(r.pattern, segs)) out.push(headerOf(r));
        }
      };
      let frontier: Node[] = [root];
      take(root);
      for (const s of segs.slice(0, TRIE_DEPTH)) {
        const next: Node[] = [];
        for (const n of frontier) {
          const lit = n.kids.get(s);
          if (lit) next.push(lit);
          // A path segment that is itself "{id}" reaches the same child once.
          if (s !== "{id}") {
            const wild = n.kids.get("{id}");
            if (wild) next.push(wild);
          }
        }
        if (next.length === 0) break;
        for (const n of next) take(n);
        frontier = next;
      }
      return out;
    },
    get: (pattern, name) => {
      const r = recs.get(key(pattern, name));
      // A fresh array: structuredClone would carry a pooled Buffer's whole backing store.
      return r && { ...copyOf(r, { ...r, code: undefined }), code: new Uint8Array(r.code) };
    },
    put: putRec,
    delete: (pattern, name, ifVersion) => {
      const k = key(pattern, name);
      if (recs.get(k)?.version !== ifVersion) return false;
      return dropRec(pattern, name);
    },
    usage: (owner) => {
      const f = verbHeld.get(owner);
      return { verbs: f?.n ?? 0, bytes: f?.bytes ?? 0 };
    },
  };

  const blobs = new Map<string, Uint8Array>();
  let blobBytes = 0;
  const artifacts: ArtifactStore = {
    sync: true,
    get: (k) => {
      const b = blobs.get(k);
      if (!b) return undefined;
      // Map order is recency: a hit moves the key to the back, eviction takes from the front.
      blobs.delete(k);
      blobs.set(k, b);
      return new Uint8Array(b);
    },
    put: (k, bytes) => {
      const old = blobs.get(k);
      if (old) {
        blobs.delete(k);
        blobBytes -= old.byteLength;
      }
      if (bytes.byteLength > maxArtifactBytes) return;
      blobs.set(k, new Uint8Array(bytes));
      blobBytes += bytes.byteLength;
      for (const [oldest, b] of blobs) {
        if (blobBytes <= maxArtifactBytes) break;
        blobs.delete(oldest);
        blobBytes -= b.byteLength;
      }
    },
  };

  return { objects, verbs, artifacts };
}

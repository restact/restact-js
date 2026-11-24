import type {
  Access,
  ArtifactStore,
  ObjectStore,
  Page,
  Stored,
  VerbHeader,
  VerbRecord,
  VerbStore,
} from "./types.ts";

// The in-memory verb store answers every read with a value.
type MemoryVerbs = Omit<VerbStore, "list" | "candidates"> & {
  list(verb?: string): Page<VerbHeader>;
  candidates(path: string, name?: string): VerbHeader[];
};

// Every call checks and writes in one synchronous step on one thread, so the conditional write is
// atomic without a lock. Values are cloned on the way in and out so a caller cannot edit a stored one.
export function memoryStore(): {
  objects: ObjectStore;
  verbs: MemoryVerbs;
  artifacts: ArtifactStore;
} {
  let counter = 0;
  const nextVersion = () => `v${++counter}`;

  const objs = new Map<string, Stored>();
  const objects: ObjectStore = {
    sync: true,
    consistency: "conditional",
    atomicConditional: true,
    getObject: (path) => {
      const o = objs.get(path);
      return o && structuredClone(o);
    },
    getAccess: (path): Access | undefined => {
      const o = objs.get(path);
      if (!o) return undefined;
      const { owner, policy, version } = o;
      return structuredClone(
        policy === undefined ? { owner, version } : { owner, policy, version },
      );
    },
    putObject: (path, next, ifVersion) => {
      if ((objs.get(path)?.version ?? null) !== ifVersion) return false;
      const version = nextVersion();
      objs.set(path, { ...structuredClone(next), version });
      return version;
    },
    deleteObject: (path, ifVersion) => {
      if (objs.get(path)?.version !== ifVersion) return false;
      return objs.delete(path);
    },
    // A scan of every key; fine for the in-memory store.
    children: (path) => ({
      items: [...objs.keys()]
        .filter((k) => k.startsWith(`${path}/`) && !k.includes("/", path.length + 1))
        .sort(),
    }),
  };

  const recs = new Map<string, VerbRecord>();
  const key = (pattern: string, name: string) => `${pattern}\0${name}`;
  const headerOf = ({
    lang: _l,
    code: _c,
    artifactSha256: _a,
    runnerPin: _p,
    ...header
  }: VerbRecord): VerbHeader => structuredClone(header);

  // A segment trie of the patterns beside the record map, so a lookup costs the nodes along the path and not the
  // catalog. Maps, not objects, because a segment such as "__proto__" is data. Empty nodes are pruned on delete.
  type Node = { kids: Map<string, Node>; recs: Map<string, VerbRecord> };
  const node = (): Node => ({ kids: new Map(), recs: new Map() });
  const root = node();
  const segsOf = (p: string) => (p === "" ? [] : p.split("/"));
  const insert = (rec: VerbRecord) => {
    let n = root;
    for (const s of segsOf(rec.pattern)) {
      let k = n.kids.get(s);
      if (!k) {
        k = node();
        n.kids.set(s, k);
      }
      n = k;
    }
    n.recs.set(rec.name, rec);
  };
  const remove = (pattern: string, name: string) => {
    const chain: [Node, string][] = [];
    let n = root;
    for (const s of segsOf(pattern)) {
      const k = n.kids.get(s);
      if (!k) return;
      chain.push([n, s]);
      n = k;
    }
    n.recs.delete(name);
    for (let i = chain.length - 1; i >= 0; i--) {
      const [parent, s] = chain[i] as [Node, string];
      const child = parent.kids.get(s) as Node;
      if (child.recs.size > 0 || child.kids.size > 0) break;
      parent.kids.delete(s);
    }
  };
  const verbs: MemoryVerbs = {
    sync: true,
    atomicConditional: true,
    list: (verb) => ({
      items: [...recs.values()].filter((r) => verb === undefined || r.name === verb).map(headerOf),
    }),
    candidates: (path, name) => {
      const out: VerbHeader[] = [];
      const take = (n: Node) => {
        if (name === undefined) for (const r of n.recs.values()) out.push(headerOf(r));
        else {
          const r = n.recs.get(name);
          if (r) out.push(headerOf(r));
        }
      };
      let frontier: Node[] = [root];
      take(root);
      for (const s of segsOf(path)) {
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
      return r && { ...structuredClone({ ...r, code: undefined }), code: new Uint8Array(r.code) };
    },
    put: (rec, ifVersion) => {
      const k = key(rec.pattern, rec.name);
      if ((recs.get(k)?.version ?? null) !== ifVersion) return false;
      const version = nextVersion();
      const stored: VerbRecord = {
        ...structuredClone({ ...rec, code: undefined }),
        code: new Uint8Array(rec.code),
        version,
      };
      recs.set(k, stored);
      insert(stored);
      return version;
    },
    delete: (pattern, name, ifVersion) => {
      const k = key(pattern, name);
      if (recs.get(k)?.version !== ifVersion) return false;
      remove(pattern, name);
      return recs.delete(k);
    },
  };

  const blobs = new Map<string, Uint8Array>();
  const artifacts: ArtifactStore = {
    sync: true,
    get: (k) => ((b) => b && new Uint8Array(b))(blobs.get(k)),
    put: (k, bytes) => {
      blobs.set(k, new Uint8Array(bytes));
    },
  };

  return { objects, verbs, artifacts };
}

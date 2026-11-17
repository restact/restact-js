import type {
  Access,
  ArtifactStore,
  ObjectStore,
  Stored,
  VerbHeader,
  VerbRecord,
  VerbStore,
} from "./types.ts";

// Every call checks and writes in one synchronous step on one thread, so the conditional write is
// atomic without a lock. Values are cloned on the way in and out so a caller cannot edit a stored one.
export function memoryStore(): {
  objects: ObjectStore;
  verbs: VerbStore;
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
  const verbs: VerbStore = {
    sync: true,
    atomicConditional: true,
    list: (verb) => ({
      items: [...recs.values()]
        .filter((r) => verb === undefined || r.name === verb)
        .map(
          ({ lang: _l, code: _c, artifactSha256: _a, runnerPin: _p, ...header }): VerbHeader =>
            structuredClone(header),
        ),
    }),
    get: (pattern, name) => {
      const r = recs.get(key(pattern, name));
      // A fresh array: structuredClone would carry a pooled Buffer's whole backing store.
      return r && { ...structuredClone({ ...r, code: undefined }), code: new Uint8Array(r.code) };
    },
    put: (rec, ifVersion) => {
      const k = key(rec.pattern, rec.name);
      if ((recs.get(k)?.version ?? null) !== ifVersion) return false;
      const version = nextVersion();
      recs.set(k, {
        ...structuredClone({ ...rec, code: undefined }),
        code: new Uint8Array(rec.code),
        version,
      });
      return version;
    },
    delete: (pattern, name, ifVersion) => {
      const k = key(pattern, name);
      if (recs.get(k)?.version !== ifVersion) return false;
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

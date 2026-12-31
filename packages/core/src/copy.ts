// memoryStore's copy of plain JSON-shaped records, several times cheaper than structuredClone. Only what isTree
// accepts is copied by hand; anything else stays with structuredClone.

// Containers; it also bounds the recursion here and in copyTree.
const MAX_TREE_DEPTH = 128;

// Whether `v` is primitives, plain objects and dense arrays, with no container reached twice.
export function isTree(v: unknown): boolean {
  const seen = new Set<object>();
  const walk = (x: unknown, depth: number): boolean => {
    if (typeof x !== "object" || x === null) {
      return typeof x !== "function" && typeof x !== "symbol";
    }
    if (depth >= MAX_TREE_DEPTH || seen.has(x)) return false;
    seen.add(x);
    const array = Array.isArray(x);
    if (Object.getPrototypeOf(x) !== (array ? Array.prototype : Object.prototype)) return false;
    const keys = Object.keys(x);
    // Index keys come first and in order, so this also refuses a hole made up for by a named property.
    if (array && (keys.length !== x.length || (x.length > 0 && keys.at(-1) !== `${x.length - 1}`)))
      return false;
    return keys.every((k) => walk((x as Record<string, unknown>)[k], depth + 1));
  };
  return walk(v, 0);
}

// A copy of a value isTree accepts. Spread defines own properties, `__proto__` included, and Object.keys leaves out
// anything enumerable on Object.prototype.
export function copyTree<T>(v: T): T {
  if (typeof v !== "object" || v === null) return v;
  if (Array.isArray(v)) {
    const items: unknown[] = v.slice();
    for (let i = 0; i < items.length; i++) {
      const x = items[i];
      if (typeof x === "object" && x !== null) items[i] = copyTree(x);
    }
    return items as T;
  }
  const out = { ...v } as Record<string, unknown>;
  for (const k of Object.keys(out)) {
    const x = out[k];
    if (typeof x === "object" && x !== null) out[k] = copyTree(x);
  }
  return out as T;
}

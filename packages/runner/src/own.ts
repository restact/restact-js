// Reads of objects a caller, an embedder or an executor supplies. A leaf with no imports.

export const isObj = (v: unknown): v is object =>
  typeof v === "object" && v !== null && !Array.isArray(v);
// An own data property's value only: an inherited or missing property, or an accessor, reads as undefined, and no
// getter ever runs.
export const own = (o: object, k: string): unknown => {
  const d = Object.getOwnPropertyDescriptor(o, k);
  return d && "value" in d ? d.value : undefined;
};

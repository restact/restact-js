// Reads of objects a caller, an embedder or an executor supplies. A leaf with no imports.

export const isObj = (v: unknown): v is object =>
  typeof v === "object" && v !== null && !Array.isArray(v);
// An own data property's value only: an inherited or missing property, or an accessor, reads as undefined, and no
// getter ever runs.
export const own = (o: object, k: string): unknown => {
  const d = Object.getOwnPropertyDescriptor(o, k);
  return d && Object.hasOwn(d, "value") ? d.value : undefined;
};
// An import lookup: only an own data property counts, and it is then read by plain access, so that a Proxy's
// `get` trap decides what is called. Taking the descriptor's value would skip a guard the trap adds.
export const member = (o: object, k: string): unknown => {
  const d = Object.getOwnPropertyDescriptor(o, k);
  return d && Object.hasOwn(d, "value") ? (o as Record<string, unknown>)[k] : undefined;
};

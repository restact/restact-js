// Reads of objects a caller, an embedder or an executor supplies. A leaf with no imports.

export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// All three ownership checks can trigger a Proxy's getOwnPropertyDescriptor trap.
// Direct access also runs an own getter or a Proxy's get trap.
export const readOwnDirect = (o: object, k: string): unknown =>
  Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined;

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

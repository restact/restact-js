// The helpers the contract cases call `usage` through, and the byte measure they hold a store to (ADR 0033, #166).
import type { ObjectStore, VerbStore } from "../index.ts";

// The method as a bound function, or undefined on a store without it (its cases then return early).
export function objectUsage(s: ObjectStore) {
  const f = s.usage;
  return f === undefined ? undefined : async (o: string | null) => await f.call(s, o);
}
export function verbUsage(s: VerbStore) {
  const f = s.usage;
  return f === undefined ? undefined : async (o: string | null) => await f.call(s, o);
}

// The measure of `maxObjectBytes`: UTF-8 bytes of JSON.stringify(members) (ADR 0033 section 11).
export const objectBytes = (members: Record<string, unknown>) =>
  new TextEncoder().encode(JSON.stringify(members)).length;

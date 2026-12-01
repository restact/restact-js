// The shape of the optional `usage` method (ADR 0033, #166) as the contract cases call it, and the byte measure they hold
// a store to. Every assumption the cases make about the method lives in this file.
import type { ObjectStore, VerbStore } from "../index.ts";

type Opts = { signal?: AbortSignal };
type Maybe<T> = T | Promise<T>;
export type ObjectUsage = { objects: number; bytes: number };
export type VerbUsage = { verbs: number; bytes: number };

type WithUsage<S, U> = S & { usage?(owner: string | null, opts?: Opts): Maybe<U> };

// The method as a bound function, or undefined on a store without it (its cases then return early).
export function objectUsage(s: ObjectStore) {
  const f = (s as WithUsage<ObjectStore, ObjectUsage>).usage;
  return f === undefined ? undefined : async (o: string | null) => await f.call(s, o);
}
export function verbUsage(s: VerbStore) {
  const f = (s as WithUsage<VerbStore, VerbUsage>).usage;
  return f === undefined ? undefined : async (o: string | null) => await f.call(s, o);
}

// The measure of `maxObjectBytes`: UTF-8 bytes of JSON.stringify(members) (ADR 0033 section 11).
export const objectBytes = (members: Record<string, unknown>) =>
  new TextEncoder().encode(JSON.stringify(members)).length;

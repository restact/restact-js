// ADR 0033: the per-owner caps. The option's check and the refusal's body live here; the reads of an owner's usage sit
// beside the stores' other calls (objects.ts, verbs.ts) because they need the request deadline and its failure answer.
import { isPlain } from "./grants.ts";
import { problem } from "./problem.ts";
import type { ObjectStore, VerbStore } from "./types.ts";

export type Dim = "objects" | "objectBytes" | "verbs" | "verbBytes";
export type Quota = Readonly<Partial<Record<Dim, number>>>;

const DIMS: readonly Dim[] = ["objects", "objectBytes", "verbs", "verbBytes"];

// One fixed sentence per dimension that says what frees room, with no figure, cap or owner: a write-grantee refused on
// someone else's object must not read that owner's numbers. The sentences are told apart by their first words.
const DETAIL: Record<Dim, string> = {
  objects:
    "the owner's object quota is full; stored objects do not expire, so only deleting objects frees room",
  objectBytes:
    "the owner's object storage quota is full; stored data does not expire, so only deleting or shrinking objects frees room",
  verbs:
    "the owner's verb quota is full; deployed verbs do not expire, so only deleting verbs frees room",
  verbBytes:
    "the owner's verb code quota is full; deployed code does not expire, so only deleting verbs or deploying smaller code frees room",
};

// The option, read once into a frozen copy so a getter or a Proxy cannot answer differently later. A misspelled member
// throws rather than leaving a cap off, and a cap needs the usage method on every store the core writes to.
export function checkOwnerQuota(
  raw: unknown,
  stores: {
    objects: ObjectStore;
    objectsWritable: boolean;
    verbs: VerbStore;
    verbsWritable: boolean;
  },
): Quota {
  if (raw === undefined) return Object.freeze({});
  if (!isPlain(raw)) throw new TypeError("createCore: ownerQuota must be a plain object");
  const src = raw as Record<string, unknown>;
  for (const key of Reflect.ownKeys(src)) {
    if (typeof key !== "string" || !(DIMS as readonly string[]).includes(key)) {
      throw new TypeError(
        `createCore: ownerQuota.${String(key)} is not a cap; the members are objects, objectBytes, verbs and verbBytes`,
      );
    }
  }
  const out: Partial<Record<Dim, number>> = {};
  for (const dim of DIMS) {
    const v = src[dim];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      throw new TypeError(
        `createCore: ownerQuota.${dim} must be an integer from 0 to ${Number.MAX_SAFE_INTEGER}`,
      );
    }
    out[dim] = v;
  }
  // A store served read-only is never written to, so it needs no usage.
  const first = (dims: readonly Dim[]) => dims.find((d) => out[d] !== undefined);
  const objectCap = first(["objects", "objectBytes"]);
  if (objectCap && stores.objectsWritable && typeof stores.objects.usage !== "function") {
    throw new TypeError(`createCore: ownerQuota.${objectCap} needs an objects store with usage`);
  }
  const verbCap = first(["verbs", "verbBytes"]);
  if (verbCap && stores.verbsWritable && typeof stores.verbs.usage !== "function") {
    throw new TypeError(`createCore: ownerQuota.${verbCap} needs a verbs store with usage`);
  }
  return Object.freeze(out);
}

// The refusal's body: the first crossed dimension's sentence on top, and one entry for each, in the table's order.
export const quotaBody = (dims: readonly Dim[]) => ({
  detail: DETAIL[dims[0] as Dim],
  errors: dims.map((d) => ({ detail: DETAIL[d] })),
});

// 429 and no Retry-After: stored data does not expire, so waiting never lets the same write through.
export const quotaProblem = (dims: readonly Dim[]) => problem(429, "quota", {}, quotaBody(dims));

// A usage answer is a store's, so it is checked before it decides a refusal.
export const usageOf = (
  u: unknown,
  count: "objects" | "verbs",
): { n: number; bytes: number } | undefined => {
  const f = u as Record<string, unknown> | null;
  const n = f?.[count];
  const bytes = f?.bytes;
  return typeof n === "number" &&
    typeof bytes === "number" &&
    Number.isFinite(n) &&
    Number.isFinite(bytes)
    ? { n, bytes }
    : undefined;
};

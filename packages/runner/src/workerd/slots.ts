// Slot names, levels and the request checks the front makes before it spends a slot (ADR 0026 sections 8 and 9).
// Pure: no I/O, no imports.

export const ANON = "anon";
export type Level = "L1" | "L2";
export type SlotCounts = { identified: number; anonymous: number };

const MAX_SLOTS = 16;
export const DEFAULT_SLOTS: SlotCounts = { identified: 2, anonymous: 4 };

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_SLOTS;

/** Defaults filled in; a TypeError that names the option for anything out of range. */
export function checkSlots(v: unknown): SlotCounts {
  if (v === undefined) return { ...DEFAULT_SLOTS };
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new TypeError("createWorkerdDriver: slots must be { identified?, anonymous? }");
  const { identified, anonymous } = v as Record<string, unknown>;
  for (const [name, n] of [
    ["identified", identified],
    ["anonymous", anonymous],
  ] as const)
    if (n !== undefined && !isCount(n))
      throw new TypeError(
        `createWorkerdDriver: slots.${name} must be an integer from 1 to ${MAX_SLOTS}`,
      );
  return {
    identified: (identified as number | undefined) ?? DEFAULT_SLOTS.identified,
    anonymous: (anonymous as number | undefined) ?? DEFAULT_SLOTS.anonymous,
  };
}

/** The anonymous bucket is L1 only on a frozen clock: L1's retire ends a local workerd, and only trusted verbs run at L2.
 * Identified tenants follow freshIsolatePerCall on either clock (ADR 0026 section 7). */
export const levelFor = (
  tenant: string,
  freshIsolatePerCall: boolean,
  clockIsFrozen: boolean,
): Level => ((tenant === ANON ? clockIsFrozen : freshIsolatePerCall) ? "L1" : "L2");

/** The level is in the name, so changing freshIsolatePerCall moves a tenant to other objects instead of changing the
 * level of one whose isolates hold state. */
export const slotName = (tenant: string, level: Level, i: number): string =>
  `${tenant}:${level}:${i}`;

/** A random first slot, so callers spread over the bucket and every slot is a start slot. */
export const startSlot = (count: number): number => Math.floor(Math.random() * count);

export type Tree = { token: string; tenant: string; nested?: boolean };
const PRINTABLE = /^[\x21-\x7e]{1,128}$/;
const TENANT = /^[0-9a-f]{16,64}$/;

/** Ruling 32's id rule; a bad one is the caller's bug, never "nothing ran". */
export const isId = (v: unknown): v is string => typeof v === "string" && PRINTABLE.test(v);

/** The tree, undefined when none was given, or null when it is malformed. Read once: a getter cannot change it. */
export function parseTree(v: unknown): Tree | undefined | null {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const { token, tenant, nested } = v as Record<string, unknown>;
  if (!isId(token) || typeof tenant !== "string") return null;
  // `nested` marks a frame below the root; the pool's scheduler reads it, the front only checks it.
  if (nested !== undefined && typeof nested !== "boolean") return null;
  if (tenant !== ANON && !TENANT.test(tenant)) return null;
  return nested === undefined ? { token, tenant } : { token, tenant, nested };
}

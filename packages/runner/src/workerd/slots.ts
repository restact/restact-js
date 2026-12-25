// Slot names, levels and the request checks the front makes before it spends a slot (ADR 0026 sections 8 and 9).
// No I/O and no imports; the namer's only effect is Web Crypto, which it reaches on first use.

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
  const { identified, anonymous } = readOptions(
    v as Record<string, unknown>,
    "identified",
    "anonymous",
  );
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

/** L1 only on a frozen clock, for every tenant: L1's retire ends a local workerd, which an advancing clock means, and
 * only trusted verbs run at L2 there. On a frozen clock the anonymous bucket and every deploy are L1; an identified
 * tenant's invoke is L1 only under freshIsolatePerCall. */
export const levelFor = (
  tenant: string,
  freshIsolatePerCall: boolean,
  clockIsFrozen: boolean,
  deploy = false,
): Level => (clockIsFrozen && (deploy || tenant === ANON || freshIsolatePerCall) ? "L1" : "L2");

/** The level is in the name, so changing freshIsolatePerCall moves a tenant to other objects instead of changing the
 * level of one whose isolates hold state. A deploy with a tree uses slots that carry a d marker, so it never shares an
 * object with the tenant's invoke slots. A deploy without a tree uses the anonymous invoke slots. */
export const slotName = (tenant: string, level: Level, i: number, deploy = false): string =>
  `${tenant}:${level}:${deploy ? "d" : ""}${i}`;

/** A random first slot, so callers spread over the bucket and every slot is a start slot. */
export const startSlot = (count: number): number => Math.floor(Math.random() * count);

export type Tree = { token: string; tenant?: string; nested?: boolean };
const PRINTABLE = /^[\x21-\x7e]{1,128}$/;
const TENANT = /^[0-9a-f]{16,64}$/;

/** Ruling 32's id rule; a bad one is the caller's bug, never "nothing ran". */
export const isId = (v: unknown): v is string => typeof v === "string" && PRINTABLE.test(v);

/** The tree, undefined when none was given, or null when it is malformed. Read once: a getter cannot change it. The
 * result has no prototype, so a later plain read of an absent tenant or nested never finds an inherited one. */
export function parseTree(v: unknown): Tree | undefined | null {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  // Own properties only: an inherited token is no token, an inherited tenant or nested is absent. An own getter is
  // the caller's own value and is read, once.
  const read = (k: keyof Tree): unknown =>
    Object.hasOwn(v, k) ? (v as Record<string, unknown>)[k] : undefined;
  const token = read("token");
  const tenant = read("tenant");
  const nested = read("nested");
  if (!isId(token)) return null;
  if (nested !== undefined && typeof nested !== "boolean") return null;
  if (
    tenant !== undefined &&
    (typeof tenant !== "string" || !(tenant === ANON || TENANT.test(tenant)))
  )
    return null;
  return Object.assign(Object.create(null) as Tree, {
    token,
    ...(tenant === undefined ? {} : { tenant }),
    ...(nested === undefined ? {} : { nested }),
  });
}

/** The named options of an options object, each read once into an object that inherits nothing. An option may sit on the
 * object or on its class, as a getter too, but never on Object.prototype. */
export function readOptions<T extends object, K extends keyof T>(o: T, ...names: K[]): Pick<T, K> {
  const out = Object.create(null) as Pick<T, K>;
  for (const name of names) {
    let at: object | null = o;
    while (at !== null && at !== Object.prototype && !Object.hasOwn(at, name))
      at = Object.getPrototypeOf(at);
    if (at !== null && at !== Object.prototype) out[name] = o[name];
  }
  return out;
}

const MIN_KEY_BYTES = 32;
const SLOT_DOMAIN = "restact-js/workerd-slot/v1";
const MEMO_MAX = 1024;
const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** The key as a private copy of its bytes, or a TypeError that names tenantKey and the factory that took it. */
export function checkTenantKey(v: unknown, owner = "createWorkerdDriver"): Uint8Array<ArrayBuffer> {
  const bytes: Uint8Array<ArrayBuffer> | undefined =
    typeof v === "string"
      ? new TextEncoder().encode(v)
      : v instanceof Uint8Array
        ? new Uint8Array(v)
        : undefined;
  if (bytes === undefined || bytes.length < MIN_KEY_BYTES)
    throw new TypeError(
      `${owner}: tenantKey must be a string or Uint8Array of at least ${MIN_KEY_BYTES} bytes`,
    );
  return bytes;
}

/** Maps a tenant to the first 32 hex characters of HMAC-SHA-256(key, domain, 0x00, tenant). Names then reveal nothing
 * of the tenant, and two deployments with different keys never share a slot object. The key is imported on first use
 * because workerd refuses some crypto work outside a handler. */
export function tenantNamer(key: Uint8Array<ArrayBuffer>): (tenant: string) => Promise<string> {
  let imported: Promise<CryptoKey> | undefined;
  const memo = new Map<string, string>();
  return async (tenant) => {
    const hit = memo.get(tenant);
    if (hit !== undefined) return hit;
    let p = imported;
    if (p === undefined) {
      const fresh = crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
        "sign",
      ]);
      imported = p = fresh;
      // A failed import is dropped so the next call retries it.
      fresh.catch(() => {
        if (imported === fresh) imported = undefined;
      });
    }
    const mac = await crypto.subtle.sign(
      "HMAC",
      await p,
      new TextEncoder().encode(`${SLOT_DOMAIN}\0${tenant}`),
    );
    const name = hex(new Uint8Array(mac)).slice(0, 32);
    if (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value as string);
    memo.set(tenant, name);
    return name;
  };
}

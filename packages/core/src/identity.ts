// ADR 0028: the caller identity a verb may read. The pairwise subject, the option check and the per-frame view.
import { wellFormed } from "./path.ts";
import type { Principal } from "./types.ts";

const KEY_MIN = 32;
const MEMBERS = ["pairwiseKey", "discloseRealIdentity", "claims"];

// What the core keeps of the option. `key` is the non-extractable HMAC key, imported once; it is absent only when the
// host discloses and gave none.
export type IdentityCtx = Readonly<{
  disclose: boolean;
  claims: ReadonlySet<string>;
  key?: Promise<CryptoKey>;
}>;

// Matched by tag, so an array from another realm is accepted.
const isU8 = (v: unknown): v is Uint8Array =>
  Object.prototype.toString.call(v) === "[object Uint8Array]";

export function checkIdentity(raw: unknown): IdentityCtx | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("createCore: identity must be a plain object");
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError("createCore: identity must be a plain object");
  }
  // Each member is read once, so a getter cannot answer differently later.
  const src = raw as Record<string, unknown>;
  for (const k of Reflect.ownKeys(src)) {
    if (typeof k !== "string" || !MEMBERS.includes(k)) {
      throw new TypeError(
        `createCore: identity.${String(k)} is not an option; the members are ${MEMBERS.join(", ")}`,
      );
    }
  }
  const { pairwiseKey, discloseRealIdentity, claims } = src;
  if (discloseRealIdentity !== undefined && typeof discloseRealIdentity !== "boolean") {
    throw new TypeError("createCore: identity.discloseRealIdentity must be a boolean");
  }
  const disclose = discloseRealIdentity === true;
  // The copy is the key's real bytes: an own "length" property on the host's array cannot lengthen it.
  const copy = isU8(pairwiseKey) ? new Uint8Array(pairwiseKey) : undefined;
  // Every exit before the key is imported overwrites the copy, a throw from a host value included, so no key bytes
  // wait on the garbage collector.
  try {
    const fail = (message: string): never => {
      copy?.fill(0);
      throw new TypeError(message);
    };
    if (pairwiseKey === undefined ? !disclose : !copy || copy.length < KEY_MIN) {
      copy?.fill(0);
      throw new TypeError(
        `createCore: identity.pairwiseKey must be a Uint8Array of at least ${KEY_MIN} bytes${
          pairwiseKey === undefined ? " unless discloseRealIdentity is true" : ""
        }`,
      );
    }
    let list: string[] = [];
    if (claims !== undefined) {
      if (!Array.isArray(claims)) {
        fail("createCore: identity.claims must be an array of non-empty strings");
      }
      // Own accessor elements are refused outright; the copy is what is checked and kept, so one read of each element is
      // all that counts.
      if (Object.values(Object.getOwnPropertyDescriptors(claims)).some((d) => !("value" in d))) {
        fail("createCore: identity.claims must hold plain elements, not accessors");
      }
      list = Array.from(claims as unknown[]) as string[];
      if (list.some((c) => typeof c !== "string" || c === "")) {
        fail("createCore: identity.claims must be an array of non-empty strings");
      }
      if (new Set(list).size !== list.length) {
        fail("createCore: identity.claims must not repeat a name");
      }
      // The real subject must not reach a verb through claim(), and an actor claim is never exposed (ADR 0006).
      if (list.includes("sub") || list.includes("act")) {
        fail('createCore: identity.claims must not hold "sub" or "act"');
      }
      if (disclose && list.length > 0) {
        fail("createCore: identity.claims limits nothing beside discloseRealIdentity; remove it");
      }
    }
    let key: Promise<CryptoKey> | undefined;
    if (copy) {
      if (typeof crypto === "undefined" || crypto.subtle === undefined) {
        fail("createCore: identity.pairwiseKey needs crypto.subtle");
      }
      // Our copy is wiped once imported; the imported key cannot be read back.
      key = crypto.subtle
        .importKey("raw", copy, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
        .finally(() => copy.fill(0));
      // A rejection is read by the frame that needs the key; this keeps it from being unhandled before then.
      key.catch(() => {});
    }
    return Object.freeze({ disclose, claims: new Set(list), ...(key ? { key } : {}) });
  } catch (e) {
    copy?.fill(0);
    throw e;
  }
}

const b64url = (b: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(b)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

// The draft's construction (appendix-pairwise): HMAC-SHA-256 over a tag octet, the owner's length in UTF-8 octets as
// four octets, the owner and the caller, in unpadded base64url. The length prefix keeps alice+bob and alic+ebob apart.
// Ill-formed text would encode to U+FFFD and collide with a subject that holds it, so it throws.
export async function pairwiseSubject(
  key: CryptoKey,
  owner: string | null,
  sub: string,
): Promise<string> {
  if (!wellFormed(sub) || (owner !== null && (typeof owner !== "string" || !wellFormed(owner)))) {
    throw new TypeError("pairwise subject input is not well-formed text");
  }
  const enc = new TextEncoder();
  const o = owner === null ? new Uint8Array() : enc.encode(owner);
  const s = enc.encode(sub);
  const msg = new Uint8Array(5 + o.length + s.length);
  msg[0] = owner === null ? 0 : 1;
  new DataView(msg.buffer).setUint32(1, o.length, false);
  msg.set(o, 5);
  msg.set(s, 5 + o.length);
  return b64url(await crypto.subtle.sign("HMAC", key, msg));
}

// What one frame's identity import answers from (ADR 0028 section 4).
export type IdentityView = Readonly<{
  subject: string | undefined;
  kind: "pairwise" | "real";
  anonymous: boolean;
  roles: readonly string[];
  scopes: readonly string[];
  groups: readonly string[];
  claims: ReadonlyMap<string, string>;
}>;

// Per tree, by the pair of principal subject and verb owner (null owner has its own entry): a tree whose frames run as
// different principals never reads one principal's identifier for another.
export type PairwiseCache = Map<string, Promise<string>>;

// The view for a frame whose verb has `owner`, computed before the runner call because the in-process runner needs
// synchronous imports and WebCrypto's sign is not. Throws when the key import failed or a stored owner is ill-formed.
export async function frameView(
  id: IdentityCtx,
  p: Principal,
  owner: string | null,
  cache: PairwiseCache,
): Promise<IdentityView> {
  let subject: string | undefined;
  if (p.sub !== null) {
    if (id.disclose) {
      subject = p.sub;
    } else {
      if (!id.key) throw new TypeError("no pairwise key");
      // Checked before it becomes a cache key, or ["alice"] and "alice" would share one entry.
      if (owner !== null && typeof owner !== "string") throw new TypeError("owner is not text");
      // Length-prefixed, so no two pairs join to one key.
      const k = `${p.sub.length}:${p.sub}${owner === null ? "n" : `s${owner}`}`;
      let pending = cache.get(k);
      if (!pending) {
        pending = id.key.then((key) => pairwiseSubject(key, owner, p.sub as string));
        cache.set(k, pending);
      }
      subject = await pending;
    }
  }
  const claims = new Map<string, string>();
  for (const [n, v] of p.claims) {
    if (n !== "act" && (id.disclose || id.claims.has(n))) claims.set(n, v);
  }
  return Object.freeze({
    subject,
    kind: id.disclose ? "real" : "pairwise",
    anonymous: p.sub === null,
    roles: p.roles,
    scopes: p.scopes,
    groups: p.groups,
    claims,
  });
}

// The `identity` import. invoker and actor are left out: they are separately tokened and not implemented, so a call
// reaches the runner's stand-in.
export function identityImport(v: IdentityView) {
  return {
    subject: () => v.subject,
    subjectKind: () => v.kind,
    isAnonymous: () => v.anonymous,
    roles: () => [...v.roles],
    scopes: () => [...v.scopes],
    groups: () => [...v.groups],
    claim: (name: unknown) => (typeof name === "string" ? v.claims.get(name) : undefined),
  };
}

// Whether a host of this option advertises each token (ADR 0028 section 2).
export const identityTokens = (id: IdentityCtx | undefined): string[] =>
  id
    ? [
        "caller-identity",
        "identity-subject-kind",
        "caller-groups",
        ...(id.disclose ? ["identity-real"] : []),
      ]
    : [];

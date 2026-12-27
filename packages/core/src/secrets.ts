import type { Json, ObjectPolicy, SecretResolver, SecretsBackend } from "./types.ts";

// Where the records are kept. No object path has a segment that begins with `@`, so no request, verb or tool names one.
export const KEY_ROOT = "/@secrets/";

// The policy every secret is born with (ADR 0030 section 5).
export const OWNER_ONLY: ObjectPolicy = { read: ["owner"], write: ["owner"], delete: ["owner"] };

// A policy is no broader than owner-only when no action admits a matcher other than `owner`. The policy was parsed
// as a written one, so a list is a string or an array of strings.
export function ownerOnlyOrNarrower(policy: ObjectPolicy): boolean {
  for (const action of ["read", "write", "delete"]) {
    const v = policy[action];
    // An absent action takes its default: public for read, the owner for write and delete.
    if (v === undefined) {
      if (action === "read") return false;
      continue;
    }
    const toks = typeof v === "string" ? [v] : Array.isArray(v) ? v : [];
    if (toks.some((t) => t !== "owner")) return false;
  }
  return true;
}

// 128 random bits as base64url without padding: 22 characters, opaque and unordered.
export function mintVersion(): string {
  const raw = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...raw))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// The members a reader sees. The two lists are always present, and `version` only once a value was set.
export const shownSecret = (m: Record<string, Json>): Record<string, Json> => ({
  ...(m.version === undefined ? {} : { version: m.version }),
  connectors: m.connectors ?? [],
  verifiers: m.verifiers ?? [],
});

// Two more members are the server's own, in no answer and no tag. `retired` lists earlier versions whose value is not yet
// confirmed removed, and `deleting` marks a record whose DELETE has begun, so its version's value may be gone.
export const retiredOf = (m: Record<string, Json>): string[] =>
  Array.isArray(m.retired) ? m.retired.filter((v) => typeof v === "string") : [];

// The members a PUT stores, and the versions whose values go once it has committed. The write that replaces a version
// also lists it, so a stop before the removal leaves a record that still knows it.
export function nextSecret(
  kept: Record<string, Json>,
  sent: Record<string, Json>,
  minted: string | undefined,
): { members: Record<string, Json>; sweep: string[] } {
  const { version, deleting, retired: _retired, ...lists } = kept;
  const drops = minted !== undefined || deleting === true;
  const retired = retiredOf(kept);
  if (drops && typeof version === "string") retired.push(version);
  const current = drops ? minted : version;
  const members = {
    ...lists,
    ...sent,
    ...(current === undefined ? {} : { version: current }),
    ...(retired.length > 0 ? { retired } : {}),
  };
  // A write without a value leaves the list alone: a DELETE under way knows its record by it.
  return { members, sweep: minted === undefined ? [] : retired };
}

export type Secrets = { backend: SecretsBackend };

const isFn = (v: unknown) => typeof v === "function";
const bad = (why: string): never => {
  throw new TypeError(`createCore: secrets ${why}`);
};

// The host's own lookup, or undefined for the built-in form, which checkSecrets validates. A second member beside
// `resolve` is refused by name: two sources would leave it unclear which one decides, and a backend passed as the
// option itself has a `resolve` of its own that takes another argument.
export function hostResolver(raw: unknown): SecretResolver | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return bad("must be an object");
  const o = raw as Record<string, unknown>;
  const { resolve } = o;
  if (resolve === undefined) return undefined;
  const beside = ["backend", "mounts", "put", "delete"].filter((k) => o[k] !== undefined);
  if (beside.length > 0) {
    return bad(
      `takes either backend or resolve: ${beside.join(" and ")} cannot stand beside resolve`,
    );
  }
  if (!isFn(resolve)) return bad("needs resolve to be a function");
  return (lookup, opts) => (resolve as SecretResolver).call(raw, lookup, opts);
}

// Validated whole, so the feature is never half on.
export function checkSecrets(raw: unknown): Secrets {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return bad("must be an object");
  const { mounts, backend } = raw as { mounts?: unknown; backend?: unknown };
  // Ignored, it would hide that the paths it names are ordinary objects.
  if (mounts !== undefined) return bad("takes no mounts: secrets are served at /secrets");
  const b = backend as Partial<SecretsBackend> | null | undefined;
  if (!b || !isFn(b.put) || !isFn(b.resolve) || !isFn(b.delete)) {
    return bad("needs a backend with put, resolve and delete");
  }
  return { backend: b as SecretsBackend };
}

// For development: values live in this process's heap and are lost on restart. Values are strings, so nothing is cloned.
export function memorySecrets(): SecretsBackend {
  const held = new Map<string, string>();
  // JSON-encoded, so no path or version can collide with another pair's key.
  const key = (r: { path: string; version: string }) => JSON.stringify([r.path, r.version]);
  return {
    async put(ref, value) {
      held.set(key(ref), value);
    },
    async resolve(ref) {
      const k = key(ref);
      return held.get(k);
    },
    async delete(ref) {
      held.delete(key(ref));
    },
  };
}

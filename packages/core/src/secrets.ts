import { parseRoute } from "./path.ts";
import type { ObjectPolicy, SecretResolver, SecretsBackend } from "./types.ts";

// The policy every object at a mount path is born with (ADR 0030 section 5).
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

// At a mount path no inherited, default or shared value stands in for these names. `value` is never shown at all.
export const STORED_ONLY: ReadonlySet<string> = new Set([
  "value",
  "version",
  "connectors",
  "verifiers",
]);

// The verb a mount provides. While a mount is configured the name is the server's at every path.
export const SEAL = "seal";
export const RESERVED_DETAIL = 'the verb name "seal" is reserved on a server with a secrets mount';
export const SEAL_CALL_DETAIL =
  "seal is called only by its own HTTP request, never by a verb or a tool call";
export const PUT_VALUE_DETAIL =
  'a PUT does not write "value" here; POST it to the seal verb at this path';

export type Secrets = {
  backend: SecretsBackend;
  // The configured patterns, as discovery advertises them.
  mounts: readonly string[];
  // `path` has a leading slash, as an object path does.
  isMount(path: string): boolean;
};

// Where `seal` is served. The data plane never serves /modules, so nothing sealed there could be read or deleted.
export const sealServed = (secrets: Secrets, path: string) =>
  path !== "/modules" && secrets.isMount(path);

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
export function checkSecrets(raw: unknown, maxPathBytes: number): Secrets {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return bad("must be an object");
  const { mounts, backend } = raw as { mounts?: unknown; backend?: unknown };
  if (!Array.isArray(mounts) || mounts.length === 0) return bad("needs a non-empty mounts array");
  const patterns: string[][] = [];
  const seen = new Set<string>();
  for (const m of mounts as unknown[]) {
    if (
      typeof m !== "string" ||
      m === "" ||
      m.startsWith("/") ||
      m.endsWith("/") ||
      !("pattern" in (parseRoute(`${m}:x`, maxPathBytes) ?? {}))
    ) {
      return bad("has a mount pattern the object grammar refuses");
    }
    if (seen.has(m)) return bad("has two equal mount patterns");
    seen.add(m);
    patterns.push(m.split("/"));
  }
  const b = backend as Partial<SecretsBackend> | null | undefined;
  if (!b || !isFn(b.put) || !isFn(b.resolve) || !isFn(b.delete)) {
    return bad("needs a backend with put, resolve and delete");
  }
  return {
    backend: b as SecretsBackend,
    mounts: patterns.map((p) => p.join("/")),
    isMount(path) {
      const segs = path.replace(/^\//, "").split("/");
      // The root path splits into one empty segment, which names no object, so {id} never matches an empty one.
      return patterns.some(
        (p) =>
          p.length === segs.length &&
          p.every((s, i) => (s === "{id}" ? segs[i] !== "" : s === segs[i])),
      );
    },
  };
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

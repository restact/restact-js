import type { ObjectPolicy, Principal } from "./types.ts";

// Simple profile only (§simple-profile): one allow list per action, no deny rules.
type Matcher = (p: Principal, owner: string | null) => boolean;
export type Rules = { read: Matcher[]; write: Matcher[]; delete: Matcher[]; publicRead: boolean };

const PUBLIC: Matcher = () => true;
const OWNER: Matcher = (p, o) => p.sub === o;
const DEFAULTS = { read: ["public"], write: ["owner"], delete: ["owner"] } as const;
const ACTIONS = ["read", "write", "delete"] as const;

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// `readers:` is a non-match in object policy however it got stored (§authz); a write refuses it instead.
function matcher(tok: unknown, stored: boolean): Matcher | undefined {
  if (typeof tok !== "string") return undefined;
  if (tok === "public") return PUBLIC;
  if (tok === "owner") return OWNER;
  const i = tok.indexOf(":");
  const kind = tok.slice(0, i);
  const v = tok.slice(i + 1);
  if (i < 0) return undefined;
  if (kind === "readers") return stored ? () => false : undefined;
  if (v === "") return undefined;
  switch (kind) {
    case "sub":
      return (p) => p.sub === v;
    case "role":
      return (p) => p.roles.includes(v);
    case "group":
      return (p) => p.groups.includes(v);
    case "scope":
      return (p) => p.scopes.includes(v);
    case "claim": {
      const j = v.indexOf("=");
      if (j < 1) return undefined;
      const k = v.slice(0, j);
      const want = v.slice(j + 1);
      // A Map lookup reads no prototype, so `__proto__` finds only a claim of that name.
      return (p) => p.claims.get(k) === want;
    }
    default:
      return undefined; // an unknown matcher read as a non-match would switch a deny rule off: fail instead
  }
}

function list(v: unknown, stored: boolean): Matcher[] | undefined {
  const toks = typeof v === "string" ? [v] : Array.isArray(v) ? v : undefined;
  if (!toks) return undefined;
  const out: Matcher[] = [];
  for (const t of toks) {
    const m = matcher(t, stored);
    if (!m) return undefined;
    out.push(m);
  }
  return out;
}

function build(src: Record<string, unknown>, stored: boolean): Rules | undefined {
  const out: Partial<Record<(typeof ACTIONS)[number], Matcher[]>> = {};
  for (const a of ACTIONS) {
    const l = list(src[a] ?? DEFAULTS[a], stored);
    if (!l) return undefined;
    out[a] = l;
  }
  const read = src.read ?? DEFAULTS.read;
  return {
    read: out.read as Matcher[],
    write: out.write as Matcher[],
    delete: out.delete as Matcher[],
    publicRead: read === "public" || (Array.isArray(read) && read.includes("public")),
  };
}

// The whole stored policy is parsed up front, so a bad field fails even an action that does not read it.
// A stored `deny` cannot be enforced here, so it fails closed like any unparseable policy.
export function parseStored(policy: ObjectPolicy | undefined): Rules | undefined {
  if (policy === undefined) return build({}, true);
  if (!isPlain(policy) || "deny" in policy) return undefined;
  return build(policy, true);
}

// A `$policy` from a client: only the profile's members, every matcher known. `owner` is returned apart.
export function parseWritten(p: unknown): { policy: ObjectPolicy; owner?: string } | undefined {
  if (!isPlain(p)) return undefined;
  const policy: ObjectPolicy = {};
  let owner: string | undefined;
  for (const [k, v] of Object.entries(p)) {
    if (k === "owner") {
      if (typeof v !== "string") return undefined;
      owner = v;
    } else if ((ACTIONS as readonly string[]).includes(k)) {
      if (!list(v, false)) return undefined;
      policy[k] = v;
    } else return undefined;
  }
  return owner === undefined ? { policy } : { policy, owner };
}

export const admits = (rules: Matcher[], p: Principal, owner: string | null) =>
  rules.some((m) => m(p, owner));

import type { ObjectPolicy, Principal } from "./types.ts";

// Simple profile only (§simple-profile): one allow list per action, no deny rules.
export type Matcher = (p: Principal, owner: string | null) => boolean;
export type Rules = { read: Matcher[]; write: Matcher[]; delete: Matcher[]; publicRead: boolean };

const PUBLIC: Matcher = () => true;
const OWNER: Matcher = (p, o) => p.sub === o;
const DEFAULTS = { read: ["public"], write: ["owner"], delete: ["owner"] } as const;
const ACTIONS = ["read", "write", "delete"] as const;

const MEMBERS = new Set<string>(ACTIONS);

export const isPlain = (v: unknown): v is Record<string, unknown> =>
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
    // Only an absent member takes its default: a present null or non-profile value is a fault.
    const l = list(src[a] === undefined ? DEFAULTS[a] : src[a], stored);
    if (!l) return undefined;
    out[a] = l;
  }
  const read = src.read === undefined ? DEFAULTS.read : src.read;
  return {
    read: out.read as Matcher[],
    write: out.write as Matcher[],
    delete: out.delete as Matcher[],
    publicRead: read === "public" || (Array.isArray(read) && read.includes("public")),
  };
}

// The whole stored policy is parsed up front, so a bad field fails even an action that does not read it.
// Any member outside the profile (a `deny` among them) cannot be enforced here, so it fails closed.
// `inherit` is carried but not evaluated.
export function parseStored(policy: ObjectPolicy | undefined): Rules | undefined {
  if (policy === undefined) return build({}, true);
  if (!isPlain(policy) || Object.keys(policy).some((k) => k !== "inherit" && !MEMBERS.has(k))) {
    return undefined;
  }
  return build(policy, true);
}

// A `$policy` from a client: the profile's members and `inherit`, every matcher known. Ownership is set only
// through `$owner`, so an `owner` member is refused like any other unknown member (as restactd does).
export function parseWritten(p: unknown): ObjectPolicy | undefined {
  if (!isPlain(p)) return undefined;
  const policy: ObjectPolicy = {};
  for (const [k, v] of Object.entries(p)) {
    if ((ACTIONS as readonly string[]).includes(k)) {
      if (!list(v, false)) return undefined;
      policy[k] = v;
    } else if (k === "inherit") policy[k] = v;
    else return undefined;
  }
  return policy;
}

// A declared property's ACL (ADR 0018 section 3): `readers:` and `prop:` are refused as in a written policy.
export function parseAcl(acl: unknown): { read: Matcher[]; write: Matcher[] } | undefined {
  const src = acl === undefined ? {} : acl;
  if (!isPlain(src) || Object.keys(src).some((k) => k !== "read" && k !== "write"))
    return undefined;
  const read = list(src.read === undefined ? "public" : src.read, false);
  const write = list(src.write === undefined ? "owner" : src.write, false);
  return read && write ? { read, write } : undefined;
}

export const admits = (rules: Matcher[], p: Principal, owner: string | null) =>
  rules.some((m) => m(p, owner));

// The owner's own read (ADR 0032 section 5): a principal holding the subject alone, so a grant that reaches the owner
// only through a role, group, scope or claim does not count.
export const admitsSubjectOnly = (rules: Matcher[], subject: string | null, owner: string | null) =>
  admits(rules, { sub: subject, roles: [], groups: [], scopes: [], claims: new Map() }, owner);

// A verb's policy has its own actions (§simple-profile); it carries no `inherit`, and `owner` is not a member
// of it here either: ownership is the record's.
const VERB_ACTIONS = ["read", "execute", "write"] as const;
export type VerbRules = Record<(typeof VERB_ACTIONS)[number], Matcher[]>;

// Every rule of a verb's policy, an absent one being its owner's alone (§verb-create, §simple-profile). A new record
// stores this in full. A stored record that lacks a rule reads the same way: nothing shows that its owner opened it.
export function fullVerbPolicy(p?: ObjectPolicy | null) {
  const { read = "owner", execute = "owner", write = "owner" } = p ?? {};
  return { read, execute, write };
}

export function parseVerbStored(policy: ObjectPolicy | undefined): VerbRules | undefined {
  const stored = policy ?? {};
  if (
    !isPlain(stored) ||
    Object.keys(stored).some((k) => !(VERB_ACTIONS as readonly string[]).includes(k))
  ) {
    return undefined;
  }
  const src = fullVerbPolicy(stored as ObjectPolicy);
  const out: Partial<VerbRules> = {};
  for (const a of VERB_ACTIONS) {
    const l = list(src[a], true);
    if (!l) return undefined;
    out[a] = l;
  }
  return out as VerbRules;
}

export function parseVerbWritten(p: unknown): ObjectPolicy | undefined {
  if (!isPlain(p)) return undefined;
  for (const [k, v] of Object.entries(p)) {
    if (!(VERB_ACTIONS as readonly string[]).includes(k) || !list(v, false)) return undefined;
  }
  return p as ObjectPolicy;
}

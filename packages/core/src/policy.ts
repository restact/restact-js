import { cut } from "./json.ts";
import type { ObjectPolicy, Principal } from "./types.ts";

// Simple profile only (§simple-profile): one allow list per action, no deny rules.
export type Matcher = (p: Principal, owner: string | null) => boolean;
export type Rules = { read: Matcher[]; write: Matcher[]; delete: Matcher[]; publicRead: boolean };

const PUBLIC: Matcher = () => true;
const OWNER: Matcher = (p, o) => p.sub === o;
const DEFAULTS = { read: ["owner"], write: ["owner"], delete: ["owner"] } as const;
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
  // An empty list is never written. A verb's stored one admits nobody; `build` gives an object's its default.
  if (!toks || (!stored && toks.length === 0)) return undefined;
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
    // An absent member or an empty list takes its default: a present null or non-profile value is a fault.
    const v = src[a];
    const empty = v === undefined || (Array.isArray(v) && v.length === 0);
    const l = list(empty ? DEFAULTS[a] : v, stored);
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
export function parseStored(
  policy: ObjectPolicy | undefined,
  owner: string | null,
): Rules | undefined {
  // With no policy: the recorded owner's alone, and read by everyone only where none is recorded. Any other owner is a
  // store at fault.
  if (policy === undefined) {
    if (owner !== null && typeof owner !== "string") return undefined;
    return build(owner === null ? { read: "public" } : {}, true);
  }
  if (!isPlain(policy) || Object.keys(policy).some((k) => k !== "inherit" && !MEMBERS.has(k))) {
    return undefined;
  }
  return build(policy, true);
}

// A refusal names a client's member cut short, and never a matcher, which can hold a claim or a subject.
const unknownMember = (k: string) => `unknown member ${JSON.stringify(cut(k, 64))}`;

function listFault(name: string, v: unknown): string | undefined {
  if (list(v, false)) return undefined;
  if (Array.isArray(v) && v.length === 0) {
    return `"${name}" is an empty list; ["owner"] admits nobody else`;
  }
  return `"${name}" must be a matcher this server supports, or a list of them`;
}

// A `$policy` from a client, or the detail of its refusal. Ownership is set only through `$owner`, so an `owner`
// member is refused like any other unknown member (as restactd does).
export function parseWritten(p: unknown): ObjectPolicy | string {
  if (!isPlain(p)) return '"$policy" must be an object or null';
  for (const [k, v] of Object.entries(p)) {
    if (MEMBERS.has(k)) {
      const fault = listFault(k, v);
      if (fault) return fault;
    } else if (k === "inherit") {
      // Nothing here applies another form, and a stored one would look as if it did.
      if (v !== false) return '"inherit" takes only false on this server';
    } else return unknownMember(k);
  }
  if (!Object.hasOwn(p, "read")) return '"read" is missing; ["owner"] admits nobody else';
  return p as ObjectPolicy;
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
export const subjectOnly = (sub: string | null): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});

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

// A patch, so an absent action is left as it is. The policy, or the detail of its refusal.
export function parseVerbWritten(p: unknown): ObjectPolicy | string {
  if (!isPlain(p)) return "a verb's policy must be an object";
  for (const [k, v] of Object.entries(p)) {
    if (!(VERB_ACTIONS as readonly string[]).includes(k)) return unknownMember(k);
    const fault = listFault(k, v);
    if (fault) return fault;
  }
  return p as ObjectPolicy;
}

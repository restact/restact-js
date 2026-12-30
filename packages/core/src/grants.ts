// ADR 0025: what a verb is granted, decided once. The operator's ceiling, what the runner and stores can do and the
// verb's own record meet here, and discovery, verb metadata and import binding all read the one answer.

import { GRANTS, type Grant } from "./http.ts";
import { storedQuery } from "./queryParams.ts";
import type { VerbHeader, VerbRunner } from "./types.ts";
import { servedType, typeList } from "./verbRecord.ts";

export type Ceiling = Readonly<{ compose: "allow" | "deny"; object: "allow" | "deny" }>;

export type HostGrants = Readonly<{
  compose: "full" | "unadvertised" | "denied";
  object: "full" | "read" | "none";
  http: boolean;
  // Whether identity is configured (ADR 0028).
  identity: boolean;
  // ADR 0031 section 7: the verb tier's `query`, where object is full or read and the store can scan.
  query: boolean;
}>;

type Tri = "full" | "trap" | "none";

export type EffectiveGrants = Readonly<{
  compose: "full" | "stub" | "none";
  object: "full" | "read" | "none";
  identity: "full" | "none";
  request: Tri;
  response: Tri;
  // The record's own `grants`: a withheld kind that is bound still refuses every call.
  withheld: Readonly<{ compose: boolean; object: boolean }>;
  httpVerb?: Readonly<Declared>;
  interfaces: readonly string[];
}>;

const MEMBERS = ["compose", "object"] as const;
export const isPlain = (v: unknown) => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

// The `grants` option: absent, or a plain object of "allow" and "deny" members. Each member is read once and kept in a
// frozen copy, so a getter or a Proxy cannot answer differently later. A misspelled key throws rather than leaving a
// grant open.
export function checkGrants(raw: unknown): Ceiling {
  if (raw !== undefined && !isPlain(raw)) {
    throw new TypeError("createCore: grants must be a plain object");
  }
  const src = (raw ?? {}) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(src)) {
    if (typeof key !== "string" || !(MEMBERS as readonly string[]).includes(key)) {
      throw new TypeError(
        `createCore: grants.${String(key)} is not a grant; the members are compose and object`,
      );
    }
  }
  const out = { compose: "allow", object: "allow" } as { compose: string; object: string };
  for (const m of MEMBERS) {
    const v = src[m];
    if (v === undefined) continue;
    if (v !== "allow" && v !== "deny") {
      throw new TypeError(`createCore: grants.${m} must be "allow" or "deny"`);
    }
    out[m] = v;
  }
  return Object.freeze(out) as Ceiling;
}

// What this host can give any verb, from its ceiling, its runner and its stores (ADR 0025 section 2).
export function hostGrants(o: {
  ceiling: Ceiling;
  runner: Pick<VerbRunner, "asyncImports" | "preempts" | "composes">;
  objects: { writable: boolean; children: boolean; sync: boolean; scan: boolean };
  verbs: { sync: boolean };
  http: boolean;
  identity: boolean;
}): HostGrants {
  const async = o.runner.asyncImports === true;
  const compose =
    o.ceiling.compose === "deny"
      ? "denied"
      : async && o.runner.preempts === true && o.runner.composes !== false
        ? "full"
        : "unadvertised";
  // On the synchronous build a read must answer synchronously, so only a sync store binds; on the JSPI build any store
  // does. `shape` asks the VerbStore, so the full tier needs it to answer in step too.
  const reads = o.ceiling.object !== "deny" && (async || o.objects.sync);
  const full = o.objects.writable && o.objects.children && (async || o.verbs.sync);
  return Object.freeze({
    compose,
    object: reads ? (full ? "full" : "read") : "none",
    http: o.http,
    identity: o.identity,
    query: reads && o.objects.scan,
  });
}

// Whether a kind is withheld. Any own `grants.<name>`, of any value, withholds it, and so does a `grants` that is not a
// plain object (another realm's included), which only a record written around the deploy holds. A record from another
// host cannot widen what this host gives, only narrow it; a Proxy that throws withholds.
export function withheld(rec: Pick<VerbHeader, "declarations">, name: string): boolean {
  try {
    const g = rec.declarations.grants;
    if (g === undefined) return false;
    return !isPlain(g) || Object.hasOwn(g as object, name);
  } catch {
    return true;
  }
}

// Throws on null or undefined declarations, as the plain member read does.
const httpOf = (decls: unknown): never => (decls as { httpVerb: never }).httpVerb;

type Declared = {
  requestHeaders: string[];
  requestQuery: string[];
  produces: string[];
  redirects: Grant;
};
const nothing = (): Declared => ({
  requestHeaders: [],
  requestQuery: [],
  produces: [],
  redirects: "none",
});

// The stored `httpVerb`, read defensively: a record from another host may hold anything. Any non-null value marks an
// HTTP verb, so a core without the token holds it; a malformed one, or one whose members throw on read, declares nothing.
// `component` picks the default type; the caller reads `imports`, so one read decides the type and the grants.
function httpDecl(rec: Pick<VerbHeader, "declarations">, component: boolean): Declared | undefined {
  let decls: unknown;
  try {
    decls = rec.declarations;
  } catch {
    return nothing();
  }
  // Missing declarations are a lost store, not a malformed member, so this read throws; `shape` answers it 503.
  if (decls === null || decls === undefined) return httpOf(decls);
  let h: unknown;
  try {
    h = (decls as Record<string, unknown>).httpVerb;
  } catch {
    // Unreadable, so it may be an HTTP verb: held as one (and gated by verifyGated), declaring nothing.
    return nothing();
  }
  if (h === undefined || h === null) return undefined;
  const strs = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  // A member read or an array walk that throws declares nothing, so a trap cannot widen a grant.
  let requestHeaders: string[] = [];
  let requestQuery: string[] = [];
  let produces: string[] = [];
  let redirects: unknown;
  try {
    if (typeof h === "object" && !Array.isArray(h)) {
      const s = h as Record<string, unknown>;
      // Locals first, assigned together, so a throw part-way leaves all of them empty.
      const rh = strs(s.requestHeaders).map((n) => n.toLowerCase());
      // No scheme signs the query, so a verify-gated record declares none.
      const rq = "verify" in s ? [] : storedQuery(s.requestQuery);
      // The declared type leads the stored list; a default is never stored, so it is put first here (ADR 0046).
      const d = decls as Record<string, unknown>;
      const own = strs(s.produces);
      const pr = typeof d.produces === "string" ? own : typeList([servedType(d, component)], own);
      const rd = s.redirects;
      requestHeaders = rh;
      requestQuery = rq;
      produces = pr;
      redirects = rd;
    }
  } catch {
    // Nothing was assigned: the assignments above cannot throw.
  }
  return {
    requestHeaders,
    requestQuery,
    produces,
    // An unknown redirect grant is no grant.
    redirects: (GRANTS as readonly unknown[]).includes(redirects) ? (redirects as Grant) : "none",
  };
}

// Whether a stored record is an HTTP verb: the one test every path shares.
export const isHttpVerb = (rec: Pick<VerbHeader, "declarations">) =>
  httpDecl(rec, true) !== undefined;

// A stored `httpVerb` with a `verify` member, own or inherited, is held where webhook-verification is not advertised
// (ADR 0025 section 7). A read that throws counts as gated, so a trap cannot hide it.
export function verifyGated(rec: Pick<VerbHeader, "declarations">): boolean {
  try {
    const h: unknown = rec.declarations.httpVerb;
    return typeof h === "object" && h !== null && "verify" in h;
  } catch {
    return true;
  }
}

const PLUGIN = "rest-act:plugin/";
export const COMPOSE = `${PLUGIN}compose`;
export const OBJECT = `${PLUGIN}object`;
export const IDENTITY = `${PLUGIN}identity`;
const HOST = `${PLUGIN}host`;
const REQUEST = `${PLUGIN}request`;
const RESPONSE = `${PLUGIN}response`;

// A verb's effective grants: pure, reading only its declarations and the host's answer (ADR 0025 section 3). A
// component is a record whose `imports` is an array.
export function effectiveGrants(
  rec: Pick<VerbHeader, "declarations">,
  host: HostGrants,
): EffectiveGrants {
  const w = { compose: withheld(rec, "compose"), object: withheld(rec, "object") };
  let stored: unknown;
  try {
    stored = rec.declarations.imports;
  } catch {
    // Unreadable, so it is judged as a component that imports nothing, which is granted nothing.
    stored = [];
  }
  const decl = httpDecl(rec, Array.isArray(stored));
  let compose: EffectiveGrants["compose"];
  let object: EffectiveGrants["object"];
  let identity: EffectiveGrants["identity"];
  let request: Tri;
  let response: Tri;
  let names: string[];
  if (Array.isArray(stored)) {
    const imports = new Set(stored.filter((i): i is string => typeof i === "string"));
    compose =
      !imports.has(COMPOSE) || host.compose === "denied"
        ? "none"
        : host.compose === "full"
          ? "full"
          : "stub";
    object = imports.has(OBJECT) ? host.object : "none";
    identity = host.identity && imports.has(IDENTITY) ? "full" : "none";
    const http = decl !== undefined && host.http;
    request = http && imports.has(REQUEST) ? "full" : "none";
    response = http && imports.has(RESPONSE) ? "full" : "none";
    names = [...imports]
      .filter((i) => !(i === COMPOSE && (compose !== "full" || w.compose)))
      .filter((i) => !(i === OBJECT && (object === "none" || w.object)))
      .filter((i) => !(i === IDENTITY && identity === "none"))
      .sort();
  } else {
    compose = host.compose === "full" ? "full" : "none";
    object = host.object;
    identity = host.identity ? "full" : "none";
    request = response = !host.http ? "none" : decl ? "full" : "trap";
    names = [
      HOST,
      ...(compose === "full" && !w.compose ? [COMPOSE] : []),
      ...(identity === "full" ? [IDENTITY] : []),
      ...(object !== "none" && !w.object ? [OBJECT] : []),
      ...(request === "full" ? [REQUEST] : []),
      ...(response === "full" ? [RESPONSE] : []),
    ].sort();
  }
  return {
    compose,
    object,
    identity,
    request,
    response,
    withheld: w,
    ...(decl ? { httpVerb: decl } : {}),
    interfaces: names,
  };
}

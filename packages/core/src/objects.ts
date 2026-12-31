import { anchoredForm, anchorOf, type BindingConfig } from "./binding.ts";
import { bodyTimeout, type Deadline, requestTimeout } from "./deadline.ts";
import { carriesRunsAs } from "./frame.ts";
import { type etagMaker, parseObject } from "./json.ts";
import type { NativeRegistry } from "./native.ts";
import { checkedHeaders, logSafe, routeKey } from "./path.ts";
import { admits, parseStored, parseVerbStored, parseWritten, type Rules } from "./policy.ts";
import { badParam, problem } from "./problem.ts";
import { admitsAll, type Props } from "./props.ts";
import { refuseReserved, refuseUnknown } from "./queryParams.ts";
import { type Dim, type Quota, quotaProblem, usageOf } from "./quota.ts";
import {
  mintVersion,
  nextSecret,
  OWNER_ONLY,
  ownerOnlyOrNarrower,
  retiredOf,
  type Secrets,
  shownSecret,
} from "./secrets.ts";
import { judgeObject, type SiteRegistry } from "./siteChecks.ts";
import { CASCADE_REFUSED, CASCADE_RUNS_AS } from "./texts.ts";
import type {
  Access,
  Json,
  MaybePromise,
  ObjectPolicy,
  ObjectStore,
  Principal,
  PrincipalProvider,
  SecretRef,
  Stored,
  VerbHeader,
} from "./types.ts";
import { inScope, SCOPE_DETAIL, type WriteScope } from "./writeScope.ts";

export type ObjectsCtx = {
  store: ObjectStore;
  provider: PrincipalProvider;
  maxBytes: number;
  maxShapeChildren: number;
  // Records one verb query call may examine (ADR 0031 section 6).
  queryExaminedLimit: number;
  maxPathBytes: number;
  // ADR 0030: present only while the host configured a backend.
  secrets?: Secrets;
  // The secret this context serves, by name; the path it is served with is then the record's internal key. Set by
  // secretsRoot.ts alone.
  secret?: string;
  props: Props;
  writable: boolean;
  vary: string;
  etag: ReturnType<typeof etagMaker>;
  binding: BindingConfig;
  // The prefix clients see, for URI references the core writes and refusals that name a request; `base` routes.
  publicBase: string;
  // ADR 0033: the owner caps, frozen at construction.
  quota: Quota;
  // The request's deadline (#240); every store call goes through its gate.
  dl: Deadline;
  // The request's write scope; undefined is no scope. Required so a context built without it fails to compile.
  writeScope: WriteScope | undefined;
  // ADR 0040: the host's native verbs, frozen at construction; absent when none were registered.
  native?: NativeRegistry;
  // Present when the host registered at least one site check (ADR 0049).
  site?: SiteRegistry;
  siteCheckTimeMs: number;
};

export const FAIL = Symbol("store failure");
export const ATTEMPTS = 3;
export const DEFAULT_RULES = parseStored(undefined, null) as Rules;
export const PRIVATE = (ctx: Pick<ObjectsCtx, "vary">) => ({
  "cache-control": "private",
  vary: ctx.vary,
});
// A failure seen once the deadline has passed is the deadline's (504), not the store's (503).
export const unavailable = (dl?: Deadline) =>
  dl?.expired() ? requestTimeout() : problem(503, "unavailable");

// Stored size of a policy. It is kept re-serialized, and a verb's is merged from several requests.
export const policyBytes = (policy: ObjectPolicy): number =>
  new TextEncoder().encode(JSON.stringify(policy)).length;

// The one read/write authority decision, shared by the data plane and the object imports. No access read is a
// free path: the caller would own it, so both are admitted. undefined is an unparseable stored policy: fail closed.
export function decide(acc: Pick<Access, "owner" | "policy"> | undefined, p: Principal) {
  const rules = acc ? parseStored(acc.policy, acc.owner) : DEFAULT_RULES;
  if (!rules) return undefined;
  const owner = acc ? acc.owner : p.sub;
  return {
    rules,
    owner,
    canRead: !acc || admits(rules.read, p, owner),
    canWrite: !acc || admits(rules.write, p, owner),
  };
}

const sizeOf = (members: Record<string, Json>) =>
  new TextEncoder().encode(JSON.stringify(members)).length;

// What one write adds to its owner: `n` objects, and `bytes`, below 0 when the object shrinks.
export type Growth = { n: number; bytes: () => number };

// The capped dimensions the first of `steps` that does not fit would take past their caps (ADR 0033), the writes for
// `owner` being made in that order. It reads the owner's usage once, and only when a step grows a dimension that has a
// cap. FAIL is a store failure.
export function objectsOver(
  ctx: ObjectsCtx,
  owner: string | null,
  steps: readonly Growth[],
): MaybePromise<Dim[] | typeof FAIL> {
  const { objects, objectBytes } = ctx.quota;
  const sized = steps.map((s) => fixedGrowth(s.n, objectBytes === undefined ? 0 : s.bytes()));
  if (!sized.some((s) => (objects !== undefined && s.n > 0) || s.bytes() > 0)) return [];
  return after(objectUsage(ctx, owner), (u) => (u === FAIL ? FAIL : overCaps(ctx, u, sized)));
}

// A measured growth. Built here, so that it holds two numbers and nothing of the write it came from.
export const fixedGrowth = (n: number, bytes: number): Growth => ({ n, bytes: () => bytes });

export type Usage = { n: number; bytes: number };

// The owner's usage. FAIL is a store failure.
export const objectUsage = (
  ctx: ObjectsCtx,
  owner: string | null,
): MaybePromise<Usage | typeof FAIL> =>
  after(
    guard(() =>
      ctx.dl.gate((o) => (ctx.store.usage as NonNullable<typeof ctx.store.usage>)(owner, o)),
    ),
    (raw) => (raw === FAIL ? undefined : usageOf(raw, "objects")) ?? FAIL,
  );

// The capped dimensions the first of `steps` that does not fit on `u` would take past their caps.
export function overCaps(ctx: ObjectsCtx, u: Usage, steps: readonly Growth[]): Dim[] {
  const { objects, objectBytes } = ctx.quota;
  let { n, bytes } = u;
  for (const s of steps) {
    const grows = objectBytes === undefined ? 0 : s.bytes();
    n += s.n;
    bytes += grows;
    const out: Dim[] = [];
    if (objects !== undefined && s.n > 0 && n > objects) out.push("objects");
    if (objectBytes !== undefined && grows > 0 && bytes > objectBytes) out.push("objectBytes");
    if (out.length > 0) return out;
  }
  return [];
}

// A tag that cannot be computed (key import failed) is a 503 like a store failure, never a partial answer.
const tagOf = (
  ctx: ObjectsCtx,
  ...a: Parameters<ObjectsCtx["etag"]>
): Promise<string | typeof FAIL> => ctx.etag(...a).catch(() => FAIL);

function allowFor(ctx: ObjectsCtx): string {
  return ctx.writable ? "GET, HEAD, PUT, DELETE, OPTIONS" : "GET, HEAD, OPTIONS";
}

export const methodNotAllowed = (allow: string) => problem(405, "method-not-allowed", { allow });

// `_cascade` on an object, verb or verb property path (Objects draft, "Object Binding"): true when the DELETE of an object
// asks that no verb go with it. Decided from the request alone. Dropping the name anywhere else would ignore a guard the
// client relies on, so it is refused there; OPTIONS reads no query.
export function asksNoCascade(
  method: string,
  url: URL,
  onObject: boolean,
  writable: boolean,
): boolean | Response {
  const sent = url.searchParams.getAll("_cascade");
  if (sent.length === 0 || method === "OPTIONS") return false;
  const refuse = (detail: string) => badParam("_cascade", detail);
  // The token is advertised with a writable object store alone.
  if (!writable) return refuse("unrecognized query parameter _cascade");
  if (!onObject || method !== "DELETE")
    return refuse("query parameter _cascade applies only to the DELETE of an object");
  return (
    sent.every((v) => v === "refuse") ||
    refuse("query parameter _cascade takes only the value refuse")
  );
}

export async function serveObject(
  ctx: ObjectsCtx,
  request: Request,
  principal: Principal,
  path: string,
  noCascade = false,
): Promise<Response> {
  const m = request.method;
  if (m === "OPTIONS")
    return new Response(null, { status: 204, headers: { allow: allowFor(ctx) } });
  const writes = (m === "PUT" || m === "DELETE") && ctx.writable;
  // A write is refused for its caller and its scope first (below), as it is without a parameter.
  const reserved = refuseReserved(new URL(request.url));
  if (reserved && !writes) return reserved;
  if (m === "GET" || m === "HEAD") return get(ctx, request, principal, path);
  if (writes) {
    // Every refusal that depends on nothing stored comes before any store call (ADR 0005 step 1).
    const anon = refuseAnon(ctx, principal);
    if (anon) return anon;
    // Decided from the path alone, before the body or any store call, so it is the same for every stored state.
    if (!inScope(ctx.writeScope, path))
      return problem(403, "forbidden", {}, { detail: SCOPE_DETAIL.outside });
    if (reserved) return reserved;
    if (m === "DELETE") return retrying(() => del(ctx, request, principal, path, noCascade));
    const body = await readPut(ctx, request, ctx.maxBytes);
    if (body instanceof Response) return body;
    // A shared name depends on configuration alone, so it is refused before any store call, readable or not.
    const gov = ctx.props.at(path);
    if (
      !body.tooLarge &&
      [...Object.keys(body.members), ...body.removes].some((n) => gov.get(n)?.scope === "shared")
    ) {
      return problem(403, "forbidden");
    }
    return retrying(() => put(ctx, request, principal, path, body, gov));
  }
  return methodNotAllowed(allowFor(ctx));
}

export function refuseAnon(ctx: ObjectsCtx, p: Principal): Response | null {
  return ctx.provider.configured && p.sub === null
    ? problem(401, "unauthorized", {
        "www-authenticate": ctx.provider.challenge,
        vary: ctx.vary,
      })
    : null;
}

// A lost compare-and-swap re-decides from the read, authority first (ADR 0005 step 5).
export async function retrying(attempt: () => Promise<Response | null>): Promise<Response> {
  for (let n = 0; n < ATTEMPTS; n++) {
    const r = await attempt();
    if (r) return r;
  }
  return problem(409, "conflict");
}

export const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof (v as { then?: unknown } | null)?.then === "function";

// Continues on a value at once and on a promise when it settles, so a `sync` store gives a synchronous import.
export const after = <T, R>(v: MaybePromise<T>, f: (t: T) => MaybePromise<R>): MaybePromise<R> =>
  isThenable(v) ? Promise.resolve(v as Promise<T>).then(f) : f(v as T);

// A store call that throws or rejects is FAIL: never allow, never the non-reader answer.
export function guard<T>(call: () => MaybePromise<T>): MaybePromise<T | typeof FAIL> {
  try {
    const v = call();
    return isThenable(v)
      ? Promise.resolve(v as Promise<T>).then(
          (x) => x,
          () => FAIL,
        )
      : v;
  } catch {
    return FAIL;
  }
}

export const readAccess = (ctx: ObjectsCtx, path: string) =>
  guard(() =>
    ctx.dl.gate((o) => (ctx.store.getAccess ?? ctx.store.getObject).call(ctx.store, path, o)),
  );

// The ancestor-creation guard (ADR 0027 section 8): one fixed detail, so the answer names no object and no owner.
export const CLAIM_DETAIL = "this path cannot be created here; resubmitting will not succeed";
const FOREIGN_LIMIT = 1000;

// The host's answer on a create (ADR 0050). It depends on the caller and the path alone, never on what is stored.
export const CREATE_DETAIL = "this server does not let this caller create an object here";
function hostAdmits(ctx: ObjectsCtx, p: Principal, path: string): boolean {
  const { mayCreate } = ctx.binding;
  if (!mayCreate) return true;
  if (p.sub === null) return false;
  try {
    // The claims are a Map, which a freeze does not protect, so the host gets its own.
    const v: unknown = mayCreate(Object.freeze({ ...p, claims: new Map(p.claims) }), path);
    // A promise refuses; its rejection must not end the process.
    if (isThenable(v)) Promise.resolve(v).catch(() => {});
    return v === true;
  } catch {
    return false;
  }
}

// Right before a create, after every other refusal. "refused" is the host's answer. "claimed" for a foreign object below
// and for a tree past the bound; "lost" for a failed or malformed read, which is never a pass.
export function foreignCheck(
  ctx: ObjectsCtx,
  p: Principal,
  path: string,
): MaybePromise<"clear" | "refused" | "claimed" | "lost"> {
  if (!hostAdmits(ctx, p, path)) return "refused";
  if (!ctx.binding.guard) return "clear";
  // An anonymous caller owns nothing; creates by one are refused before this point.
  if (p.sub === null) return "claimed";
  const sub = p.sub;
  const below = ctx.store.foreignBelow;
  if (typeof below !== "function") return "lost";
  return after(
    guard(() => ctx.dl.gate((o) => below.call(ctx.store, path, sub, FOREIGN_LIMIT, o))),
    (v) => {
      if (v === "none") return "clear";
      return v === "found" || v === "bound" ? "claimed" : "lost";
    },
  );
}

const BIRTH_DETAIL =
  "a new secret is its owner's alone: leave $policy out, and share the secret with a later PUT";

const claimed = () => problem(409, "ancestor-claim", {}, { detail: CLAIM_DETAIL });

// Every verb anchored at `path`, all pages, each checked like a candidates answer. undefined: a read failed or an
// entry is malformed (503). A store that pages without end is cut off rather than followed. With `first` it stops at
// the first page holding a verb. A sync store gives a synchronous answer.
const MAX_ANCHORED_PAGES = 10_000;
export function anchoredVerbs(
  ctx: ObjectsCtx,
  path: string,
  first = false,
): MaybePromise<VerbHeader[] | undefined> {
  const { verbs } = ctx.binding;
  const out: VerbHeader[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  // The listing's answer once `page` ends it, else undefined and `cursor` names the next one.
  const take = (page: unknown): { heads: VerbHeader[] | undefined } | undefined => {
    const failed = { heads: undefined };
    if (page === FAIL) return failed;
    try {
      const items = (page as { items?: unknown } | null)?.items;
      const next = (page as { next?: unknown }).next;
      const heads = checkedHeaders(items);
      // A stored owner that is neither a string nor null, or a policy that does not parse, is malformed.
      for (const h of heads) {
        if (
          (h.owner !== null && typeof h.owner !== "string") ||
          typeof h.version !== "string" ||
          !parseVerbStored(h.policy)
        )
          return failed;
      }
      out.push(...heads);
      if (next === undefined || (first && out.length > 0)) return { heads: out };
      if (typeof next !== "string" || seen.has(next)) return failed;
      seen.add(next);
      cursor = next;
      return undefined;
    } catch {
      return failed;
    }
  };
  // A loop, not recursion, so many synchronous pages do not grow the stack.
  const walk = (): MaybePromise<VerbHeader[] | undefined> => {
    while (pages++ < MAX_ANCHORED_PAGES) {
      const at = cursor;
      const page = guard(() =>
        ctx.dl.gate((o) =>
          (verbs.anchored as NonNullable<typeof verbs.anchored>)(anchoredForm(path), at, o),
        ),
      );
      if (isThenable(page)) {
        return page.then((v) => {
          const end = take(v);
          return end ? end.heads : walk();
        }) as Promise<VerbHeader[] | undefined>;
      }
      const end = take(page);
      if (end) return end.heads;
    }
    return undefined;
  };
  return walk();
}

// No caller may delete a native verb, so one anchored at `path` keeps its object.
export const nativeAnchored = (ctx: ObjectsCtx, path: string): boolean =>
  ctx.native?.all().some((h) => anchorOf(h.pattern) === path) ?? false;

// The DELETE decision on the object as read, shared by DELETE and the `object` import. undefined is an unparseable
// stored policy: fail closed. No access read is a free path, where nothing is admitted and nothing is readable.
export function deleteRight(acc: Pick<Access, "owner" | "policy"> | undefined, p: Principal) {
  const rules = acc ? parseStored(acc.policy, acc.owner) : DEFAULT_RULES;
  if (!rules) return undefined;
  return {
    rules,
    canRead: !!acc && admits(rules.read, p, acc.owner),
    canDelete: !!acc && admits(rules.delete, p, acc.owner),
  };
}

export const notFound = (ctx: ObjectsCtx, detail?: string) =>
  problem(404, "not-found", PRIVATE(ctx), detail === undefined ? {} : { detail });

export const tagsOf = (h: string | null) => (h === null ? null : h.split(",").map((s) => s.trim()));
export const weak = (t: string) => t.replace(/^W\//, "");

// RFC 9110 13.1.1 and 13.1.2 against the current ETag, or null when nothing is stored. A caller who may not
// read has no representation to name, so If-Match never matches and an If-None-Match tag never hits;
// If-None-Match `*` still means "exists".
function ifMatchFails(req: Request, current: string | null, hidden: boolean): boolean {
  const im = tagsOf(req.headers.get("if-match"));
  return !!im && (hidden || current === null || !(im.includes("*") || im.includes(current)));
}
function ifNoneMatchHits(req: Request, current: string | null, hidden: boolean): boolean {
  const inm = tagsOf(req.headers.get("if-none-match"));
  return (
    !!inm &&
    current !== null &&
    (inm.includes("*") || (!hidden && inm.some((t) => weak(t) === current)))
  );
}
const preconditionFails = (r: Request, current: string | null, hidden: boolean) =>
  ifMatchFails(r, current, hidden) || ifNoneMatchHits(r, current, hidden);
const hasPrecondition = (r: Request) => r.headers.has("if-match") || r.headers.has("if-none-match");

// The members `p` receives (ADR 0018 section 4): stored ones its property read admits, then inherited values
// and defaults. A fault on any ancestor is FAIL: the walk never hands the question to a farther holder. It chains
// through `after`, so a `sync` store gives a synchronous answer for the imports. `only` narrows the inherited
// names to one, so an import's read of a name never fails on another name's ancestor. `rules` is `ctx.props.at(path)`
// where the caller has it already.
export function represent(
  ctx: ObjectsCtx,
  path: string,
  o: Stored,
  p: Principal,
  owner: string | null,
  only?: string,
  rules?: ReturnType<Props["at"]>,
): MaybePromise<{ members: Record<string, Json>; declared: boolean } | typeof FAIL> {
  if (ctx.secret !== undefined) return { members: shownSecret(o.members), declared: false };
  const gov = rules ?? ctx.props.at(path);
  if (gov.size === 0) return { members: o.members, declared: false };
  const out = Object.entries(o.members).filter(([k]) => {
    const g = gov.get(k);
    return !g || (g.scope === "instance" && admitsAll(g.read, p, owner));
  });
  // A stored member the caller may not read counts as absent, so the walk can serve it from an ancestor.
  const shown = new Set(out.map(([k]) => k));
  const want = [...gov.values()].filter(
    (g) => g.scope === "instance" && g.inherit && !shown.has(g.name) && (only ?? g.name) === g.name,
  );
  const found = new Map<string, Json>();
  const finish = () => {
    for (const g of want) {
      if (found.has(g.name)) out.push([g.name, found.get(g.name) as Json]);
      else if (g.default !== undefined && admitsAll(g.read, p, owner))
        out.push([g.name, g.default]);
    }
    return { members: Object.fromEntries(out), declared: true };
  };
  // Folds one ancestor into `found`; FAIL stops the walk.
  const visit = (h: Stored | undefined | typeof FAIL, at: string): typeof FAIL | undefined => {
    if (h === FAIL) return FAIL;
    if (!h) return;
    const hd = decide(h, p);
    if (!hd) return FAIL;
    if (!hd.canRead) return;
    const hgov = ctx.props.at(at);
    for (const g of want) {
      if (found.has(g.name) || !Object.hasOwn(h.members, g.name)) continue;
      const hg = hgov.get(g.name);
      // The holder's own declaration and the child's read are both judged against the holder's owner.
      if (
        (!hg || (hg.scope === "instance" && admitsAll(hg.read, p, h.owner))) &&
        admitsAll(g.read, p, h.owner)
      ) {
        found.set(g.name, h.members[g.name] as Json);
      }
    }
  };
  // A loop while the store answers at once, so a `sync` store's stack does not grow with depth.
  const walk = (from: string): MaybePromise<ReturnType<typeof finish> | typeof FAIL> => {
    for (let at = from; at !== "/" && !want.every((g) => found.has(g.name)); ) {
      at = at.slice(0, at.lastIndexOf("/")) || "/";
      const h = guard(() => ctx.dl.gate((o) => ctx.store.getObject(at, o)));
      if (isThenable(h)) {
        const here = at;
        return Promise.resolve(h as Promise<Stored | undefined | typeof FAIL>).then((v) =>
          visit(v, here) === FAIL ? FAIL : walk(here),
        );
      }
      if (visit(h as Stored | undefined | typeof FAIL, at) === FAIL) return FAIL;
    }
    return finish();
  };
  return walk(path);
}

// The server's own handling of an object takes no parameter.
const refuseStray = (req: Request) => refuseUnknown(new URL(req.url), "object");

export async function get(
  ctx: ObjectsCtx,
  req: Request,
  p: Principal,
  path: string,
): Promise<Response> {
  let o: Stored | undefined;
  try {
    o = await ctx.dl.gate((s) => ctx.store.getObject(path, s));
  } catch {
    return unavailable(ctx.dl);
  }
  if (!o) return notFound(ctx);
  const d = decide(o, p);
  if (!d) return unavailable(ctx.dl);
  const { rules } = d;
  if (!d.canRead) return notFound(ctx);
  const stray = refuseStray(req);
  if (stray) {
    // Another caller may get a 404 here, so no shared cache may replay it.
    for (const [k, v] of Object.entries(PRIVATE(ctx))) stray.headers.set(k, v);
    return stray;
  }
  const rep = await represent(ctx, path, o, p, d.owner);
  if (rep === FAIL) return unavailable(ctx.dl);
  // By the called path, as a verb route is. A covered read is serialized once, so what is judged is what is sent, and
  // judged before any tag or precondition: a refusal is never a 304 or a 412.
  const covered = ctx.site?.covering(path.slice(1), "get");
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (covered) {
    body = new TextEncoder().encode(JSON.stringify(rep.members));
    const rejected = await judgeObject(ctx, covered, { path, caller: p, output: body });
    if (rejected) return rejected;
  }
  // The tag covers what this caller receives, so a member it cannot read never moves its tag.
  const etag = await tagOf(ctx, path, rep.members, o.owner, o.policy);
  if (etag === FAIL) return unavailable(ctx.dl);
  // An answer only some principals get must not be replayed to another from a shared cache.
  const extra = rules.publicRead && !rep.declared ? {} : PRIVATE(ctx);
  if (ifMatchFails(req, etag, false)) return problem(412, "precondition-failed", extra);
  if (ifNoneMatchHits(req, etag, false)) {
    return new Response(null, { status: 304, headers: { etag, ...extra } });
  }
  return new Response(body ?? JSON.stringify(rep.members), {
    headers: { "content-type": "application/json", etag, ...extra },
  });
}

type PutBody =
  | { tooLarge: true }
  | {
      tooLarge: false;
      members: Record<string, Json>;
      removes: string[];
      policy?: ObjectPolicy;
      removePolicy: boolean;
      owners: unknown[];
      // A secret's value, which secretsRoot.ts alone sets: kept apart from the members, which are what the store holds.
      value?: string;
    };

export const essence = (t: string) => t.split(";", 1)[0]?.trim().toLowerCase() ?? "";

// Exactly one media type (token/token with optional parameters), so a comma-joined list never matches.
export const MEDIA_TYPE =
  /^\s*([!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+)(\s*;\s*[!#$%&'*+.^_`|~0-9a-z-]+=([!#$%&'*+.^_`|~0-9a-z-]+|"([^"\\]|\\.)*"))*\s*$/i;

// Source is stored and served as UTF-8, so bytes that do not decode are refused, before authority, as the data plane refuses them.
export const utf8 = (b: Uint8Array): string | undefined => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    return undefined;
  }
};
// The JSON media types of draft §object-noun; this server does not advertise binary-values.
export function isJsonType(header: string | null): boolean {
  const t = MEDIA_TYPE.exec(header ?? "")?.[1]?.toLowerCase();
  return (
    utf8Only(header) &&
    (t === "application/json" || t === "text/json" || (t?.endsWith("+json") ?? false))
  );
}

// The body is decoded as UTF-8, so a type naming another charset is refused rather than misread.
export function utf8Only(header: string | null): boolean {
  const cs = /;\s*charset\s*=\s*"?([^";\s]*)/i.exec(header ?? "")?.[1]?.toLowerCase();
  return cs === undefined || cs === "utf-8";
}

// null: over `cap`, stopped reading. `refuse` may end the read early with a response. A body still arriving when
// the request deadline passes is cancelled and answers `bodyTimeout()` (#240).
export async function readBytes(
  req: Request,
  cap: number,
  dl: Deadline,
  refuse?: (chunk: Uint8Array) => Response | undefined,
): Promise<Uint8Array | Response | null> {
  // One buffer, grown as bytes arrive and never past `cap`: what is held follows the bytes read, not the number of
  // chunks, and a small body never reserves a large one. The reserve can be up to twice the bytes read, within `cap`
  // (#828).
  let buf = new Uint8Array(0);
  let size = 0;
  const reader = req.body?.getReader();
  const LOST = Symbol("deadline");
  let late = dl.expired();
  // Ends the read now pending. Each read has its own promise, so nothing collects on a long-lived one.
  let wake: ((lost: typeof LOST) => void) | undefined;
  const onAbort = () => {
    late = true;
    wake?.(LOST);
  };
  if (!late) dl.signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (reader) {
      const got = await new Promise<typeof LOST | Awaited<ReturnType<typeof reader.read>>>(
        (resolve, reject) => {
          wake = resolve;
          // Both outcomes of a losing read are taken here, so its rejection is never unhandled.
          reader.read().then(resolve, reject);
          // Queued behind the read, so a read that has already settled is taken first.
          if (late) Promise.resolve(LOST).then(resolve);
        },
      );
      if (got === LOST || dl.expired()) {
        // Never awaited, here or below: a stalled source may never answer a cancel.
        reader.cancel().catch(() => {});
        return bodyTimeout();
      }
      const { done, value } = got;
      if (done) break;
      const r = refuse?.(value);
      if (r) {
        reader.cancel().catch(() => {});
        return r;
      }
      const end = size + value.byteLength;
      // Oversize is answered after authority and preconditions, so stop reading rather than hold it all.
      if (end > cap) {
        reader.cancel().catch(() => {});
        return null;
      }
      if (end > buf.length) {
        const grown = new Uint8Array(Math.min(cap, Math.max(end, buf.length * 2)));
        grown.set(buf.subarray(0, size));
        buf = grown;
      }
      // Copied on arrival: the source may reuse the chunk's memory for the next one.
      buf.set(value, size);
      size = end;
    }
  } finally {
    dl.signal.removeEventListener("abort", onAbort);
  }
  return buf.length === size ? buf : buf.slice(0, size);
}

async function readPut(ctx: ObjectsCtx, req: Request, cap: number): Promise<Response | PutBody> {
  const json = isJsonType(req.headers.get("content-type"));
  // An unlabeled or non-JSON body is refused as soon as it is known to be non-empty (415 depends on nothing stored).
  const bytes = await readBytes(req, cap, ctx.dl, (c) =>
    !json && c.byteLength > 0 ? problem(415, "invalid-input") : undefined,
  );
  if (bytes === null) return { tooLarge: true };
  if (bytes instanceof Response) return bytes;
  const bad = problem(400, "invalid-input");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return bad;
  }
  const obj = parseObject(text);
  if (!obj) return bad;
  const members: Record<string, Json> = {};
  const owners: unknown[] = [];
  const removes: string[] = [];
  let policy: ObjectPolicy | undefined;
  let removePolicy = false;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "$policy") {
      removePolicy = v === null;
      if (!removePolicy) {
        const written = parseWritten(v);
        if (typeof written === "string") {
          return problem(400, "invalid-input", {}, { detail: written });
        }
        policy = written;
      }
    } else if (k === "$owner") {
      if (v === null) return bad;
      owners.push(v); // a non-string never matches, so it is a 403 once authority is known
    } else if (k.startsWith("$") || k.startsWith("@")) return bad;
    else if (v === null) removes.push(k);
    else
      Object.defineProperty(members, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
  }
  return {
    tooLarge: false,
    members,
    removes,
    ...(policy ? { policy } : {}),
    removePolicy,
    owners,
  };
}

// The stored members at the access read's version; null when the object moved since.
export function membersAt(
  ctx: ObjectsCtx,
  path: string,
  acc: Access | Stored,
): MaybePromise<Record<string, Json> | null | typeof FAIL> {
  const held = (acc as Partial<Stored>).members;
  if (held) return held;
  return after(
    guard(() => ctx.dl.gate((o) => ctx.store.getObject(path, o))),
    (o) => (o === FAIL ? FAIL : o?.version === acc.version ? o.members : null),
  );
}

// The tag of what `p` would GET, so a hidden member never moves a precondition's answer; null when the object
// moved since the access read.
async function currentTag(
  ctx: ObjectsCtx,
  path: string,
  acc: Access | Stored,
  p: Principal,
): Promise<string | null | typeof FAIL> {
  const m = await membersAt(ctx, path, acc);
  return m === FAIL || m === null ? m : tagFrom(ctx, path, acc, m, p);
}

async function tagFrom(
  ctx: ObjectsCtx,
  path: string,
  acc: Access | Stored,
  m: Record<string, Json>,
  p: Principal,
  rules?: ReturnType<Props["at"]>,
): Promise<string | typeof FAIL> {
  const rep = await represent(ctx, path, { ...acc, members: m }, p, acc.owner, undefined, rules);
  return rep === FAIL ? FAIL : tagOf(ctx, path, rep.members, acc.owner, acc.policy);
}

export async function put(
  ctx: ObjectsCtx,
  req: Request,
  p: Principal,
  path: string,
  body: PutBody,
  // The rules depend on configuration and the path alone, so a write decided again keeps them.
  gov = ctx.props.at(path),
): Promise<Response | null> {
  const acc = await readAccess(ctx, path);
  if (acc === FAIL) return unavailable(ctx.dl);
  const d = decide(acc, p);
  if (!d) return unavailable(ctx.dl);
  const { owner, canRead, canWrite } = d;
  // An object with no recorded owner is owned by the anonymous identity, as for the `owner` matcher (§ownership).
  const isOwner = p.sub === owner;
  // A policy removal at a free path is absent: there is nothing to remove.
  const removePolicy = !body.tooLarge && body.removePolicy && !!acc;
  const claimsPolicy = !body.tooLarge && (!!body.policy || removePolicy);
  const removes = body.tooLarge ? [] : body.removes;
  // Every named member needs its write acl, set or removed, so a refusal never depends on presence.
  const names = body.tooLarge ? [] : [...Object.keys(body.members), ...removes];
  const refuses = (who: string | null) =>
    names.some((n) => {
      const g = gov.get(n);
      return !!g && !admitsAll(g.write, p, who);
    });
  if (!body.tooLarge) {
    // Ownership is fixed: only the owner may restate it, and only the owner may set `$policy`. At a free path,
    // and for a caller who may not read, the answer is the free path's: the caller would be the owner there.
    const fresh = !acc || !canRead;
    if (!body.owners.every((o) => (fresh ? o === p.sub : isOwner && o === owner))) {
      return problem(403, "forbidden");
    }
    if (acc && canWrite && claimsPolicy && !isOwner && canRead) return problem(403, "forbidden");
  }
  // Writing `$policy` alone is the owner's `manage` action: no `write` or `read` grant is needed, and the other
  // members are kept (§representations). `$owner` is a member, so it makes the PUT an ordinary one.
  const policyOnly =
    !!acc &&
    isOwner &&
    !body.tooLarge &&
    claimsPolicy &&
    names.length === 0 &&
    body.value === undefined &&
    body.owners.length === 0;
  if (acc && canRead && !canWrite && !policyOnly) return problem(403, "forbidden");
  // A refused non-reader gets what a free path gives; where that is success, not-found.
  const claims = claimsPolicy || (!body.tooLarge && body.owners.length > 0);
  const asFree =
    !acc || (!policyOnly && !canRead && (!canWrite || (claims && !isOwner) || refuses(owner)));
  // At a free path, and for a refused non-reader, the caller would be the owner.
  if (refuses(asFree ? p.sub : owner)) return problem(403, "forbidden");
  const secret = ctx.secret !== undefined;
  // A creating policy lets nobody but the owner in, so nobody else can use a secret before its owner shares it
  // (ADR 0030 section 5). A refused non-reader gets it as at a free name.
  if (secret && asFree && !body.tooLarge && body.policy && !ownerOnlyOrNarrower(body.policy)) {
    return problem(400, "invalid-input", {}, { detail: BIRTH_DETAIL });
  }
  // After the authority above and before the preconditions. A refused non-reader gets it too, as a free path would give
  // it, so the answer says nothing of the object.
  const stray = refuseStray(req);
  if (stray) return stray;
  // One read of the stored members serves the precondition's tag, `final`, the size and the merge. A refused
  // precondition or a body over the cap is answered without it unless the tag needs it.
  let kept: Record<string, Json> = {};
  let loaded = false;
  const load = async () => {
    const m = await membersAt(ctx, path, acc as Access);
    if (m !== FAIL && m !== null) {
      kept = m;
      loaded = true;
    }
    return m;
  };
  const live = !asFree && !!acc;
  const needTag = live && canRead && hasPrecondition(req);
  let tag: string | null = null;
  if (needTag) {
    const m = await load();
    if (m === FAIL) return unavailable(ctx.dl);
    if (m === null) return null;
    const t = await tagFrom(ctx, path, acc as Access, kept, p, gov);
    if (t === FAIL) return unavailable(ctx.dl);
    tag = t;
  } else if (live) tag = ""; // a non-reader has no tag to match
  if (preconditionFails(req, asFree ? null : tag, !asFree && !canRead)) {
    return problem(412, "precondition-failed");
  }
  if (body.tooLarge) return problem(413, "object-too-large");
  // A refused non-reader runs the free path's checks below as the creator, in the free path's order, and ends in
  // not-found only where the free path would go on to the write.
  const phantom = asFree && !!acc;
  const absent = !acc || phantom;
  if (live && !loaded) {
    const m = await load();
    if (m === FAIL) return unavailable(ctx.dl);
    if (m === null) return null;
  }
  if (names.some((n) => gov.get(n)?.final && Object.hasOwn(kept, n))) {
    return problem(409, "property-final");
  }
  // fromEntries defines own properties, so a member named `__proto__` stays data.
  const gone = new Set(removes);
  // A write that sets a secret's value names the version it minted.
  const minted = secret && body.value !== undefined ? mintVersion() : undefined;
  const { members, sweep } = secret
    ? nextSecret(kept, body.members, minted)
    : {
        members: Object.fromEntries([
          ...Object.entries(kept).filter(([k]) => !gone.has(k)),
          ...Object.entries(body.members),
        ]),
        sweep: [],
      };
  // A body that only removes shrinks the object, so it is never refused for size (as an import's removal is not).
  // A value write adds `version`, so it is measured too.
  const sets = Object.keys(body.members).length > 0 || minted !== undefined;
  const measured = sets ? sizeOf(members) : undefined;
  if (measured !== undefined && measured > ctx.maxBytes) {
    return problem(413, "object-too-large");
  }
  // Only a policy written now is measured: a kept one passed when it was written, a removed one shrinks.
  if (!removePolicy && body.policy && policyBytes(body.policy) > ctx.maxBytes) {
    return problem(413, "object-too-large");
  }
  const policy = removePolicy
    ? undefined
    : (body.policy ??
      (phantom ? undefined : acc?.policy) ??
      (secret && absent ? OWNER_ONLY : undefined));
  const next = { owner: phantom ? p.sub : owner, members, ...(policy ? { policy } : {}) };
  // Representation and tag come before the write: a failure answers 503 for a write that did not land. Judged
  // against the policy about to be written: an owner who removes their own read access gets no tag (§non-reader).
  const headers: Record<string, string> = { "content-type": "application/json" };
  // What a caller who may not read the result is told: of an object what it sent, of a secret the new version alone.
  let shown: Record<string, Json> = body.members;
  if (secret) shown = minted === undefined ? {} : { version: minted };
  const written = parseStored(next.policy, next.owner);
  // A refused non-reader runs it too, for the 503 a free path can give here; its result is discarded.
  if ((!policyOnly || secret) && written && admits(written.read, p, next.owner)) {
    const shape = { ...next, version: "" };
    const rep = await represent(ctx, path, shape, p, next.owner, undefined, gov);
    if (rep === FAIL) return unavailable(ctx.dl);
    const t = await tagOf(ctx, path, rep.members, next.owner, next.policy);
    if (t === FAIL) return unavailable(ctx.dl);
    if (!phantom) {
      headers.etag = t;
      shown = rep.members;
    }
  }
  const claim = async () => {
    if (!absent) return undefined;
    const c = await foreignCheck(ctx, p, secret ? `/${ctx.secret}` : path);
    if (c === "lost") return unavailable(ctx.dl);
    if (c === "refused") return problem(403, "forbidden", {}, { detail: CREATE_DETAIL });
    return c === "claimed" ? claimed() : undefined;
  };
  const room = async () => {
    const over = await objectsOver(ctx, next.owner, [
      {
        n: absent ? 1 : 0,
        // A new object holds only what this request sent. An updated one also holds the store's own nested values, which
        // may have changed since they were measured above.
        bytes: () => (absent ? (measured ?? sizeOf(members)) : sizeOf(members) - sizeOf(kept)),
      },
    ]);
    if (over === FAIL) return unavailable(ctx.dl);
    return over.length > 0 ? quotaProblem(over) : undefined;
  };
  // A secret's ancestor claim is its last refusal (ADR 0030 section 4).
  for (const refusal of secret ? [room, claim] : [claim, room]) {
    const r = await refusal();
    if (r) return r;
  }
  if (phantom) return notFound(ctx);
  // A DELETE under way removes the record at the version it marked, so this write would be lost after its answer.
  if (secret && minted === undefined && kept.deleting === true) {
    return problem(409, "conflict", {}, { detail: DELETING_DETAIL });
  }
  const secrets = ctx.secrets as Secrets;
  const name = `/${ctx.secret}`;
  const ref = { path: name, version: minted as string };
  // The backend first: a failure stores nothing and never falls back to the object store.
  if (minted !== undefined) {
    try {
      await ctx.dl.gate((o) => secrets.backend.put(ref, body.value as string, o));
    } catch {
      // It may have stored the value before it failed, and no record names it.
      await discard(ctx, ref);
      return unavailable(ctx.dl);
    }
  }
  let v: string | false;
  try {
    v =
      (await ctx.dl.gate((o) => ctx.store.putObject?.(path, next, acc ? acc.version : null, o))) ??
      false;
  } catch {
    if (minted !== undefined && acc) await fenceOff(ctx, path, acc, kept, ref.version);
    return unavailable(ctx.dl);
  }
  if (v === false) {
    if (minted !== undefined) await discard(ctx, ref);
    return null;
  }
  if (sweep.length > 0) await sweepRetired(ctx, path, next, v, sweep);
  if (policyOnly && !secret) return new Response(null, { status: 204 });
  const status = acc ? 200 : 201;
  const covered = ctx.site?.covering(path.slice(1), "get");
  if (!covered) return new Response(JSON.stringify(shown), { status, headers });
  // The write stands whatever the hooks say, so anything but an acceptance drops the representation, never an error.
  const bare = () => new Response(null, { status: acc ? 204 : 201 });
  // A `prepare` on `:get` is how the site is set up, not an event, so it is not logged.
  if (covered.prepares.length > 0) return bare();
  const sent = new TextEncoder().encode(JSON.stringify(shown));
  if (await judgeObject(ctx, covered, { path, caller: p, output: sent })) {
    console.error(
      `restact: siteChecks withheld the representation in a write's response: ${logSafe(path.slice(1))}`,
    );
    return bare();
  }
  return new Response(sent, { status, headers });
}

// After a rotation whose record write failed without a clear answer. It may have landed, or may still land, so no read
// shows that the new value can go. Writing the earlier record again at the version it was read at does: once that
// succeeds, the failed write must lose its own compare-and-set. Anything else leaves the value, which is never resolved
// unless the record names it. A create has no record to write again, so its value stays.
async function fenceOff(
  ctx: ObjectsCtx,
  key: string,
  { owner, policy, version: read }: Access,
  kept: Record<string, Json>,
  version: string,
) {
  const retired = [...retiredOf(kept), version];
  const same = { owner, members: { ...kept, retired }, ...(policy ? { policy } : {}) };
  const v = await guard(() => ctx.dl.gate((o) => ctx.store.putObject?.(key, same, read, o)));
  if (typeof v === "string") await sweepRetired(ctx, key, same, v, retired);
}

// Removes a value from the backend and says whether that is confirmed. A failure is dropped, so a backend's message
// never reaches a response or a log. Past the deadline the call is made without the aborted signal and not awaited.
async function discard(ctx: ObjectsCtx, ref: SecretRef): Promise<boolean> {
  const backend = (ctx.secrets as Secrets).backend;
  try {
    if (ctx.dl.expired()) {
      void Promise.resolve(backend.delete(ref)).catch(() => {});
      return false;
    }
    await ctx.dl.gate((o) => backend.delete(ref, o));
    return true;
  } catch {
    return false;
  }
}
const discardAll = (ctx: ObjectsCtx, versions: string[]) =>
  Promise.all(versions.map((version) => discard(ctx, { path: `/${ctx.secret}`, version })));

// After a committed write: removes the values the record no longer names, then drops from it the versions whose removal
// is confirmed. Best effort, and never changes the answer: a version that stays listed goes with a later write or the
// secret's DELETE.
async function sweepRetired(
  ctx: ObjectsCtx,
  key: string,
  next: Omit<Stored, "version">,
  version: string,
  retired: string[],
) {
  const gone = await discardAll(ctx, retired);
  const left = retired.filter((_, i) => !gone[i]);
  if (left.length === retired.length) return;
  const { retired: _all, ...members } = next.members;
  const tidy = { ...next, members: left.length > 0 ? { ...members, retired: left } : members };
  await guard(() => ctx.dl.gate((o) => ctx.store.putObject?.(key, tidy, version, o)));
}

const DELETING_DETAIL =
  "the secret is being deleted: send DELETE again to finish, or set a value to keep the secret";

// Every value the secret had goes, then its record (ADR 0030 section 6). The record is first marked by a
// compare-and-set, so a DELETE that lost to another write has removed nothing, and until it ends only a write that sets a
// value is taken. A backend failure leaves the marked record, which reads as before, and a retry finishes.
async function dropSecret(ctx: ObjectsCtx, key: string, acc: Access | Stored) {
  const m = await membersAt(ctx, key, acc);
  if (m === FAIL) return unavailable(ctx.dl);
  if (m === null) return null;
  const versions = retiredOf(m);
  if (typeof m.version === "string") versions.push(m.version);
  let at = acc.version;
  if (versions.length > 0 && m.deleting !== true) {
    const { owner, policy } = acc;
    const marked = { owner, members: { ...m, deleting: true }, ...(policy ? { policy } : {}) };
    const v = await guard(() => ctx.dl.gate((o) => ctx.store.putObject?.(key, marked, at, o)));
    if (v === FAIL) return unavailable(ctx.dl);
    if (typeof v !== "string") return null;
    at = v;
  }
  if ((await discardAll(ctx, versions)).includes(false)) return unavailable(ctx.dl);
  const done = await guard(() => ctx.dl.gate((o) => ctx.store.deleteObject?.(key, at, o)));
  if (done === FAIL) return unavailable(ctx.dl);
  if (done) return new Response(null, { status: 204 });
  if (versions.length === 0) return null;
  // Another DELETE finished first, or a write set a new value and is decided on anew.
  const now = await guard(() => ctx.dl.gate((o) => ctx.store.getObject(key, o)));
  if (now === FAIL) return unavailable(ctx.dl);
  return now ? null : new Response(null, { status: 204 });
}

// The most verbs one refused DELETE names; the README states it.
const MAX_BLOCKING_VERBS = 16;
export async function del(
  ctx: ObjectsCtx,
  req: Request,
  p: Principal,
  path: string,
  noCascade: boolean,
): Promise<Response | null> {
  const acc = await readAccess(ctx, path);
  if (acc === FAIL) return unavailable(ctx.dl);
  const right = deleteRight(acc, p);
  if (!right) return unavailable(ctx.dl);
  // An absent path, or one the caller may neither read nor delete, is 404 whatever preconditions it carries.
  const { rules, canRead } = right;
  if (!acc) return notFound(ctx);
  if (!right.canDelete) return canRead ? problem(403, "forbidden") : notFound(ctx);
  // Under strict binding the verbs anchored here go with the object (ADR 0027 section 7), so none is left for a
  // later creator of the path to inherit. The caller must own each, as `DELETE …:verb/code` requires.
  let listed: VerbHeader[] = [];
  if (ctx.binding.mode === "strict") {
    // A native verb anchored here refuses the cascade as an unowned verb does.
    const nativeHere = nativeAnchored(ctx, path);
    const heads = nativeHere ? [] : await anchoredVerbs(ctx, path);
    if (!heads) return unavailable(ctx.dl);
    // Removing a verb on an existing object needs write authority on it, besides owning the verb.
    if (
      (nativeHere || heads.length > 0) &&
      (nativeHere ||
        !ctx.binding.verbs.delete ||
        !admits(rules.write, p, acc.owner) ||
        heads.some((h) => h.owner !== p.sub))
    )
      return canRead ? problem(403, "forbidden") : notFound(ctx);
    listed = heads;
  }
  const stray = refuseStray(req);
  if (stray) return stray;
  let tag: string | null = null;
  if (hasPrecondition(req)) {
    const t = canRead ? await currentTag(ctx, path, acc, p) : "";
    if (t === FAIL) return unavailable(ctx.dl);
    if (t === null) return null;
    tag = t;
  }
  if (preconditionFails(req, tag, !canRead)) return problem(412, "precondition-failed");
  if (ctx.secret !== undefined) return dropSecret(ctx, path, acc);
  // A verb that lends its owner's authority goes only by a request that names it (ADR 0027 section 7), and with
  // `_cascade=refuse` no verb goes.
  let blocking: VerbHeader[];
  try {
    blocking = listed.filter((h) => carriesRunsAs(h) || noCascade);
  } catch {
    return unavailable(ctx.dl);
  }
  if (blocking.length > 0)
    return problem(409, "object-binding", PRIVATE(ctx), {
      detail: noCascade ? CASCADE_REFUSED : CASCADE_RUNS_AS,
      restact_blocking_verbs: blocking.slice(0, MAX_BLOCKING_VERBS).map(routeKey),
    });
  // In one step where the store has it, so a deploy that lands meanwhile loses nothing: its new anchor version refuses
  // the whole delete. Else verbs first: a failure part-way leaves the object with fewer verbs, never a verb on an
  // absent object. With `_cascade=refuse` nothing is listed here, and deleteObject at the same version refuses that
  // deploy too and can remove no verb, one stored without moving the version included.
  const { verbs } = ctx.binding;
  const atOnce =
    !noCascade &&
    ctx.binding.mode === "strict" &&
    typeof verbs.deleteBound === "function" &&
    typeof verbs.delete === "function" &&
    verbs.anchors === ctx.store;
  for (const h of atOnce ? [] : listed) {
    const gone = await guard(
      () =>
        ctx.dl.gate((o) =>
          (verbs.delete as NonNullable<typeof verbs.delete>)(h.pattern, h.name, h.version, o),
        ) ?? false,
    );
    if (gone === FAIL) return unavailable(ctx.dl);
    if (gone !== true) return null;
  }
  let done: boolean;
  try {
    done = atOnce
      ? (await ctx.dl.gate((o) => verbs.deleteBound?.({ path, version: acc.version }, o))) === true
      : ((await ctx.dl.gate((o) => ctx.store.deleteObject?.(path, acc.version, o))) ?? false);
  } catch {
    return unavailable(ctx.dl);
  }
  return done ? new Response(null, { status: 204 }) : null;
}

// A field value is visible ASCII, space and tab (RFC 9110 5.5); Fetch refuses only NUL, CR and LF, so check both.
export function legalHeader(v: string): boolean {
  if (!/^[\t\x20-\x7e]*$/.test(v)) return false;
  try {
    new Headers().set("x-check", v);
    return true;
  } catch {
    return false;
  }
}

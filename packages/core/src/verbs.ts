import { type AdmissionCtx, chargedRead, enterBody, type Slot } from "./admit.ts";
import type { Flight } from "./artifact.ts";
import {
  bindingDecision,
  isFullAuthority,
  isOperator,
  isRootScope,
  refuseRootScope,
  refuseUnanchorable,
} from "./binding.ts";
import { rootTree } from "./callTree.ts";
import type { Deadline } from "./deadline.ts";
import { RequestTimeout, requestTimeout } from "./deadline.ts";
import type { ExecutorContext, Executors } from "./executors.ts";
import {
  COMPOSE,
  effectiveGrants,
  type HostGrants,
  IDENTITY,
  isHttpVerb,
  OBJECT,
  withheld,
} from "./grants.ts";
import { GRANTS, type HttpConfig, isToken } from "./http.ts";
import type { IdemCtx } from "./idempotency.ts";
import type { IdentityCtx } from "./identity.ts";
import {
  MAX_SOURCE,
  outputHeaders,
  resolve,
  serveInvoke,
  tagged,
  verbTag,
  wasmLimits,
} from "./invoke.ts";
import { cut, parseObject, sha256Hex } from "./json.ts";
import {
  essence,
  FAIL,
  guard,
  isJsonType,
  legalHeader,
  MEDIA_TYPE,
  notFound,
  type ObjectsCtx,
  PRIVATE,
  policyBytes,
  readBytes,
  refuseAnon,
  retrying,
  unavailable,
  utf8,
  utf8Only,
} from "./objects.ts";
import {
  ACCESSOR,
  ACCESSOR_KIND,
  bestHead,
  concreteRoute,
  type ObjectRoute,
  parseRoute,
  RESERVED,
  routeKey,
} from "./path.ts";
import { admits, fullVerbPolicy, parseVerbStored, parseVerbWritten } from "./policy.ts";
import { badParam as bad, problem } from "./problem.ts";
import {
  ANY_QUERY,
  formDecode,
  isQueryName,
  isUtf8Param,
  rawPairs,
  storedQuery,
} from "./queryParams.ts";
import { type Dim, quotaProblem, usageOf } from "./quota.ts";
import type { AskRefused } from "./refuseSubject.ts";
import { serveSeal, withoutStoredSeals } from "./seal.ts";
import { type Lookup, nameOf } from "./secretLookup.ts";
import { RESERVED_DETAIL, SEAL } from "./secrets.ts";
import { TOKEN } from "./settle.ts";
import {
  CREATE_OR_EDIT,
  DELEGATED_CODE,
  DELEGATED_POLICY,
  NATIVE_KEY,
  NATIVE_NO_CODE,
  NATIVE_SHADOW,
  RUNS_AS_ANON,
  RUNS_AS_CLEARS_GATE,
  RUNS_AS_HELD,
  RUNS_AS_OWNER_ONLY,
  RUNS_AS_TOKEN,
  RUNS_AS_VALUE,
  RUNS_AS_WARNING,
  SHARED_LINK_WARNING,
  UNAVAILABLE,
  UPLOAD_PRECONDITION,
} from "./texts.ts";
import { offeredTo, type TrustedAuthor, untrustedAuthorWarning } from "./trustedAuthor.ts";
import type {
  ArtifactHash,
  ArtifactStore,
  Json,
  ObjectPolicy,
  Principal,
  VerbHeader,
  VerbLog,
  VerbRecord,
  VerbRunner,
  VerbStore,
  WasmVerbDriver,
} from "./types.ts";
import { allHeaders } from "./verbList.ts";
import {
  HEAP,
  MAX_DESCRIPTION,
  MAX_FUEL,
  MAX_MEMORY,
  MAX_WALL_MS,
  MIN_HEAP,
  producesOf,
  type Rec,
  replaced,
  sameJson,
  typeList,
  UI_TYPE,
  WASM,
  withoutImports,
} from "./verbRecord.ts";
import { readVerbSchema } from "./verbSchema.ts";
import { SCHEMES, type Scheme } from "./webhook.ts";
import {
  ANONYMOUS,
  checkReference,
  SHARED_SECRET_WARNING,
  type StoredVerify,
  shownVerify,
  storedVerify,
  type WebhooksCtx,
} from "./webhookDeploy.ts";

export type VerbsCtx = ObjectsCtx & {
  // The correlation ids given to driver calls (ADR 0023 section 5).
  executors: Executors;
  verbs: VerbStore;
  verbsWritable: boolean;
  // `mayReplaceCode` below, carried here because this module imports invoke.ts.
  mayReplaceCode: typeof mayReplaceCode;
  // The feature tokens the core advertises; a deployed verb may require only these.
  features: readonly string[];
  // What this host can grant any verb (ADR 0025); the tokens above and every verb's bindings read it.
  grants: HostGrants;
  // Present when identity is configured (ADR 0028).
  identity?: IdentityCtx;
  // Whose code may run with a caller's authority (ADR 0052).
  trustedAuthor?: TrustedAuthor;
  // Whom the host refuses (ADR 0051); asked before a verb runs as its owner.
  refuseSubject?: AskRefused;
  // The request's applied-scope cell (core.fetch); a replayed answer overwrites it with the stored original's scope.
  applied?: { text: string | null };
  base: string;
  runner: VerbRunner;
  // Present when components can be deployed: a driver and an artifact store.
  // `builds` holds the compiles in flight, one per component and pin (ADR 0015 section 6).
  wasm?: { driver: WasmVerbDriver; artifacts: ArtifactStore; builds: Map<string, Flight> };
  // Present when `verb-http-handler` is advertised: the request-header ceiling (ADR 0011 section 2).
  http?: HttpConfig;
  // Present when the host configured `webhooks` (ADR 0032): `verify` and `verify_secret` are recognized.
  webhooks?: WebhooksCtx;
  log?: VerbLog;
  // One invocation tree's log budget (ADR 0007).
  maxTreeLogLines: number;
  maxTreeLogBytes: number;
  // ADR 0039: the six accessor names are routes, not reserved words.
  accessors: boolean;
  // Present when the host configured `idempotency` (ADR 0029).
  idempotency?: IdemCtx;
  // Absent when the host turned admission off (ADR 0036).
  admission?: AdmissionCtx;
  // True when a principal provider is configured, so driver calls carry a caller tree; independent of `admission`.
  keyed?: boolean;
  // Read once at construction: a frame's fuel is held to the verb's wall (see `wasmLimits`).
  fuelClamped: boolean;
  // The driver's output cap, read once at construction; shown for components.
  maxOutputBytes?: number;
};

type Route = Extract<ObjectRoute, { kind: "verb" }>;
// What a deploy's validate or compile call stands for in `Core.executorContext`: owner null until the stored record is
// read, which is after validation (ADR 0015 section 3), so a redeploying grantee is never named the owner. `own` then
// relabels the calls the frame made with the owner the write keeps. `calls` are those calls' ids.
type DeployFrame = Omit<ExecutorContext, "depth"> & { calls: string[] };
const deployFrame = (r: { pattern: string; name: string }, p: Principal): DeployFrame => ({
  route: routeKey(r),
  owner: null,
  caller: p.sub,
  calls: [],
});
// Run on every attempt: a retry that finds the record gone relabels to the deployer, who becomes its owner.
function own(
  ctx: VerbsCtx,
  frame: DeployFrame,
  cur: { owner: string | null } | undefined,
  p: Principal,
) {
  const owner = cur ? cur.owner : p.sub;
  for (const id of frame.calls) ctx.executors.relabel(id, { owner });
}
type Decision =
  | Response
  | {
      write: Rec | "delete";
      status: number;
      body?: unknown;
      afterWrite?: () => Promise<void>;
      // Set for a create or replace under strict binding: the write is tied to the anchor version this attempt read.
      anchor?: { path: string; version: string };
    };

// Only declarations this core implements; anything else is refused (§deployment).
const PARAMS = new Set([
  "verb",
  "kind",
  "wall_ms",
  "mem_mb",
  "exec",
  "produces",
  "requires",
  "lang",
  "description",
  "input_schema",
  "output_schema",
  "compose",
  "object",
  "event",
  "llm",
  "webhook",
]);
// The grant flags (§deployment, "Capability grants"). This core implements the first two capabilities, on a host that
// grants them (`unimplemented`). The protocol defines the others, so their `deny` is accepted, with nothing to
// withhold, and their `allow` is refused.
const GRANT_FLAGS = ["compose", "object"] as const;
const ABSENT_FLAGS = ["event", "llm", "webhook"] as const;
// Whether this host implements none of a capability (ADR 0025 section 5): the three the core lacks, compose where no
// compose call can run a child, and object where not even a read binds. A read-tier host implements object.
const unimplemented = (host: HostGrants, k: (typeof GRANT_FLAGS | typeof ABSENT_FLAGS)[number]) =>
  k === "compose" ? host.compose !== "full" : k === "object" ? host.object === "none" : true;
// Recognized only while `verb-http-handler` is advertised (ADR 0011 section 3).
const HTTP_PARAMS = new Set([
  "http",
  "request_headers",
  "request_query",
  "http_produces",
  "redirects",
]);

// A parameter's value still percent-encoded; the caller has refused a repeated name already.
function rawParam(url: string, name: string): string | undefined {
  return rawPairs(new URL(url)).find(([key]) => formDecode(key) === name)?.[1];
}
const SERVER_TYPES = ["application/problem+json", "application/problem+xml", "text/event-stream"];
const MAX_HTTP_LIST = 16;
const serverOnly = (produces: string | null) =>
  produces && SERVER_TYPES.includes(essence(produces))
    ? bad("produces", "parameter produces is a type only the server sends")
    : undefined;
// The list an HTTP verb stores: the declared `produces`, then the `http_produces` types. A default is not stored.
const storedTypes = (produces: string | null, more: readonly string[]) =>
  typeList(produces ? [produces] : [], more);
// restactd's MAX_DECLARED_CALLS (ADR 0010 section 1).
const MAX_CALLS = 256;
const MAX_WASM_MEM_MB = MAX_MEMORY / (1024 * 1024);
// A component is held to the smaller of the core's object cap and the driver's own.
const componentCap = (ctx: VerbsCtx) =>
  Math.min(ctx.maxBytes, (ctx.wasm as NonNullable<VerbsCtx["wasm"]>).driver.maxComponentBytes);
const MiB = 1024 * 1024;
const PROPS = {
  code: ["GET", "HEAD", "PUT", "DELETE"],
  policy: ["GET", "HEAD", "PUT"],
  meta: ["GET", "HEAD"],
} as const;

// The property a route names, or null: the bare verb, a name that is no property here, or a further segment.
const propertyOf = (r: Route) =>
  !r.extra && r.prop !== undefined && Object.hasOwn(PROPS, r.prop)
    ? (r.prop as keyof typeof PROPS)
    : null;

// No verb property defines a query parameter, so any name is refused (§verb-properties): dropping one would ignore what
// the client asked for. Decided from the request alone, so the answer says nothing of the verb. The name only: a value
// may be a credential. OPTIONS reads no query.
export function refusePropertyQuery(method: string, url: URL, r: Route): Response | undefined {
  if (method === "OPTIONS" || !propertyOf(r)) return undefined;
  const [name] = url.searchParams.keys();
  return name === undefined ? undefined : bad(name, `unrecognized query parameter ${name}`);
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const forbidden = (ctx: ObjectsCtx) => problem(403, "forbidden", PRIVATE(ctx));

type Head = Omit<VerbHeader, "version">;
const LIMITS = ["maxDurationSeconds", "maxInputBytes", "maxMemoryBytes"] as const;
const entryOf = (h: Head, ctx: VerbsCtx) => {
  // What the frame enforces, so the descriptor shows the parse of a stored `httpVerb` and the interfaces this host gives
  // (ADR 0025). `grants` is the deploy's own record of a withheld grant; discovery shows it as `interfaces`.
  // A stored `world` is dropped (ADR 0010 section 7); other stored declaration members pass through as stored.
  const eff = effectiveGrants(h, ctx.grants);
  // Copied key by key, so a throwing `httpVerb` getter is never read here (listedTo and runVerb hold such a record).
  const { imports: _imports, capabilities, requiresFeatures } = h.declarations;
  // `runsAsBy` is the subject that opted in, which discovery never shows (ADR 0038 section 4).
  // `role` is only ever computed, so a stored one never passes through.
  const taken = [
    "httpVerb",
    "grants",
    "world",
    "imports",
    "capabilities",
    "requiresFeatures",
    "runsAsBy",
    "role",
    "produces",
  ];
  // A held record's opt-in is hidden where the token is off, as httpVerb and verify are.
  if (!ctx.features.includes(RUNS_AS_TOKEN)) taken.push("runsAs");
  const rest = Object.fromEntries(
    Object.keys(h.declarations)
      .filter((k) => !taken.includes(k))
      .map((k) => [k, (h.declarations as Record<string, unknown>)[k]]),
  );
  const stored =
    capabilities && typeof capabilities === "object" && !Array.isArray(capabilities)
      ? (capabilities as Record<string, unknown>)
      : {};
  // A limit is shown only as invoke reads it: a number.
  const limits = Object.fromEntries(
    LIMITS.flatMap((k) => (typeof stored[k] === "number" ? [[k, stored[k]]] : [])),
  );
  // A component runs under the driver's own formula, not the stored numbers (ADR 0015 section 5).
  if (ctx.wasm && Array.isArray(_imports)) {
    const { maxComputeUnits, ...held } = wasmLimits({ ...ctx, wasm: ctx.wasm }, stored);
    // A core that composes gives each frame its own fuel, so rule 3 forbids advertising a budget (restactd#1503).
    Object.assign(limits, held, ctx.features.includes("composition") ? {} : { maxComputeUnits });
    // A script's heap keeps its output below the cap, so only a component shows it.
    if (ctx.maxOutputBytes !== undefined) limits.maxOutputBytes = ctx.maxOutputBytes;
  }
  // A record written around the deploy may repeat a token; it is shown as the deploy stores it (#47).
  const req = Array.isArray(requiresFeatures)
    ? {
        requiresFeatures: [
          ...new Set(requiresFeatures.filter((t) => typeof t === "string")),
        ].sort(),
      }
    : {};
  // A view is a stored function that produces the UI type. The name check keeps a record written around the deploy
  // route from tagging an accessor or a lifecycle hook as a navigation entry.
  const view =
    h.declarations.kind === "function" &&
    typeof h.declarations.produces === "string" &&
    essence(h.declarations.produces) === UI_TYPE &&
    !RESERVED.test(h.name);
  const produces = producesOf(h.declarations, Array.isArray(_imports));
  return {
    route: routeKey(h),
    verb: {
      name: h.name,
      // Named ahead of `rest`, which repeats it, so `produces` follows it whether declared or a default.
      ...("kind" in rest ? { kind: rest.kind } : {}),
      ...(produces === undefined ? {} : { produces }),
      ...rest,
      ...(view ? { role: "view" } : {}),
      ...req,
      // Without verb-http-handler the descriptor names no HTTP parameters, whatever a shared store holds.
      ...(eff.httpVerb && ctx.features.includes("verb-http-handler")
        ? {
            httpVerb: {
              ...eff.httpVerb,
              ...(ctx.webhooks && shownVerify(h.declarations)
                ? { verify: shownVerify(h.declarations) }
                : {}),
            },
          }
        : {}),
      capabilities: { ...limits, interfaces: [...eff.interfaces] },
    },
  };
};
// The gated capabilities this core implements, each grant flag with its interface.
const GATED = { compose: COMPOSE, object: OBJECT } as const;
// The entry, its owner and, in `grants`, the flags of the gated capabilities the verb is granted: one body for every
// reader.
const metaOf = (h: Head, ctx: VerbsCtx) => {
  const entry = entryOf(h, ctx);
  return {
    ...entry,
    ...(h.owner === null ? {} : { owner: h.owner }),
    grants: GRANT_FLAGS.filter((f) => entry.verb.capabilities.interfaces.includes(GATED[f])),
  };
};
// The answer to a deploy or a code write: the verb's `meta` and, in `imports`, the interfaces of its `grants`
// (§deployment, "Capability grants"). No capability this core implements is withheld for want of a flag, so the answer
// never warns of one.
const deployedOf = (h: Head, ctx: VerbsCtx) => {
  const meta = metaOf(h, ctx);
  return { ...meta, imports: meta.grants.map((f) => GATED[f]) };
};
// A stored record this core did not write may hold declarations that are not an object (500, malformed) or getters
// that throw on read (503, a failed store read; ADR 0025 section 7). The classification lives here once, so no
// caller branches on a half-read record.
type Unread = 500 | 503;
const unread = (s: Unread, ctx: VerbsCtx) =>
  s === 503 ? unavailable(ctx.dl) : problem(500, "internal");

// The record's declarations object, read once, or why it cannot be used.
function declaredOf(h: Head): { decl: Record<string, unknown> } | Unread {
  try {
    const d: unknown = h.declarations;
    if (typeof d !== "object" || d === null || Array.isArray(d)) return 500;
    // A throwing httpVerb getter is a failed read for every caller of this helper, so none judges it as absent.
    void (d as Record<string, unknown>).httpVerb;
    return { decl: d as Record<string, unknown> };
  } catch {
    return 503;
  }
}

// ADR 0028 section 3: an owner that is neither a string nor null is a malformed record. No caller's subject equals one,
// so it is nobody's, and a replacement keeps the stored owner, so none repairs it.
const badOwner = (h: { owner: unknown }) => h.owner !== null && typeof h.owner !== "string";

function descriptor(h: Head, ctx: VerbsCtx): ReturnType<typeof metaOf> | Unread {
  const d = declaredOf(h);
  if (typeof d === "number") return d;
  try {
    if (badOwner(h)) return 500;
    return metaOf(h, ctx);
  } catch {
    return 503;
  }
}

// The kind of a stored callee, or why it cannot be read: a callee that meta would refuse is refused the same way.
function calleeKind(h: Head, ctx: VerbsCtx): { kind: unknown } | Unread {
  const d = descriptor(h, ctx);
  if (typeof d === "number") return d;
  try {
    return { kind: (h.declarations as Record<string, unknown>).kind };
  } catch {
    return 503;
  }
}

// Without webhook-verification, or with it where the stored `verify` is malformed, a stored record that carries
// `verify` is not rewritten (ADR 0025 section 7): a replacement would drop the declaration or leave a verb that runs
// without the check.
// A record whose declarations are malformed cannot carry `verify`, so a repair over it proceeds; one whose getters
// throw is refused as a failed read, so a trap cannot hide the declaration.
function verifyHeld(cur: Head, ctx: VerbsCtx): Response | undefined {
  const d = declaredOf(cur);
  if (d === 503) return unavailable(ctx.dl);
  if (d === 500) return undefined;
  try {
    const hv = d.decl.httpVerb;
    if (typeof hv !== "object" || hv === null || !("verify" in hv)) return undefined;
  } catch {
    return unavailable(ctx.dl);
  }
  return problem(
    501,
    "unsupported-feature",
    {},
    { detail: "the stored verb needs webhook-verification, which this server does not run" },
  );
}

// Whether a record carries the runs-as-owner opt-in, read defensively: any value of `runsAs` counts, so a record this
// core did not write is never treated as caller-run. A getter that throws is a failed store read.
function carriesRunsAs(cur: Head): boolean | "unreadable" {
  try {
    return (cur.declarations as Record<string, unknown> | null | undefined)?.runsAs !== undefined;
  } catch {
    return "unreadable";
  }
}

// Without the token a record that carries the opt-in is not rewritten: a replacement would drop it or lend authority
// this host never agreed to (ADR 0038 section 1). A record with malformed declarations cannot carry it.
function runsAsHeld(cur: Head, ctx: VerbsCtx): Response | undefined {
  if (ctx.features.includes(RUNS_AS_TOKEN)) return undefined;
  const has = carriesRunsAs(cur);
  if (has === "unreadable") return unavailable(ctx.dl);
  return has ? problem(501, "unsupported-feature", {}, { detail: RUNS_AS_HELD }) : undefined;
}

// Only the owner replaces a verb that runs as its owner, or sets the opt-in (P l.1223-1224). A null owner or deployer
// never matches, so an unowned record is refused to everyone.
function runsAsReplacement(
  cur: Head,
  p: Principal,
  asks: boolean,
  ctx: VerbsCtx,
): Response | undefined {
  if (!ctx.features.includes(RUNS_AS_TOKEN)) return undefined;
  const has = carriesRunsAs(cur);
  if (has === "unreadable") return unavailable(ctx.dl);
  if (!(has || asks) || (p.sub !== null && p.sub === cur.owner)) return undefined;
  return problem(403, "forbidden", {}, { detail: RUNS_AS_OWNER_ONLY });
}

// A delegated credential holds less than its subject, so it never edits a verb that lends the subject's whole
// authority, even the subject's own verb; otherwise it could swap the code that runs with that authority.
function delegatedOnOwnerRun(
  cur: Head,
  p: Principal,
  detail: string,
  ctx: VerbsCtx,
  codeCall: boolean,
): Response | undefined {
  if (isFullAuthority(p)) return undefined;
  // A code call on a host without the option meets the hold's answer from the checks after this one. A policy write
  // is no run, so it stays refused here whether or not the option is on.
  if (codeCall && !ctx.features.includes(RUNS_AS_TOKEN)) return undefined;
  const has = carriesRunsAs(cur);
  // An unreadable record is refused as the stricter case: delegation-bound, not a store read failure.
  if (has === false) return undefined;
  return problem(403, "delegation-bound", {}, { detail });
}

// The replacement is built locally. Only reuse its key for strings, since coercing a malformed store
// value can run user code. Stored headers may have getters and are read in order.
function withReplacement(stored: VerbHeader[], self: VerbHeader): VerbHeader[] {
  if (stored.length === 0) return [self];
  const key =
    typeof self.pattern === "string" && typeof self.name === "string" ? routeKey(self) : undefined;
  return [...stored.filter((h) => routeKey(h) !== (key ?? routeKey(self))), self];
}

// ADR 0043: the owner each of a stored verb's exact edges reaches now, taken as a deploy takes it, so a code write is the
// calling verb's owner choosing again. A walk is made only where there are edges; one that fails is a failed store read.
async function edgeOwners(
  ctx: VerbsCtx,
  rec: Rec,
): Promise<{ callOwners?: Record<string, string> } | Response> {
  const keys: string[] = [];
  try {
    const graph = rec.declarations.callGraph;
    if (Array.isArray(graph)) {
      for (const e of graph) {
        if (typeof e?.verb === "string") keys.push(e.verb);
      }
    }
  } catch {
    return unavailable(ctx.dl);
  }
  if (!keys.length) return {};
  let stored: VerbHeader[];
  try {
    stored = await allHeaders(ctx.verbs, undefined, ctx.dl, ctx.native);
  } catch {
    return unavailable(ctx.dl);
  }
  const heads = withReplacement(stored, rec as unknown as VerbHeader);
  const pins: Record<string, string> = {};
  for (const verb of keys) {
    const t = concreteRoute(verb, ctx.maxPathBytes, ctx.accessors);
    const head = t && bestHead(heads, t.pattern, t.name);
    if (head && typeof head.owner === "string") pins[verb] = head.owner;
  }
  return Object.keys(pins).length ? { callOwners: pins } : {};
}

// The call graph of the definition `self`, about to be written with these edges: each callee's kind and owner now.
async function graphOf(
  ctx: VerbsCtx,
  self: VerbHeader,
  edges: ReadonlyMap<string, { pattern: string; name: string }>,
): Promise<{ graph: { verb: string; kind: string }[]; pins: Record<string, string> } | Response> {
  let stored: VerbHeader[];
  try {
    stored = await allHeaders(ctx.verbs, undefined, ctx.dl, ctx.native);
  } catch {
    return unavailable(ctx.dl);
  }
  // The definition being written resolves with its new kind, so an edge to itself is never judged by the old one.
  // A native verb is a callee as a stored one is (allHeaders merges it, less a stored header at its key).
  const heads = withReplacement(stored, self);
  const graph: { verb: string; kind: string }[] = [];
  const pins: Record<string, string> = {};
  const decl = self.declarations as Record<string, unknown>;
  // The declaration the write stores, stated or kept: an HTTP verb calls functions alone.
  const functionsOnly = decl.kind === "function" || decl.httpVerb !== undefined;
  for (const [verb, t] of [...edges].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const head = bestHead(heads, t.pattern, t.name);
    // The owner this edge reaches now: the calling verb's owner chooses it by saving the verb (ADR 0043).
    if (head && typeof head.owner === "string") pins[verb] = head.owner;
    const read = head && calleeKind(head, ctx);
    // An unreadable record refuses the write as meta answers it, not by guessing its kind.
    if (typeof read === "number") return unread(read, ctx);
    const callee = read?.kind;
    // Only a deployed action refuses a function's edge; a route that resolves to nothing is a function call.
    if (functionsOnly && callee !== undefined && callee !== "function") {
      return bad(
        "calls",
        "calls names an action, which a function cannot call",
        400,
        "invalid-call-graph",
      );
    }
    graph.push({
      verb,
      kind: functionsOnly || callee === "function" ? "function" : "action",
    });
  }
  return { graph, pins };
}

// An override's inherited edges, recorded again for the new definition as a deploy of it records them.
async function overrideEdges(ctx: VerbsCtx, rec: Rec): Promise<Rec | Response> {
  const edges = new Map<string, { pattern: string; name: string }>();
  try {
    const graph: unknown = rec.declarations.callGraph;
    if (graph === undefined) return rec;
    if (!Array.isArray(graph)) return problem(500, "internal");
    for (const e of graph) {
      const verb: unknown = e?.verb;
      const t = typeof verb === "string" && concreteRoute(verb, ctx.maxPathBytes, ctx.accessors);
      if (!t) return problem(500, "internal");
      edges.set(verb as string, t);
    }
  } catch {
    return unavailable(ctx.dl);
  }
  if (!edges.size) return rec;
  const g = await graphOf(ctx, rec as unknown as VerbHeader, edges);
  if (g instanceof Response) return g;
  return {
    ...rec,
    declarations: { ...rec.declarations, callGraph: g.graph },
    ...(Object.keys(g.pins).length ? { callOwners: g.pins } : {}),
  };
}

// Written beside codeBy in the same store write: only a principal with ADR 0027's full-authority mark wrote this code
// with its subject's whole authority, and a composed verb below a switch runs nothing else (ADR 0038 section 6).
const fullAuthorityMark = (p: Principal): { codeFullAuthority?: true } =>
  p.sub !== null && isFullAuthority(p) ? { codeFullAuthority: true } : {};

const policyOf = (h: Head) => ({
  ...(h.owner === null ? {} : { owner: h.owner }),
  ...fullVerbPolicy(h.policy),
});

// The caller's discovery listing: a verb is listed to whoever may read or execute it, and to its owner.
export async function verbEntries(ctx: VerbsCtx, p: Principal): Promise<unknown[] | Response> {
  let all: VerbHeader[];
  try {
    all = await allHeaders(ctx.verbs, undefined, ctx.dl, ctx.native);
  } catch {
    return unavailable(ctx.dl);
  }
  // A record whose declarations cannot be read is left out, not a reason to refuse the listing for everyone.
  return withoutStoredSeals(ctx, all).flatMap((h) => {
    try {
      if (!offeredTo(ctx, h, p)) return [];
    } catch {
      return [];
    }
    const e = descriptor(h, ctx);
    if (typeof e === "number") return [];
    const entry = { route: e.route, verb: e.verb };
    if (!ctx.features.includes("verb-owned-by-caller")) return [entry];
    // Whole ownership: the caller owns it and nobody else wrote its code or declarations; an unrecorded writer or
    // an anonymous caller fails closed.
    const own = p.sub !== null && h.owner === p.sub && h.codeBy === p.sub && h.declBy === p.sub;
    return [{ ...entry, ownedByCaller: own }];
  });
}

// ADR 0040 sections 9 and 10. Both read the route and the registry alone, so they come before the media type, the other
// parameters and the body, and never read the store. A removal is never refused as a shadow.
const nativeRefusal = (ctx: ObjectsCtx, detail: string) =>
  problem(403, "forbidden", PRIVATE(ctx), { detail });
function refuseNativeKey(ctx: ObjectsCtx, pattern: string, name: string): Response | null {
  return ctx.native?.has(pattern, name) ? nativeRefusal(ctx, NATIVE_KEY) : null;
}
function refuseNativeWrite(ctx: ObjectsCtx, pattern: string, name: string): Response | null {
  // The server's own name under a secrets mount, refused here with the other routes no deploy may take.
  if (ctx.secrets && name === SEAL) return nativeRefusal(ctx, RESERVED_DETAIL);
  if (!ctx.native) return null;
  if (ctx.native.has(pattern, name)) return nativeRefusal(ctx, NATIVE_KEY);
  return ctx.native.shadows(pattern, name) ? nativeRefusal(ctx, NATIVE_SHADOW) : null;
}

// The authority checks of `PUT …:verb/code`, shared by its handler and the failure-detail gate (ADR 0045 section 4).
// These depend on the route and the credential alone, so the handler answers them before the media type and the body.
function codeRouteRefusal(
  ctx: VerbsCtx,
  p: Principal,
  r: { pattern: string; name: string },
): Response | null {
  return (
    refuseRootScope(ctx, p, r.pattern) ??
    refuseUnanchorable(ctx, r.pattern) ??
    refuseNativeWrite(ctx, r.pattern, r.name)
  );
}

// What a code write at a route with no definition starts from: the inherited verb's record moved to the route and to the
// caller, or why there is nothing to override (restact/restact#344). It runs after the authority to create there is
// decided, and `write` on the inherited verb is never asked for.
async function overrideBase(
  ctx: VerbsCtx,
  p: Principal,
  r: { pattern: string; name: string },
): Promise<VerbRecord | Response> {
  const from = await readableDefinition(ctx, p, r, "code", CREATE_OR_EDIT);
  if (from instanceof Response) return from;
  const d = calleeKind(from, ctx);
  if (typeof d === "number") return unread(d, ctx);
  // A foreign record can hold an accessor of the wrong kind, which a dispatch to it answers 500 as well.
  const want = ACCESSOR.test(r.name) && ACCESSOR_KIND[r.name as keyof typeof ACCESSOR_KIND];
  if (want && d.kind !== want) return problem(500, "internal");
  const holds = heldAuthority(from);
  if (holds === "unreadable") return unavailable(ctx.dl);
  if (holds) {
    const detail = `the inherited verb ${holds}; create this definition with POST /act/modules`;
    return problem(409, "conflict", {}, { detail });
  }
  try {
    return overrideRecord(from, p, r);
  } catch {
    // A foreign record's getter that throws is a failed store read.
    return unavailable(ctx.dl);
  }
}

function overrideRecord(
  from: VerbRecord,
  p: Principal,
  r: { pattern: string; name: string },
): VerbRecord {
  const { policy: _policy, declBy: _declBy, ...rest } = from;
  return {
    ...rest,
    // Copied here, so a getter among them throws before anything else reads it.
    declarations: { ...from.declarations },
    pattern: r.pattern,
    owner: p.sub,
    ...(p.sub === null ? {} : { declBy: p.sub }),
    // The `write` rule stays behind, so the new definition's is its owner alone.
    policy: { ...fullVerbPolicy(from.policy), write: "owner" },
  };
}

// The authority of a stored verb that only a deployment can state, so a code write cannot carry it: the runs-as-owner
// opt-in, a webhook gate and a redirect grant. Any stored value of the three counts, whatever this server runs. A stored
// `grants` member is copied, since this core reads each one as withheld.
function heldAuthority(h: Head): string | undefined {
  const runsAs = carriesRunsAs(h);
  if (runsAs) return runsAs === "unreadable" ? runsAs : "runs as its owner";
  try {
    const hv = (h.declarations as Record<string, unknown>).httpVerb;
    if (typeof hv !== "object" || hv === null) return undefined;
    if ("verify" in hv) return "verifies webhooks";
    return ((hv as Record<string, unknown>).redirects ?? "none") === "none"
      ? undefined
      : "holds a redirect grant";
  } catch {
    return "unreadable";
  }
}

// And these read the stored record, `cur`. It writes nothing.
async function codeWriteDecision(
  ctx: VerbsCtx,
  p: Principal,
  r: { pattern: string; name: string },
  cur: Head | undefined,
) {
  const bound = await bindingDecision(ctx, p, r.pattern);
  if (!bound.ok) return bound.response;
  if (cur) {
    const rules = parseVerbStored(cur.policy);
    if (!rules) return unavailable(ctx.dl);
    if (!admits(rules.write, p, cur.owner)) return forbidden(ctx);
    const notOwner = runsAsReplacement(cur, p, false, ctx);
    if (notOwner) return notOwner;
    const delegatedCode = delegatedOnOwnerRun(cur, p, DELEGATED_CODE, ctx, true);
    if (delegatedCode) return delegatedCode;
  }
  // After every authority decision, so a caller who may not write learns nothing of the record's declarations.
  const cv = cur && ctx.webhooks ? storedVerify(cur.declarations) : undefined;
  let keptOnPut: string[] | undefined;
  if (cv === "unreadable") return unavailable(ctx.dl);
  const held = cur && (!ctx.webhooks || cv === "malformed") ? verifyHeld(cur, ctx) : undefined;
  if (held) return held;
  const raHeld = cur ? runsAsHeld(cur, ctx) : undefined;
  if (raHeld) return raHeld;
  if (cur && ctx.webhooks && typeof cv === "object") {
    // A replacement keeps verify (ADR 0032 section 4): the owner alone, the record is still a webhook verb, and
    // the reference is checked again.
    if (p.sub !== cur.owner) return forbidden(ctx);
    const broken = keptRecordInvariants(ctx, cur);
    if (broken) return broken;
    const checked = await keepChecks(
      { lookup: ctx.webhooks.lookup, dl: ctx.dl },
      p,
      routeKey(r),
      cur.owner,
      cur.policy,
      cv,
    );
    if (checked instanceof Response) return checked;
    keptOnPut = ["http", "verify", "verify_secret"];
  }
  // After the owner-only refusals above, so a caller they refuse does not learn that the record is malformed.
  if (cur && badOwner(cur)) return unread(500, ctx);
  return { bound, cv, keptOnPut };
}

// Whether this server would accept `PUT …:verb/code` for the definition `cur` from `p`, as far as authority goes.
export async function mayReplaceCode(ctx: VerbsCtx, p: Principal, cur: Head): Promise<boolean> {
  if (!ctx.verbsWritable || refuseAnon(ctx, p) || codeRouteRefusal(ctx, p, cur)) return false;
  return !((await codeWriteDecision(ctx, p, cur, cur)) instanceof Response);
}

const badSource = () => problem(400, "invalid-input", {}, { detail: "source is not UTF-8" });

// Script source is syntax-checked by `checkSource` once the other refusals are decided; a component is validated by
// the wasm driver before anything is stored.
function languageOf(ctx: VerbsCtx, contentType: string | null): Response | string {
  const t = essence(contentType ?? "");
  // Without a driver to validate it, a component is never accepted unchecked.
  if (t === "application/wasm") {
    return ctx.wasm
      ? t
      : problem(501, "unsupported-feature", {}, { detail: "application/wasm is not supported" });
  }
  if (t === "text/javascript" || t === "application/javascript") {
    // Stored as UTF-8, as the data plane's body is, so another charset is refused rather than misread.
    return utf8Only(contentType) ? "text/javascript" : problem(415, "invalid-input");
  }
  return problem(415, "unsupported-language");
}

// A runner that can parse refuses bad source before the write. A memory-limit outcome is the source nesting past the
// parser's stack, which only the deployer can fix, so it is a 422 too. Every other failure, and a throw, fail closed
// with nothing stored and no runner text.
async function checkSource(
  ctx: VerbsCtx,
  code: Uint8Array | null,
  who: DeployFrame,
): Promise<Response | undefined> {
  const validate = ctx.runner.validate;
  if (!validate || code === null) return undefined;
  // The caller has refused non-UTF-8 already, so this decode succeeds.
  const source = utf8(code) as string;
  let call: ReturnType<typeof ctx.executors.begin> | undefined;
  try {
    const { calls, ...base } = who;
    const c = ctx.executors.begin({ ...base, depth: 0 });
    call = c;
    calls.push(c.id);
    // The deployer, as a root: the key the deploy's admission charges.
    const tree = await rootTree(ctx.keyed, base.caller, c.id);
    const r = await ctx.dl.gate((o) =>
      validate.call(ctx.runner, source, { ...o, correlationId: c.id, tree }),
    );
    if (r.ok) return undefined;
    if (r.error.code === "syntax-error") {
      // Bounded, as every other detail is; the runner's message names a position near its start.
      return problem(422, "invalid-source", {}, { detail: cut(String(r.error.message), 1024) });
    }
    if (r.error.code === "memory-limit") {
      return problem(
        422,
        "invalid-source",
        {},
        { detail: "the runtime ran out of memory parsing the source" },
      );
    }
  } catch {
    // falls through to the closed refusal
  } finally {
    call?.end();
  }
  return unavailable(ctx.dl);
}

const allowedMethods = (ctx: VerbsCtx, methods: readonly string[]) => [
  ...methods.filter((m) => ctx.verbsWritable || m === "GET" || m === "HEAD"),
  "OPTIONS",
];

// The capped dimensions a deploy for `owner` would take past their caps (ADR 0033): `n` verbs and `bytes` of code more than
// it holds. One usage read, and only when the write grows a dimension that has a cap. FAIL is a store failure.
async function verbsOver(
  ctx: VerbsCtx,
  owner: string | null,
  n: number,
  bytes: number,
): Promise<Dim[] | typeof FAIL> {
  const q = ctx.quota;
  const countCap = n > 0 ? q.verbs : undefined;
  const byteCap = bytes > 0 ? q.verbBytes : undefined;
  if (countCap === undefined && byteCap === undefined) return [];
  const raw = await guard(() =>
    ctx.dl.gate((o) => (ctx.verbs.usage as NonNullable<typeof ctx.verbs.usage>)(owner, o)),
  );
  const u = raw === FAIL ? undefined : usageOf(raw, "verbs");
  if (!u) return FAIL;
  const out: Dim[] = [];
  if (countCap !== undefined && u.n + n > countCap) out.push("verbs");
  if (byteCap !== undefined && u.bytes + bytes > byteCap) out.push("verbBytes");
  return out;
}

// One registration, tied to the version its authority was decided on (ADR 0005). `decide` runs once per attempt, on
// fresh reads, and answers the binding, the verb's own policy and the call graph in that order.
function register(
  ctx: VerbsCtx,
  pattern: string,
  name: string,
  decide: (cur: VerbRecord | undefined) => Decision | Promise<Decision>,
): Promise<Response> {
  // No write path may reach a native key, whatever its caller checked before.
  const nk = refuseNativeKey(ctx, pattern, name);
  if (nk) return Promise.resolve(nk);
  return retrying(async () => {
    let cur: VerbRecord | undefined;
    try {
      cur = await ctx.dl.gate((o) => ctx.verbs.get(pattern, name, o));
    } catch {
      return unavailable(ctx.dl);
    }
    const d = await decide(cur);
    if (d instanceof Response) return d;
    // The backstop for a write path that skipped refuseNativeWrite; an owner may still remove a stored one.
    if (d.write !== "delete" && ctx.secrets && name === SEAL) {
      return nativeRefusal(ctx, RESERVED_DETAIL);
    }
    if (d.write !== "delete") {
      // Only a create or a code growth is charged, to the record's stored owner; a policy write keeps the code.
      const w = d.write as Rec;
      const over = await verbsOver(
        ctx,
        w.owner,
        cur ? 0 : 1,
        w.code.length - (cur ? cur.code.length : 0),
      );
      if (over === FAIL) return unavailable(ctx.dl);
      if (over.length > 0) return quotaProblem(over);
    }
    let done: string | boolean | undefined;
    const anchor = d.anchor as { path: string; version: string };
    try {
      done =
        d.write === "delete"
          ? await ctx.dl.gate((o) =>
              ctx.verbs.delete?.(pattern, name, (cur as VerbRecord).version, o),
            )
          : d.anchor
            ? // The anchor's version moves with the verb write, so a cascade that listed the object fails its delete.
              await ctx.dl.gate((o) =>
                ctx.verbs.putBound?.(d.write as Rec, cur ? cur.version : null, anchor, o),
              )
            : await ctx.dl.gate((o) =>
                ctx.verbs.put?.(d.write as Rec, cur ? cur.version : null, o),
              );
    } catch {
      return unavailable(ctx.dl);
    }
    if (done === false || done === undefined) return null;
    // The artifact is a cache of the record's build, so a failed put never undoes the deploy.
    // Only the deadline answers: any other failure of the cache write is ignored.
    try {
      await d.afterWrite?.();
    } catch (e) {
      if (e instanceof RequestTimeout) return requestTimeout();
    }
    return d.body === undefined ? new Response(null, { status: d.status }) : json(d.body, d.status);
  });
}

// A component over a script drops the script's memory limit (a heap cap), so it gets a fresh deploy's default; over a
// component its limits stay, since a code PUT carries no query limits.
function componentOver(cur: VerbRecord, imports: string[]): Rec["declarations"] {
  const d = withoutImports(cur.declarations);
  const c = d.capabilities;
  if (cur.lang === WASM || !c || typeof c !== "object" || Array.isArray(c))
    return { ...d, imports };
  const { maxMemoryBytes: _heap, ...rest } = c as Record<string, Json>;
  return { ...d, capabilities: rest, imports };
}

// ADR 0011 section 3: the HTTP parameters of a deploy, as the `httpVerb` declaration, or undefined for a verb that
// is not an HTTP verb.
function httpDeclaration(ctx: VerbsCtx, q: URLSearchParams, produces: string | null) {
  if (!ctx.http) return undefined;
  const flag = q.get("http");
  if (flag !== null && flag !== "true" && flag !== "false")
    return bad("http", "parameter http must be true or false");
  if (flag !== "true") {
    for (const k of ["request_headers", "request_query", "http_produces", "redirects"]) {
      if (q.has(k)) return bad(k, `parameter ${k} needs http=true`);
    }
    return undefined;
  }
  const raw = q.get("request_headers");
  const names = new Set<string>();
  const written = raw ? raw.split(",") : [];
  // The count comes first, over the names as written, so a long list is never reported as a ceiling miss.
  if (written.length > MAX_HTTP_LIST) {
    return bad("request_headers", `request_headers names more than ${MAX_HTTP_LIST} header fields`);
  }
  for (const n of written) {
    if (!isToken(n)) {
      return bad(
        "request_headers",
        "request_headers must be a comma-separated list of header field names",
      );
    }
    // One wording for the fixed deny and for a name outside the ceiling, so a refusal never says which is which.
    if (!ctx.http.ceiling.includes(n.toLowerCase())) {
      return bad(
        "request_headers",
        `request_headers: '${n}' is not in this server's request-header allowlist`,
      );
    }
    names.add(n.toLowerCase());
  }
  const entries = q.get("request_query")?.split(",") ?? [];
  // An empty value declares none; an empty entry among others is refused.
  if (entries.length === 1 && entries[0] === "") entries.pop();
  const query = entries.filter((n) => n !== ANY_QUERY);
  if (query.length > MAX_HTTP_LIST) {
    return bad("request_query", `request_query names more than ${MAX_HTTP_LIST} query parameters`);
  }
  if (!query.every(isQueryName)) {
    return bad(
      "request_query",
      "request_query must be a comma-separated list of * and names of 1 to 64 characters from A-Z a-z 0-9 . _ ~ -; input, access_token and names starting with _ are reserved",
    );
  }
  const refused = serverOnly(produces);
  if (refused) return refused;
  const extra = q.get("http_produces")?.split(",") ?? [];
  if (extra.length > MAX_HTTP_LIST) {
    return bad("http_produces", `parameter http_produces is over ${MAX_HTTP_LIST} types`);
  }
  for (const t of extra) {
    if (!(MEDIA_TYPE.test(t) && legalHeader(t)) || SERVER_TYPES.includes(essence(t))) {
      return bad("http_produces", "parameter http_produces must be media types a verb may send");
    }
  }
  const redirects = q.get("redirects") ?? "none";
  if (!(GRANTS as readonly string[]).includes(redirects)) {
    return bad("redirects", "parameter redirects must be none, same-origin or listed-origins");
  }
  return {
    requestHeaders: [...names].sort(),
    requestQuery: [...new Set(query), ...(entries.includes(ANY_QUERY) ? [ANY_QUERY] : [])],
    produces: storedTypes(produces, extra),
    redirects,
    // As sent, so a later redeploy that keeps the declaration can rebuild `produces`.
    ...(q.has("http_produces") ? { httpProduces: extra } : {}),
  };
}

// The record a code replacement writes: a verify it keeps is accepted by the subject who kept it (ADR 0032 section 4).
function kept(rec: Rec, cv: ReturnType<typeof storedVerify>, p: Principal): Rec {
  if (typeof cv !== "object" || cv.acceptedBy === p.sub) return rec;
  const d = rec.declarations as Record<string, Json>;
  const h = d.httpVerb as Record<string, Json>;
  return {
    ...rec,
    declarations: { ...d, httpVerb: { ...h, verify: { ...cv, acceptedBy: p.sub } } },
  };
}

type HookParams =
  | { mode: "absent" }
  | { mode: "none" }
  | { mode: "set"; scheme: Scheme; secret: string };
type HttpDecl = Exclude<ReturnType<typeof httpDeclaration>, Response>;
const SIGNED_QUERY =
  "request_query cannot be used with verify: the signature covers the body and not the query; use one route per source";
const EXEC_DETAIL =
  "a webhook sender calls anonymously; deploy with exec=public (the signature check is its authentication)";

// ADR 0032 section 4, item 1, the invariants that read only the request: each is 400 naming the rule.
function webhookParams(
  q: URLSearchParams,
  a: {
    kind: string;
    pattern: string;
    p: Principal;
    http: HttpDecl | Response;
    exec: string | null;
    webhooks: WebhooksCtx | undefined;
  },
): HookParams | Response {
  const v = q.get("verify");
  const s = q.get("verify_secret");
  // A server never ignores a parameter (core draft, "Unrecognized parameters"), and leaving out verify keeps the stored
  // reference, so a lone verify_secret could only be ignored.
  if (v === null) {
    return s === null
      ? { mode: "absent" }
      : bad("verify_secret", "parameter verify_secret needs verify");
  }
  if (v === "none") {
    return s === null
      ? { mode: "none" }
      : bad("verify_secret", "parameter verify_secret is not used with verify=none");
  }
  if (!(SCHEMES as readonly string[]).includes(v)) {
    return bad("verify", `parameter verify must be none or one of ${SCHEMES.join(", ")}`);
  }
  if (!s) return bad("verify_secret", "parameter verify needs verify_secret");
  const h = a.http instanceof Response ? undefined : a.http;
  if (!h) return bad("http", "a webhook verb must be deployed with http=true");
  if (a.kind !== "action") return bad("kind", "a webhook verb must be an action");
  if (a.pattern.split("/").includes("{id}")) {
    return bad("verb", "a webhook verb needs a concrete route, with no pattern segment");
  }
  if (h.redirects !== "none") return bad("redirects", "a webhook verb must have redirects=none");
  if (h.requestQuery.length) return bad("request_query", SIGNED_QUERY);
  if (a.exec !== null && a.exec !== "public") return bad("exec", EXEC_DETAIL);
  if (a.p.sub === null) {
    return bad(
      "verb",
      "a webhook verb needs an owner: deploy as an authenticated caller, not anonymously",
    );
  }
  // Not repeated in the answer, and never handed to the host's resolver.
  if (a.webhooks && !a.webhooks.lookup.names(nameOf(s))) {
    return bad("verify_secret", "parameter verify_secret is not a valid secret name");
  }
  // The draft asks only for a path under the secrets mount; restactd writes object paths without the leading "/".
  return { mode: "set", scheme: v as Scheme, secret: s.startsWith("/") ? s : `/${s}` };
}

// Item 1 over a record that keeps its gate: one written elsewhere can hold what a deploy here would refuse.
// A getter that throws is a failed store read (ADR 0025 section 7).
function keptRecordInvariants(ctx: VerbsCtx, cur: Head): Response | undefined {
  try {
    return brokenInvariant(ctx, cur);
  } catch {
    return unavailable(ctx.dl);
  }
}

function brokenInvariant(ctx: VerbsCtx, cur: Head): Response | undefined {
  if (cur.pattern.split("/").includes("{id}")) {
    return bad("verb", "a webhook verb needs a concrete route, with no pattern segment");
  }
  if (!parseRoute(`:${cur.name}`, ctx.maxPathBytes, ctx.accessors)) {
    return bad("verb", "a webhook verb needs a name this server does not reserve");
  }
  const d = cur.declarations as Record<string, unknown> | null;
  if (d?.kind !== "action") return bad("kind", "a webhook verb must be an action");
  const hv = d.httpVerb as Record<string, unknown> | undefined;
  if ((hv?.redirects ?? "none") !== "none") {
    return bad("redirects", "a webhook verb must have redirects=none");
  }
  if (storedQuery(hv?.requestQuery).length) return bad("request_query", SIGNED_QUERY);
  if (cur.owner === null) {
    return bad(
      "verb",
      "a webhook verb needs an owner: deploy as an authenticated caller, not anonymously",
    );
  }
  return undefined;
}

const withoutVerify = (h: unknown): Record<string, Json> | undefined => {
  if (typeof h !== "object" || h === null || Array.isArray(h)) return undefined;
  const { verify: _v, ...rest } = h as Record<string, Json>;
  return rest;
};

// Items 1 (the part that reads the stored policy) and 4 over the verify a record is about to hold or keep.
async function keepChecks(
  ctx: { lookup: Lookup; dl: Deadline },
  p: Principal,
  route: string,
  owner: string | null,
  policy: ObjectPolicy | undefined,
  v: { scheme: Scheme; secret: string },
) {
  const rules = parseVerbStored(policy);
  if (!rules) return unavailable(ctx.dl);
  if (!admits(rules.execute, ANONYMOUS, owner)) return bad("exec", EXEC_DETAIL);
  return checkReference(ctx, p, route, v.secret, v.scheme);
}

// What a deployment of a verify-gated verb stores: the declaration to write and how many routes the reference lists.
async function gateOf(
  ctx: { lookup: Lookup; dl: Deadline },
  p: Principal,
  route: { pattern: string; name: string },
  hook: HookParams,
  cv: ReturnType<typeof storedVerify>,
  a: { kind: string; http: HttpDecl | Response; httpParam: boolean; produces: string | null },
  cur: VerbRecord | undefined,
  policy: ObjectPolicy | undefined,
): Promise<
  Response | { httpVerb: Record<string, Json> | undefined; listed: number; kept?: string[] }
> {
  const http = (a.http instanceof Response ? undefined : a.http) as
    | Record<string, Json>
    | undefined;
  let scheme: Scheme;
  let secret: string;
  let base: Record<string, Json> | undefined;
  let keptNames: string[] | undefined;
  if (hook.mode === "set") {
    ({ scheme, secret } = hook);
    base = http;
  } else if (hook.mode === "absent" && typeof cv === "object") {
    // A replacement that omits verify keeps the scheme, the reference and the HTTP declaration (ADR 0032 section 4).
    ({ scheme, secret } = cv);
    // ADR 0032: the answer names what was kept; http is named only when the replacement left it out.
    keptNames = a.httpParam ? ["verify", "verify_secret"] : ["http", "verify", "verify_secret"];
    if (a.httpParam && !http) return bad("http", "a webhook verb must be deployed with http=true");
    base = a.httpParam
      ? http
      : withoutVerify((cur?.declarations as Record<string, unknown> | undefined)?.httpVerb);
    if (a.kind !== "action") return bad("kind", "a webhook verb must be an action");
    if ((base?.redirects ?? "none") !== "none") {
      return bad("redirects", "a webhook verb must have redirects=none");
    }
    if (storedQuery(base?.requestQuery).length) return bad("request_query", SIGNED_QUERY);
    if (p.sub === null) {
      return bad(
        "verb",
        "a webhook verb needs an owner: deploy as an authenticated caller, not anonymously",
      );
    }
    if (!a.httpParam) {
      const refused = serverOnly(a.produces);
      if (refused) return refused;
      // Another host may have written the record, so server-only types are dropped here too.
      const { httpProduces, ...rest } = base ?? {};
      const more = (Array.isArray(httpProduces) ? httpProduces : []).filter(
        (t): t is string => typeof t === "string" && !SERVER_TYPES.includes(essence(t)),
      );
      base = {
        ...rest,
        produces: storedTypes(a.produces, more),
        ...(more.length ? { httpProduces: more } : {}),
      };
    }
  } else {
    return { httpVerb: http, listed: 0 };
  }
  const owner = cur ? cur.owner : p.sub;
  const ok = await keepChecks(ctx, p, routeKey(route), owner, policy, { scheme, secret });
  if (ok instanceof Response) return ok;
  const verify: StoredVerify = { scheme, secret, acceptedBy: p.sub as string };
  return {
    httpVerb: { ...base, verify } as Record<string, Json>,
    listed: ok.listed,
    ...(keptNames ? { kept: keptNames } : {}),
  };
}

type Component = {
  http?: string; // the first request/response import, as declared; set only when the declaration is unknown
  imports: string[];
  artifactHash: ArtifactHash;
  put: () => Promise<void>;
};
const PLUGIN = "rest-act:plugin/";
const HTTP_IFACES = new Set([`${PLUGIN}request`, `${PLUGIN}response`]);
// H15 allow-list: the methods this core implements; any other non-wasi function entry is refused at deploy.
const IMPLEMENTED = new Map<string, ReadonlySet<string>>([
  [`${PLUGIN}request`, new Set(["method", "header", "api-root", "query", "query-all"])],
  [`${PLUGIN}response`, new Set(["set-status", "set-header", "set-content-type"])],
  [`${PLUGIN}host`, new Set(["log"])],
  [`${PLUGIN}compose`, new Set(["invoke"])],
  // invoker and actor are separately tokened and not implemented (ADR 0028 section 7).
  [
    IDENTITY,
    new Set(["subject", "subject-kind", "is-anonymous", "roles", "scopes", "groups", "claim"]),
  ],
  [
    OBJECT,
    new Set([
      "path",
      "get",
      "get-at",
      "set",
      "set-at",
      "set-at-if",
      "set-subject",
      "set-subject-at",
      "remove",
      "remove-at",
      "delete",
      "delete-at",
      "shape",
      "shape-at",
    ]),
  ],
]);
const SUBJECT_SETTERS = new Set(["set-subject", "set-subject-at"]);
// The eighteen functions of `object` outside the read tier (path, get, get-at), in WIT order (ADR 0025 section 6).
const OUTSIDE_TIER = [
  "set",
  "set-at",
  "set-at-if",
  "set-subject",
  "set-subject-at",
  "remove",
  "remove-at",
  "delete",
  "delete-at",
  "shape",
  "shape-at",
  "get-bytes",
  "get-bytes-at",
  "set-bytes",
  "set-bytes-at",
  "remove-bytes",
  "remove-bytes-at",
  "query",
];
// Where the host answers `query`, it is implemented and inside the tier (ADR 0031 section 7).
const withQuery = (ctx: Pick<VerbsCtx, "grants">) => {
  if (!ctx.grants.query) return { implemented: IMPLEMENTED, outside: OUTSIDE_TIER };
  const implemented = new Map(IMPLEMENTED);
  implemented.set(OBJECT, new Set([...(IMPLEMENTED.get(OBJECT) as ReadonlySet<string>), "query"]));
  return { implemented, outside: OUTSIDE_TIER.filter((n) => n !== "query") };
};
// Step 1: the interfaces a component may import at all; `types` has no functions.
const ALLOWED = new Set([`${PLUGIN}types`, ...HTTP_IFACES, ...IMPLEMENTED.keys()]);
const httpUndeclared = (name: string) =>
  bad(
    "http",
    `the component imports ${name} but is deployed without the http parameter (http=true)`,
  );
const strip = (n: string) => n.replace(/@[^@/]*$/, "");
const refusedImport = (name: string) =>
  problem(403, "disallowed-import", {}, { detail: `import ${name} is not allowed` });

// VALIDATE, then the core's own import check (H8), so a component is recorded only on the core's own say. The
// record's hash and pin come from the envelope and the driver alone.
// `declared` is whether the write declares `http`. It is unknown where the write may keep a stored declaration (a PUT of
// code, a replacement that states neither `http` nor `verify`), so H16's 400 is left to its callback.
async function validated(
  ctx: VerbsCtx,
  code: Uint8Array,
  declared: boolean | undefined,
  who: DeployFrame,
): Promise<Response | Component> {
  const wasm = ctx.wasm as NonNullable<VerbsCtx["wasm"]>;
  let out: Awaited<ReturnType<WasmVerbDriver["compile"]>>;
  let call: ReturnType<typeof ctx.executors.begin> | undefined;
  try {
    const { calls, ...base } = who;
    const c = ctx.executors.begin({ ...base, depth: 0 });
    call = c;
    calls.push(c.id);
    const tree = await rootTree(ctx.keyed, base.caller, c.id);
    out = await ctx.dl.gate((o) =>
      wasm.driver.compile(code, {
        recompile: false,
        signal: o.signal,
        correlationId: c.id,
        tree,
      }),
    );
  } catch {
    return ctx.dl.expired() ? requestTimeout() : problem(500, "internal");
  } finally {
    call?.end();
  }
  if (!out.ok) {
    const { code: c, message } = out.error;
    if (c === "disallowed-import") return problem(403, c, {}, { detail: message });
    if (c === "invalid-component") return problem(400, c, {}, { detail: message });
    if (c === "timeout" || c === "unavailable")
      return ctx.dl.expired()
        ? requestTimeout()
        : problem(503, "unavailable", {}, { detail: UNAVAILABLE });
    return problem(500, "internal");
  }
  const imports = new Set<string>();
  let http: string | undefined; // the first HTTP import, as declared
  for (const full of out.value.imports) {
    const name = strip(full);
    if (name.startsWith("wasi:")) continue;
    if (!name.startsWith(PLUGIN)) return refusedImport(full);
    if (!ALLOWED.has(name)) return refusedImport(full);
    // A kind this host never gives is refused here, before any store call (ADR 0025 section 6). Compose that is only
    // unadvertised keeps the acceptance ADR 0015 gives it.
    if (
      (name === COMPOSE && ctx.grants.compose === "denied") ||
      (name === OBJECT && ctx.grants.object === "none") ||
      (name === IDENTITY && !ctx.grants.identity)
    ) {
      return refusedImport(full);
    }
    if (!name.endsWith("/types")) imports.add(name);
    if (http === undefined && HTTP_IFACES.has(name)) http = full;
  }
  // H16 without the token, and a POST's 400, need no store read, unless the write may keep a declaration: then
  // the 400 waits for the record (ADR 0015 step 4.2).
  if (http !== undefined && !ctx.features.includes("verb-http-handler")) {
    return problem(
      403,
      "disallowed-import",
      {},
      { detail: `module imports forbidden interface '${http}'` },
    );
  }
  if (http !== undefined && declared === false) return httpUndeclared(http);
  // Fail closed: a missing or malformed function list is never read as "no methods".
  const fns: unknown = out.value.functions;
  if (!Array.isArray(fns)) return problem(500, "internal");
  for (const entry of fns) {
    if (typeof entry !== "string" || entry.lastIndexOf("#") < 0) return problem(500, "internal");
  }
  // The read tier names what it lacks, whatever order the list gave and however many versions import it; a name the WIT
  // does not define is left to H15 below.
  const { implemented, outside } = withQuery(ctx);
  if (ctx.grants.object === "read") {
    const asked = new Set<string>();
    for (const entry of fns as string[]) {
      const i = entry.lastIndexOf("#");
      if (strip(entry.slice(0, i)) === OBJECT) asked.add(entry.slice(i + 1));
    }
    const lacking = outside.filter((n) => asked.has(n));
    if (lacking.length > 0) {
      return problem(
        403,
        "disallowed-import",
        {},
        {
          detail: `the server offers only the read tier of ${OBJECT}; the component also imports ${lacking.map((n) => `'${n}'`).join(", ")}`,
        },
      );
    }
  }
  for (const entry of fns as string[]) {
    const i = entry.lastIndexOf("#");
    // Every non-wasi interface, so a function of `types` or any unlisted name is refused too (Map: no prototype keys).
    const iface = strip(entry.slice(0, i));
    if (iface.startsWith("wasi:")) continue;
    // A request/response method counts only under the import that H16 tied to `http`; a bare entry is not one. The same
    // holds for an identity method, which exists only while identity is configured.
    // set-subject and set-subject-at exist only while the server advertises object-set-subject; the read tier was refused above.
    if (
      !implemented.get(iface)?.has(entry.slice(i + 1)) ||
      ((HTTP_IFACES.has(iface) || iface === IDENTITY) && !imports.has(iface)) ||
      (iface === OBJECT &&
        SUBJECT_SETTERS.has(entry.slice(i + 1)) &&
        !ctx.features.includes("object-set-subject"))
    )
      return problem(
        403,
        "disallowed-import",
        {},
        { detail: `module imports forbidden method '${entry}'` },
      );
  }
  const { artifactSha256, artifact } = out.value;
  // Fail closed on a driver answer of the wrong shape: nothing is read from the store or written.
  if (typeof artifactSha256 !== "string") return problem(500, "internal");
  const pin = wasm.driver.pin;
  const key = `${await sha256Hex(code)}-${pin}`;
  return {
    ...(declared === undefined && http !== undefined ? { http } : {}),
    imports: [...imports].sort(),
    artifactHash: { pin, sha256: artifactSha256 },
    put: async () => void (await ctx.dl.gate((o) => wasm.artifacts.put(key, artifact, o))),
  };
}

type DeployHold = { slot?: Slot };

// The route's finally owns the slot from admission through registration, even on a failed read.
// Return null for oversize so each route can apply its own refusal order.
async function readDeployBody(
  ctx: VerbsCtx,
  req: Request,
  p: Principal,
  wasm: boolean,
  hold: DeployHold,
): Promise<Uint8Array | null | Response> {
  const slot = enterBody(ctx.admission, p, ctx.dl.at, req.headers.get("content-length"));
  if (slot instanceof Response) return slot;
  hold.slot = slot;
  const code = await readBytes(
    req,
    wasm ? componentCap(ctx) : Math.min(ctx.maxBytes, MAX_SOURCE),
    ctx.dl,
    chargedRead(slot),
  );
  if (code === null || code instanceof Response) return code;
  if (!wasm && utf8(code) === undefined) return badSource();
  return code;
}

export async function serveModules(ctx: VerbsCtx, req: Request, p: Principal): Promise<Response> {
  // A deploy holds its admission slot until its validate or compile, and its write, settle (ADR 0036 R7).
  const hold: DeployHold = {};
  try {
    return await modules(ctx, req, p, hold);
  } finally {
    hold.slot?.release();
  }
}

async function modules(
  ctx: VerbsCtx,
  req: Request,
  p: Principal,
  hold: DeployHold,
): Promise<Response> {
  const allow = ctx.verbsWritable ? "POST, OPTIONS" : "OPTIONS";
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { allow } });
  if (req.method !== "POST" || !ctx.verbsWritable)
    return problem(405, "method-not-allowed", { allow });
  const anon = refuseAnon(ctx, p);
  if (anon) return anon;

  const q = new URL(req.url).searchParams;
  // A reserved name is refused whatever the other parameters say, so before they are judged.
  const reserved = ctx.secrets && parseRoute(q.get("verb") ?? "", ctx.maxPathBytes, ctx.accessors);
  if (reserved && !("tooLong" in reserved) && reserved.name === SEAL) {
    return nativeRefusal(ctx, RESERVED_DETAIL);
  }
  const seen = new Set<string>();
  for (const k of q.keys()) {
    const known =
      PARAMS.has(k) ||
      k === "fuel" ||
      (k === "calls" && ctx.features.includes("composition")) ||
      (k === "runs_as" && ctx.features.includes(RUNS_AS_TOKEN)) ||
      (ctx.http !== undefined && HTTP_PARAMS.has(k)) ||
      (ctx.webhooks !== undefined && (k === "verify" || k === "verify_secret"));
    if (!known) return bad(k, `unrecognized parameter ${k}`);
    if (seen.has(k)) return bad(k, `parameter ${k} is repeated`);
    seen.add(k);
  }
  // Only recognized keys remain here; a key that is not UTF-8 was refused above as unrecognized.
  for (const [key, value] of rawPairs(new URL(req.url))) {
    const k = formDecode(key);
    if (seen.has(k) && !isUtf8Param(value)) return bad(k, `parameter ${k} is not valid UTF-8`);
  }
  const verb = q.get("verb") ?? "";
  const route = parseRoute(verb, ctx.maxPathBytes, ctx.accessors);
  if (route && "tooLong" in route) return bad("verb", route.tooLong);
  if (!route) {
    // An accessor name is refused as a route; H§http-deploy has a redirect grant on one refused naming `redirects`.
    // Only when the accessor name is the route's sole fault, so any other bad route keeps the `verb` refusal.
    const i = verb.lastIndexOf(":");
    const redirects = q.get("redirects");
    if (
      i >= 0 &&
      ACCESSOR.test(verb.slice(i + 1)) &&
      redirects !== null &&
      redirects !== "none" &&
      parseRoute(`${verb.slice(0, i)}:x`, ctx.maxPathBytes)
    ) {
      return bad("redirects", "parameter redirects must be none on an accessor name");
    }
    return bad("verb", "parameter verb is missing or is not a route this server accepts");
  }
  // Both depend on the route and the credential alone, so they come before the other parameters and the body.
  const early =
    refuseRootScope(ctx, p, route.pattern) ??
    refuseUnanchorable(ctx, route.pattern) ??
    refuseNativeWrite(ctx, route.pattern, route.name);
  if (early) return early;
  const kind = q.get("kind");
  if (kind !== "action" && kind !== "function")
    return bad("kind", "parameter kind is required and must be function or action");
  if (ACCESSOR.test(route.name)) {
    // Only reachable with `accessors` on: the name is a route then. The kind is checked before any store read, so
    // a binding 409 can never mask it.
    const want = ACCESSOR_KIND[route.name as keyof typeof ACCESSOR_KIND];
    if (kind !== want) {
      return bad(
        "kind",
        `accessor ${route.name} must be ${want === "function" ? "a function" : "an action"}`,
      );
    }
    const redirects = q.get("redirects");
    if (redirects !== null && redirects !== "none") {
      return bad("redirects", "parameter redirects must be none on an accessor name");
    }
  }
  const decl: Record<string, Json> = { kind };
  const caps: Record<string, Json> = {};
  let memTooSmall = false;
  // An absent Content-Type disagrees with nothing, so `lang` alone names the language.
  const sourceType = req.headers.get("content-type") ?? q.get("lang");
  const wasm = ctx.wasm !== undefined && essence(sourceType ?? "") === WASM;
  for (const k of ["wall_ms", "mem_mb"] as const) {
    const v = q.get(k);
    if (v === null) continue;
    const n = Number(v);
    // Any positive integer is accepted and clamped, so a large one is never a 400 (ADR 0009 section 4).
    if (!/^[0-9]+$/.test(v) || n < 1) return bad(k, `parameter ${k} must be a positive integer`);
    if (k === "wall_ms") caps.maxDurationSeconds = Math.min(n, MAX_WALL_MS) / 1000;
    // A component's memory is the driver's to enforce, so it is stored clamped and not held to the heap.
    else if (wasm) caps.maxMemoryBytes = Math.min(n, MAX_WASM_MEM_MB) * MiB;
    // A script's limit is the runner's heap cap, clamped to the heap; below the heap it holds only on a runner that
    // honours heapBytes (N1), else it is refused with the other 501s below.
    else if (n < HEAP / MiB && ctx.runner.heapCap !== true) memTooSmall = true;
    else caps.maxMemoryBytes = Math.min(n * MiB, HEAP);
  }
  const fuel = q.get("fuel");
  if (wasm && fuel !== null) {
    if (!/^[0-9]+$/.test(fuel) || Number(fuel) < 1)
      return bad("fuel", "parameter fuel must be a positive integer");
    caps.maxComputeUnits = Math.min(Number(fuel), MAX_FUEL);
  }
  if (Object.keys(caps).length) decl.capabilities = caps;
  const exec = q.get("exec");
  if (exec !== null && exec !== "public" && exec !== "owner") {
    return bad("exec", "parameter exec must be public or owner");
  }
  const produces = q.get("produces");
  if (produces !== null && !(MEDIA_TYPE.test(produces) && legalHeader(produces))) {
    return bad("produces", "parameter produces must be a media type");
  }
  if (produces) decl.produces = produces;
  // Before any store read: the value, then who may lend (ADR 0038 section 2). An act-carrying credential holds less than
  // its subject's authority, and the opt-in would lend all of it.
  const runsAs = q.get("runs_as");
  if (runsAs !== null && runsAs !== "owner" && runsAs !== "caller")
    return bad("runs_as", RUNS_AS_VALUE);
  if (runsAs === "owner") {
    if (p.sub === null) return bad("runs_as", RUNS_AS_ANON);
    if (!isFullAuthority(p)) return problem(403, "delegation-bound", PRIVATE(ctx));
    decl.runsAs = "owner";
    decl.runsAsBy = p.sub;
  }
  const http = httpDeclaration(ctx, q, produces);
  if (http instanceof Response) return http;
  if (http) decl.httpVerb = http;
  // Only a function may send the UI type, in produces or in any http_produces entry; essence closes case and
  // parameter bypasses.
  if (kind !== "function") {
    const sends = (t: string) => essence(t) === UI_TYPE;
    const carrier = produces && sends(produces) ? "produces" : undefined;
    const extra = q.get("http_produces")?.split(",").some(sends) ? "http_produces" : undefined;
    const named = carrier ?? extra;
    if (named) return bad(named, `parameter ${named} ${UI_TYPE} needs kind=function`);
  }
  const hook = webhookParams(q, {
    kind,
    pattern: route.pattern,
    p,
    http,
    exec,
    webhooks: ctx.webhooks,
  });
  if (hook instanceof Response) return hook;
  const description = q.get("description");
  if (description && description.length > MAX_DESCRIPTION) {
    return bad("description", `parameter description is over ${MAX_DESCRIPTION} characters`);
  }
  if (description) decl.description = description;
  for (const [name, member] of [
    ["input_schema", "inputSchema"],
    ["output_schema", "outputSchema"],
  ] as const) {
    const text = q.get(name);
    if (!text) continue;
    const read = readVerbSchema(text);
    if (!read.ok) {
      const where = read.at === "" ? "(root)" : cut(read.at, 256);
      return bad(name, `parameter ${name} is refused at ${where}: ${read.reason}`);
    }
    decl[member] = read.value;
  }
  const requires = q.get("requires");
  const listed = requires ? requires.split(",") : [];
  if (listed.some((t) => !TOKEN.test(t))) {
    return bad("requires", "parameter requires must be a comma-separated list of feature tokens");
  }
  // Each token once, sorted: the stored list is a set (the schema's uniqueItems).
  const tokens = [...new Set(listed)].sort();
  if (tokens.length) decl.requiresFeatures = tokens;
  const flags: { compose?: "allow" | "deny"; object?: "allow" | "deny" } = {};
  for (const k of [...GRANT_FLAGS, ...ABSENT_FLAGS]) {
    const v = q.get(k);
    if (v === null) continue;
    if (v !== "allow" && v !== "deny") return bad(k, `parameter ${k} must be allow or deny`);
    // The deployer learns here that the verb cannot work on this server, not at its first call.
    if (v === "allow" && unimplemented(ctx.grants, k))
      return bad(
        k,
        `parameter ${k} is allow, and this server does not implement the ${k} capability`,
      );
    if (k === "compose" || k === "object") flags[k] = v;
  }
  // The raw value is split on `,` before each entry is form-decoded once, so `%2C` stays inside a route
  // (§deployment, "The `calls` parameter"); an empty value declares none.
  const rawCalls = rawParam(req.url, "calls");
  const entries = rawCalls ? rawCalls.split(",").map(formDecode) : [];
  const edges = new Map<string, { pattern: string; name: string }>();
  for (const e of entries) {
    const r = e.includes("*") ? undefined : concreteRoute(e, ctx.maxPathBytes, ctx.accessors);
    if (!r || entries.length > MAX_CALLS) {
      return bad("calls", "parameter calls must be a list of at most 256 concrete routes");
    }
    edges.set(routeKey(r), r);
  }
  const lang = languageOf(ctx, sourceType);
  if (typeof lang !== "string") return lang;
  const asked = q.get("lang");
  if (
    asked !== null &&
    essence(asked) !== lang &&
    (wasm || essence(asked) !== "application/javascript")
  ) {
    return bad("lang", "parameter lang does not match the Content-Type");
  }
  // A limit the core cannot enforce is 501 after every 400 and 415 (§deployment): `fuel`, and `mem_mb` below the heap
  // on a runner without heapCap.
  if (q.has("fuel") && !wasm)
    return bad("fuel", "parameter fuel is not supported", 501, "unsupported-feature");
  if (memTooSmall) {
    return bad(
      "mem_mb",
      `parameter mem_mb below ${HEAP / MiB} is not supported`,
      501,
      "unsupported-feature",
    );
  }
  const missing = tokens.find((t) => !ctx.features.includes(t));
  if (missing) {
    return bad("requires", `feature ${missing} is not advertised`, 501, "unsupported-feature");
  }

  const code = await readDeployBody(ctx, req, p, wasm, hold);
  if (code instanceof Response) return code;
  // VALIDATE comes before any store call, edge resolution included (ADR 0015 section 3).
  const frame = deployFrame(route, p);
  let built: Component | undefined;
  if (wasm) {
    if (code === null) return problem(413, "payload-too-large");
    const mayKeep = ctx.webhooks !== undefined && hook.mode === "absent" && !q.has("http");
    const v = await validated(ctx, code, mayKeep ? undefined : http !== undefined, frame);
    if (v instanceof Response) return v;
    built = v;
    decl.imports = v.imports;
  }
  // Runs inside each attempt, after every authority decision, so a caller who may not write never learns a callee's kind
  // and a retry resolves against fresh headers. A source over the cap is refused 413 at the write, so its edges are not
  // resolved.
  let pins: Record<string, string> = {};
  const resolveGraph = async (cur: VerbRecord | undefined): Promise<Response | undefined> => {
    pins = {};
    if (!edges.size || code === null) return undefined;
    // After every other 400, 415 and 501, before the write: each edge's kind is fixed now (ruling N3).
    const self = {
      pattern: route.pattern,
      name: route.name,
      declarations: decl,
      owner: cur ? cur.owner : p.sub,
    } as VerbHeader;
    const g = await graphOf(ctx, self, edges);
    if (g instanceof Response) return g;
    decl.callGraph = g.graph;
    pins = g.pins;
    return undefined;
  };
  if (!built) {
    const refused = await checkSource(ctx, code, frame);
    if (refused) return refused;
  }
  return register(ctx, route.pattern, route.name, async (cur) => {
    own(ctx, frame, cur, p);
    const bound = await bindingDecision(ctx, p, route.pattern);
    if (!bound.ok) return bound.response;
    let policy: ObjectPolicy | undefined;
    const cv = cur && ctx.webhooks ? storedVerify(cur.declarations) : undefined;
    if (!cur) {
      policy = fullVerbPolicy(exec ? { execute: exec } : undefined);
    } else {
      const rules = parseVerbStored(cur.policy);
      if (!rules) return unavailable(ctx.dl);
      if (!admits(rules.write, p, cur.owner)) return forbidden(ctx);
      const notOwner = runsAsReplacement(cur, p, runsAs === "owner", ctx);
      if (notOwner) return notOwner;
      if (cv === "unreadable") return unavailable(ctx.dl);
      // Only the owner sets, keeps or clears `verify` (ADR 0032 section 4, item 3); a malformed one is judged below.
      const keeps = hook.mode === "absent" && typeof cv === "object";
      if (hook.mode === "set" || hook.mode === "none" || keeps) {
        if (p.sub !== cur.owner) return forbidden(ctx);
      }
      // The gate's clearing must state whether the verb still runs as its owner (H l.864-866). Any stored `verify`
      // counts, malformed included, so a record this core did not write fails closed.
      if (
        hook.mode === "none" &&
        cv !== undefined &&
        runsAs === null &&
        ctx.features.includes(RUNS_AS_TOKEN) &&
        carriesRunsAs(cur) === true
      ) {
        return bad("runs_as", RUNS_AS_CLEARS_GATE);
      }
      // Only the owner may change the policy, so a write-grantee's `exec` is refused (§deployment, §security).
      if (exec && p.sub !== cur.owner)
        return bad("exec", "parameter exec is changed by the verb's owner alone");
      policy = exec ? { ...cur.policy, execute: exec } : cur.policy;
      if (exec && policy && policyBytes(policy) > ctx.maxBytes)
        return problem(413, "payload-too-large");
    }
    // The preconditions, for a new verb and a replacement alike: after every authority decision, so a caller who may not
    // write the verb gets that refusal. One that is not create-only is refused rather than ignored, so a client that
    // asked for a conditional replacement never replaces blindly.
    const inm = req.headers.get("if-none-match");
    if (req.headers.has("if-match") || (inm !== null && inm !== "*"))
      return problem(400, "invalid-input", PRIVATE(ctx), { detail: UPLOAD_PRECONDITION });
    // An upload that loses the race to create fails its conditional write and is decided again here.
    if (cur && inm !== null) return problem(412, "precondition-failed", PRIVATE(ctx));
    // After every authority decision, so a caller who may not write learns nothing of the record's declarations.
    const held =
      cur && (!ctx.webhooks || (hook.mode === "absent" && cv === "malformed"))
        ? verifyHeld(cur, ctx)
        : undefined;
    if (held) return held;
    const raHeld = cur ? runsAsHeld(cur, ctx) : undefined;
    if (raHeld) return raHeld;
    if (cur && badOwner(cur)) return unread(500, ctx);
    // A flag the request omits keeps what the record holds, so a replacement never adds or drops a grant silently.
    // Whatever withholds the grant when the verb runs counts as held, so a record this core did not write is never
    // widened. `allow` stores nothing: a verb with every grant has no `grants` member.
    const denied = GRANT_FLAGS.filter(
      (k) =>
        flags[k] === "deny" || (flags[k] === undefined && cur !== undefined && withheld(cur, k)),
    );
    if (denied.length) decl.grants = Object.fromEntries(denied.map((k) => [k, "deny"]));
    else delete decl.grants;
    let warnings: string[] | undefined;
    let keptNames: string[] | undefined;
    if (ctx.webhooks) {
      const gate = await gateOf(
        { lookup: ctx.webhooks.lookup, dl: ctx.dl },
        p,
        route,
        hook,
        cv,
        { kind, http, httpParam: q.has("http"), produces },
        cur,
        policy,
      );
      if (gate instanceof Response) return gate;
      decl.httpVerb = gate.httpVerb;
      if (gate.listed > 1) warnings = [SHARED_SECRET_WARNING];
      keptNames = gate.kept;
      if (gate.httpVerb === undefined) delete decl.httpVerb;
    }
    if (built?.http !== undefined && decl.httpVerb === undefined) return httpUndeclared(built.http);
    // An `execute` rule that admits the anonymous principal lends the owner's authority to anyone.
    if (decl.runsAs === "owner") {
      const rules = parseVerbStored(policy);
      if (!rules) return unavailable(ctx.dl);
      if (admits(rules.execute, ANONYMOUS, cur ? cur.owner : p.sub)) {
        warnings = [...(warnings ?? []), RUNS_AS_WARNING];
      }
    }
    // A link shared on a site often gains a tracking parameter, which would refuse the page.
    if (
      kind === "function" &&
      http &&
      !http.requestQuery.includes(ANY_QUERY) &&
      http.produces.some((t) => essence(t) === "text/html")
    ) {
      warnings = [...(warnings ?? []), SHARED_LINK_WARNING];
    }
    const refusedGraph = await resolveGraph(cur);
    if (refusedGraph) return refusedGraph;
    if (code === null) return problem(413, "payload-too-large");
    const rec: Rec = {
      pattern: route.pattern,
      name: route.name,
      declarations: decl,
      owner: cur ? cur.owner : p.sub,
      ...(policy ? { policy } : {}),
      ...(p.sub === null ? {} : { codeBy: p.sub, declBy: p.sub }),
      ...fullAuthorityMark(p),
      ...(Object.keys(pins).length ? { callOwners: pins } : {}),
      lang,
      code,
      ...(built ? { artifactHashes: [built.artifactHash] } : {}),
    };
    const untrusted = untrustedAuthorWarning(ctx, rec);
    if (untrusted) warnings = [...(warnings ?? []), untrusted];
    return {
      write: rec,
      status: cur ? 200 : 201,
      body: {
        ...deployedOf(rec, ctx),
        ...(warnings ? { warnings } : {}),
        ...(keptNames ? { kept: keptNames } : {}),
      },
      ...(built ? { afterWrite: built.put } : {}),
      ...(bound.anchor ? { anchor: bound.anchor } : {}),
    };
  });
}

export async function serveVerb(
  ctx: VerbsCtx,
  req: Request,
  p: Principal,
  r: Route,
): Promise<Response> {
  const hold: DeployHold = {};
  try {
    return tagged(await verbPath(ctx, req, p, r, hold), verbTag(r));
  } finally {
    hold.slot?.release();
  }
}

async function verbPath(
  ctx: VerbsCtx,
  req: Request,
  p: Principal,
  r: Route,
  hold: DeployHold,
): Promise<Response> {
  const m = req.method;
  const prop = propertyOf(r);
  if (!prop && r.prop !== undefined) {
    // An owner-gated mutation by the anonymous is 401 before an unknown property's or further segment's 404
    // (§grammar).
    const anon = m === "PUT" || m === "POST" || m === "DELETE" ? refuseAnon(ctx, p) : null;
    return anon ?? notFound(ctx);
  }
  if (!prop) {
    return ctx.secrets && r.name === SEAL ? serveSeal(ctx, req, p, r) : serveInvoke(ctx, req, p, r);
  }
  const allowed = allowedMethods(ctx, PROPS[prop] as readonly string[]);
  const allow = allowed.join(", ");
  if (m === "OPTIONS") return new Response(null, { status: 204, headers: { allow } });
  if (!allowed.includes(m)) return problem(405, "method-not-allowed", { allow });
  // The route grammar's 400 comes before authentication's 401 (§grammar).
  if (prop === "code" && m === "PUT") {
    const g = parseRoute(routeKey(r), ctx.maxPathBytes, ctx.accessors);
    if (!g || "tooLong" in g) return problem(400, "invalid-input");
  }
  if (m === "GET" || m === "HEAD") return read(ctx, p, r, prop);
  const anon = refuseAnon(ctx, p);
  if (anon) return anon;
  // The operator's root-scope removal does not reach a native key either; the code PUT checks after its own refusals.
  if (!(prop === "code" && m === "PUT")) {
    const nk = refuseNativeKey(ctx, r.pattern, r.name);
    if (nk) return nk;
  }

  if (prop === "code" && m === "DELETE") {
    return register(ctx, r.pattern, r.name, async (cur) => {
      if (!cur) return notFound(ctx);
      // The only clean-up for a root-scope verb whose owner is gone or never was (ADR 0027 choice 3).
      const operator = isRootScope(r.pattern) && isOperator(ctx, p);
      if (!operator) {
        const bound = await bindingDecision(ctx, p, r.pattern, "remove", cur.owner);
        if (!bound.ok) return bound.response;
      }
      if (!parseVerbStored(cur.policy)) return unavailable(ctx.dl);
      // A write-grantee that could delete could re-create the route as its owner (§security, verb seizure).
      if (!operator && p.sub !== cur.owner) return forbidden(ctx);
      return { write: "delete", status: 204 };
    });
  }
  if (prop === "code") {
    // Refused before the media type and the body are looked at.
    const early = codeRouteRefusal(ctx, p, r);
    if (early) return early;
    const lang = languageOf(ctx, req.headers.get("content-type"));
    if (typeof lang !== "string") return lang;
    const wasm = lang === WASM;
    const code = await readDeployBody(ctx, req, p, wasm, hold);
    if (code instanceof Response) return code;
    const frame = deployFrame(r, p);
    let built: Component | undefined;
    if (wasm) {
      if (code === null) return problem(413, "payload-too-large");
      const v = await validated(ctx, code, undefined, frame);
      if (v instanceof Response) return v;
      built = v;
    } else {
      const refused = await checkSource(ctx, code, frame);
      if (refused) return refused;
    }
    return register(ctx, r.pattern, r.name, async (cur) => {
      own(ctx, frame, cur, p);
      const decided = await codeWriteDecision(ctx, p, r, cur);
      if (decided instanceof Response) return decided;
      const { bound, cv, keptOnPut } = decided;
      const base = cur ?? (await overrideBase(ctx, p, r));
      if (base instanceof Response) return base;
      if (code === null) return problem(413, "payload-too-large");
      // After the authority check, so a caller who may not write learns nothing of the verb's declaration (H16).
      // A malformed record declares no HTTP verb, so a repair over it is refused the same 400.
      if (built?.http !== undefined) {
        const dd = declaredOf(base);
        if (dd === 503) return unavailable(ctx.dl);
        if (!(typeof dd === "object" && isHttpVerb(base))) return httpUndeclared(built.http);
      }
      // A script never inherits fuel, nor a memory limit below what the runner can hold: the heap without heapCap,
      // and the cap's 1 MiB minimum with it.
      // A record with malformed declarations stores no capabilities; a getter that throws is a failed store read.
      let stored: Record<string, unknown> | null | undefined;
      try {
        const d = declaredOf(base);
        stored = typeof d === "object" ? (d.decl.capabilities as typeof stored) : undefined;
      } catch {
        return unavailable(ctx.dl);
      }
      if (!built && stored && typeof stored === "object") {
        const mem = stored.maxMemoryBytes;
        if (stored.maxComputeUnits !== undefined)
          return bad(
            "fuel",
            "a script cannot carry the component's fuel limit",
            501,
            "unsupported-feature",
          );
        const floor = ctx.runner.heapCap === true ? MIN_HEAP : HEAP;
        if (typeof mem === "number" && !(mem >= HEAP) && !(Number.isInteger(mem) && mem >= floor))
          return bad(
            "mem_mb",
            `a script cannot carry a mem_mb limit below ${floor / MiB}`,
            501,
            "unsupported-feature",
          );
      }
      const wasmOver: Partial<Rec> = built ? { artifactHashes: [built.artifactHash] } : {};
      let rec = replaced(base, {
        lang,
        code,
        ...(p.sub === null ? {} : { codeBy: p.sub }),
        ...fullAuthorityMark(p),
        ...wasmOver,
        ...(built ? { declarations: componentOver(base, built.imports) } : {}),
      });
      if (cur) {
        // ADR 0034: a code write that changes a derived declaration keeps declBy only when it names the writer;
        // otherwise it names no principal until a full deploy.
        if (
          !sameJson(cur.declarations, rec.declarations) &&
          !(p.sub !== null && cur.declBy === p.sub)
        ) {
          const { declBy: _dropped, ...rest } = rec;
          rec = rest;
        }
        const owned = await edgeOwners(ctx, rec);
        if (owned instanceof Response) return owned;
        rec = { ...rec, ...owned };
      } else {
        const again = await overrideEdges(ctx, rec);
        if (again instanceof Response) return again;
        rec = again;
      }
      const saved = kept(rec, cv, p);
      const untrusted = untrustedAuthorWarning(ctx, saved);
      return {
        write: saved,
        status: cur ? 200 : 201,
        body: {
          ...deployedOf(saved, ctx),
          ...(untrusted ? { warnings: [untrusted] } : {}),
          ...(keptOnPut ? { kept: keptOnPut } : {}),
        },
        ...(built ? { afterWrite: built.put } : {}),
        ...(bound.anchor ? { anchor: bound.anchor } : {}),
      };
    });
  }

  // PUT policy
  if (!isJsonType(req.headers.get("content-type"))) return problem(415, "invalid-input");
  const raw = await readBytes(req, ctx.maxBytes, ctx.dl);
  if (raw instanceof Response) return raw;
  let owner: string | undefined;
  let patch: ObjectPolicy = {};
  if (raw) {
    const text = utf8(raw);
    let obj: Record<string, Json> | undefined;
    try {
      obj = text === undefined ? undefined : parseObject(text);
    } catch {}
    if (!obj) return problem(400, "invalid-input");
    const { owner: o, ...rest } = obj;
    if (Object.hasOwn(obj, "owner") && typeof o !== "string") return problem(400, "invalid-input");
    const written = parseVerbWritten(rest);
    if (typeof written === "string") {
      return problem(400, "invalid-input", {}, { detail: written });
    }
    owner = o as string | undefined;
    patch = written;
  }
  return register(ctx, r.pattern, r.name, async (cur) => {
    if (!cur) return notFound(ctx);
    const bound = await bindingDecision(ctx, p, r.pattern);
    if (!bound.ok) return bound.response;
    if (!parseVerbStored(cur.policy)) return unavailable(ctx.dl);
    // Manage is the owner alone, and ownership is fixed: restating it is allowed, changing it is not.
    if (p.sub !== cur.owner || (owner !== undefined && owner !== cur.owner)) return forbidden(ctx);
    const delegated = delegatedOnOwnerRun(cur, p, DELEGATED_POLICY, ctx, false);
    if (delegated) return delegated;
    if (raw === null) return problem(413, "payload-too-large");
    // Three rules merge from separate requests, so the stored policy is measured, not the patch.
    const merged = { ...cur.policy, ...patch };
    if (policyBytes(merged) > ctx.maxBytes) return problem(413, "payload-too-large");
    if (ctx.webhooks) {
      const cv = storedVerify(cur.declarations);
      if (cv === "unreadable") return unavailable(ctx.dl);
      if (typeof cv === "object") {
        const broken = keptRecordInvariants(ctx, cur);
        if (broken) return broken;
        const rules = parseVerbStored(merged);
        if (!rules) return unavailable(ctx.dl);
        if (!admits(rules.execute, ANONYMOUS, cur.owner)) return bad("execute", EXEC_DETAIL);
      }
    }
    let rec: Rec;
    try {
      rec = replaced(cur, { policy: merged });
    } catch {
      // A header getter that throws is a failed store read; nothing is written.
      return unavailable(ctx.dl);
    }
    return { write: rec, status: 200, body: policyOf(rec) };
  });
}

// The effective definition, which may sit on an ancestor of the request's path (draft l.795-796), or what a `GET` of
// the property answers a caller who may not have it.
async function readableDefinition(
  ctx: VerbsCtx,
  p: Principal,
  r: { pattern: string; name: string },
  prop: keyof typeof PROPS,
  // The detail of the 404 where no definition is found.
  missing?: string,
): Promise<VerbRecord | Response> {
  const cur = await resolve(ctx, r.pattern, r.name);
  if (cur instanceof Response) return cur;
  if (!cur) return notFound(ctx, missing);
  const rules = parseVerbStored(cur.policy);
  if (!rules) return unavailable(ctx.dl);
  if (cur.owner !== p.sub && !admits(rules.read, p, cur.owner)) {
    return refuseAnon(ctx, p) ?? forbidden(ctx);
  }
  if (prop === "code" && ctx.native?.entryOf(cur)) {
    return problem(404, "not-found", PRIVATE(ctx), { detail: NATIVE_NO_CODE });
  }
  return cur;
}

async function read(
  ctx: VerbsCtx,
  p: Principal,
  r: Route,
  prop: keyof typeof PROPS,
): Promise<Response> {
  const cur = await readableDefinition(ctx, p, r, prop);
  if (cur instanceof Response) return cur;
  const at =
    cur.pattern === "" ? "/" : `/${cur.pattern.split("/").map(encodeURIComponent).join("/")}`;
  const h = {
    ...PRIVATE(ctx),
    ...(cur.pattern === r.pattern
      ? {}
      : { "content-location": `${ctx.publicBase}/act${at}:${cur.name}/${prop}` }),
  };
  if (prop === "code") {
    // Source is client-supplied content, so it gets the output rules too (l.2022-2023).
    return new Response(new Uint8Array(cur.code), {
      headers: { ...outputHeaders(cur.lang), ...h },
    });
  }
  if (prop === "meta") {
    const d = descriptor(cur, ctx);
    return typeof d === "number" ? unread(d, ctx) : json(d, 200, h);
  }
  return badOwner(cur) ? unread(500, ctx) : json(policyOf(cur), 200, h);
}

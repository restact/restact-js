import { serveAccessor } from "./accessors.ts";
import { checkAdmission } from "./admit.ts";
import { type BindingConfig, markFullAuthority } from "./binding.ts";
import { COMPUTE_TOKEN } from "./computeUnits.ts";
import { coreCors } from "./cors.ts";
import {
  checkRequestTimeout,
  checkSiteCheckTime,
  type Deadline,
  RequestTimeout,
  requestTimeout,
  startDeadline,
  TIMEOUT_DETAIL,
} from "./deadline.ts";
import { createExecutors } from "./executors.ts";
import { checkGrants, hostGrants } from "./grants.ts";
import { checkHttpVerbs } from "./http.ts";
import { checkIdempotency } from "./idempotency.ts";
import { checkIdentity, identityTokens } from "./identity.ts";
import { DEFAULT_WALL_MS, handOver, invokeRoute, MAX_INPUT, tagged, verbTag } from "./invoke.ts";
import { etagMaker } from "./json.ts";
import { type McpCtx, serveMcp } from "./mcp.ts";
import { checkNativeVerbs } from "./native.ts";
import { asksNoCascade, legalHeader, type ObjectsCtx, PRIVATE, serveObject } from "./objects.ts";
import { concreteRoute, grammarRefusal, parseObjectPath, storable } from "./path.ts";
import { createPrincipalNotes } from "./principalNotes.ts";
import { problem } from "./problem.ts";
import { makeProps, parseDecls } from "./props.ts";
import { checkOwnerQuota } from "./quota.ts";
import { type AskRefused, askRefused } from "./refuseSubject.ts";
import { hostLookup, storedLookup } from "./secretLookup.ts";
import { checkSecrets, hostResolver } from "./secrets.ts";
import { secretsRoute, serveSecrets, underSecrets } from "./secretsRoot.ts";
import { checkSiteChecks } from "./siteChecks.ts";
import { NOT_STARTED, NOTHING_RAN, RUNS_AS_TOKEN, retryAfterSeconds, withClause } from "./texts.ts";
import type { Core, CoreOptions, Principal, PrincipalProvider, VerbRunner } from "./types.ts";
import { HEAP, MAX_WALL_MS } from "./verbRecord.ts";
import {
  mayReplaceCode,
  refusePropertyQuery,
  serveModules,
  serveVerb,
  type VerbsCtx,
  verbEntries,
} from "./verbs.ts";
import { SCHEMES } from "./webhook.ts";
import { createDeliveryVerifier } from "./webhookDelivery.ts";
import { checkWebhooks, type WebhooksCtx } from "./webhookDeploy.ts";
import {
  applyScope,
  type ParsedScope,
  readWriteScope,
  SCOPE_DETAIL,
  WRITE_SCOPE_HEADER,
  type WriteScope,
} from "./writeScope.ts";

// Default and floor of `queryExaminedLimit` (ADR 0031 section 6).
const MIN_QUERY_EXAMINED = 10_000;

// RFC 9112 §3.2 Host, with a non-empty host (http and https need one, §3.3). An IP literal must also parse as an
// IPv6 address; the port is left to the URL parse, as for a name.
const HOST =
  /^(?:\[[0-9A-Fa-f:.]+\]|(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})+)(?::[0-9]*)?$/;
const SEGMENT = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})+$/;

// The base-path grammar of the draft's base-url section: empty, or segments each preceded by "/".
function checkBasePath(base: unknown, name = "basePath"): string {
  if (typeof base !== "string") throw new TypeError(`createCore: ${name} must be a string`);
  if (base === "") return base;
  if (!base.startsWith("/"))
    throw new TypeError(`createCore: invalid ${name} ${JSON.stringify(base)}`);
  for (const seg of base.split("/").slice(1)) {
    const dots = seg.replace(/%2e/gi, ".");
    if (!SEGMENT.test(seg) || dots === "." || dots === "..") {
      throw new TypeError(`createCore: invalid ${name} ${JSON.stringify(base)}`);
    }
  }
  return base;
}

// An entry must be exactly the hostname the URL parser gives, so matching against a request's
// hostname is a plain string comparison. "*" turns the check off and stands alone.
function checkHosts(hosts: readonly string[]): ReadonlySet<string> | null {
  if (!Array.isArray(hosts) || hosts.length === 0) {
    throw new TypeError("createCore: hosts must be a non-empty array");
  }
  if (hosts.includes("*")) {
    if (hosts.length > 1)
      throw new TypeError('createCore: "*" cannot be listed beside other hosts');
    return null;
  }
  const out = new Set<string>();
  for (const raw of hosts) {
    const h = typeof raw === "string" ? raw.toLowerCase() : "";
    let parsed: string | undefined;
    try {
      parsed = new URL(`http://${h}/`).hostname;
    } catch {}
    if (!h || h.includes("*") || parsed !== h) {
      throw new TypeError(`createCore: invalid host entry ${JSON.stringify(raw)}`);
    }
    out.add(h);
  }
  return out;
}

function isCanonicalOrigin(o: unknown): o is string {
  if (typeof o !== "string" || o === "null") return false;
  let canon: string | undefined;
  try {
    canon = new URL(o).origin;
  } catch {}
  return canon === o;
}

// An entry must be exactly what a browser sends in Origin, so matching is a plain string comparison.
function checkOrigins(origins: readonly string[]): readonly string[] {
  for (const o of origins) {
    if (!isCanonicalOrigin(o)) {
      throw new TypeError(`createCore: invalid origin entry ${JSON.stringify(o)}`);
    }
  }
  return origins;
}

// http(s) only because it is written into URIs a client follows; never checked against hosts, which names the
// upstream, not the proxy (ADR 0004). A wildcard, an empty label or port 0 names no host a client can reach.
function checkPublicOrigin(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (isCanonicalOrigin(v) && /^https?:/.test(v)) {
    const u = new URL(v);
    const host = u.hostname.replace(/\.$/, "");
    if (!host.includes("*") && !host.split(".").includes("") && u.port !== "0") return v;
  }
  throw new TypeError(
    `createCore: publicOrigin must be an http or https origin as new URL(value).origin writes it, with no *, empty label or port 0, got ${JSON.stringify(v)}`,
  );
}

const SAFE = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);

function isCrossSite(
  req: Request,
  url: URL,
  allowed: ReadonlySet<string>,
  safeToo = false,
): boolean {
  if (!safeToo && SAFE.has(req.method)) return false;
  const origin = req.headers.get("origin");
  const named = origin !== null && origin !== "null" && allowed.has(origin);
  const sfs = req.headers.get("sec-fetch-site");
  let cross: boolean;
  if (sfs !== null) cross = sfs !== "same-origin" && sfs !== "none";
  else if (origin === null) return false;
  else cross = origin === "null" || origin !== url.origin;
  return cross && !named;
}

// Every text the core prints about a refused principal, so the lines are constants and no value reaches one.
const RULE = {
  notObject: "it must be an object",
  subType: "sub must be a string or null",
  subEmpty: "sub must not be empty",
  subUnstorable: "sub must hold no U+0000 and no lone surrogate",
  rolesArray: "roles must be an array",
  groupsArray: "groups must be an array",
  scopesArray: "scopes must be an array",
  rolesStrings: "roles must hold only strings",
  groupsStrings: "groups must hold only strings",
  scopesStrings: "scopes must hold only strings",
  claimsMap: "claims must be a Map",
  claimsKeys: "claims keys must be strings",
  claimsValues: "claims values other than act must be strings",
  subThrew: "sub threw when read",
  rolesThrew: "roles threw when read",
  groupsThrew: "groups threw when read",
  scopesThrew: "scopes threw when read",
  claimsThrew: "claims threw when read",
  principalThrew: "principal threw when read",
  refuseValue: 'refuse must be "unauthorized"',
  challengeType: "challenge must be a non-empty string when present",
  challengeLegal: "challenge must be a legal header field value",
  refuseThrew: "refuse threw when read",
  challengeThrew: "challenge threw when read",
} as const;
type Rule = keyof typeof RULE;

const ANSWER = "the provider's answer was refused";
const PROVIDER = "the provider's principal was refused";
const INVOKED = "the principal passed to invoke was refused";
const UNAVAILABLE =
  "restact: the provider's authenticate threw or rejected; its error is not logged";
const line = (subject: string, rule: Rule) => `restact: ${subject}: ${RULE[rule]}`;

// The frozen principal, or the rule that refused it. A thrown value is never bound: a throw names the member whose
// read was under way and nothing else.
function validPrincipal(p: unknown): Principal | Rule {
  if (!p || typeof p !== "object") return "notObject";
  const o = p as Record<string, unknown>;
  let at: "sub" | "roles" | "groups" | "scopes" | "claims" = "sub";
  let sub: unknown;
  let r: string[];
  let g: string[];
  let sc: string[];
  const copy = new Map<string, string>();
  let acting = false;
  try {
    sub = o.sub;
    at = "roles";
    const roles = o.roles;
    at = "groups";
    const groups = o.groups;
    at = "scopes";
    const scopes = o.scopes;
    at = "claims";
    const claims = o.claims;
    // Copy first, then validate the copy: a Proxy, getter or hole in the source cannot answer differently later.
    const take = (v: unknown): string[] | "array" | "strings" => {
      if (!Array.isArray(v)) return "array";
      const c = Array.from(v);
      return c.every((x) => typeof x === "string") ? c : "strings";
    };
    at = "roles";
    const tr = take(roles);
    at = "groups";
    const tg = take(groups);
    at = "scopes";
    const ts = take(scopes);
    at = "sub";
    if (sub !== null) {
      if (typeof sub !== "string") return "subType";
      if (sub === "") return "subEmpty";
      if (!storable(sub)) return "subUnstorable";
    }
    if (typeof tr === "string") return tr === "array" ? "rolesArray" : "rolesStrings";
    if (typeof tg === "string") return tg === "array" ? "groupsArray" : "groupsStrings";
    if (typeof ts === "string") return ts === "array" ? "scopesArray" : "scopesStrings";
    r = tr;
    g = tg;
    sc = ts;
    at = "claims";
    if (!(claims instanceof Map)) return "claimsMap";
    for (const [k, v] of claims) {
      if (typeof k !== "string") return "claimsKeys";
      // §authentication: the actor claim confers nothing here and is never exposed to a verb or policy. It means a
      // delegated request, which is never marked full-authority and so never an operator.
      if (k === "act") {
        acting = true;
        continue;
      }
      if (typeof v !== "string") return "claimsValues";
      copy.set(k, v);
    }
  } catch {
    return `${at}Threw` as const;
  }
  const out: Principal = Object.freeze({
    sub: sub as string | null,
    roles: Object.freeze(r),
    groups: Object.freeze(g),
    scopes: Object.freeze(sc),
    claims: copy,
  });
  if (!acting) markFullAuthority(out);
  return out;
}

// ADR 0039 section 1: `true` or `{ implicitBinding: "allow" }` is on. Under implicit binding with authentication any
// deployer may bind an accessor above another principal's objects, so that pairing needs the named opt-out.
function checkAccessors(raw: unknown, binding: BindingConfig, authenticated: boolean): boolean {
  if (raw === undefined || raw === false) return false;
  const allow =
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    Object.keys(raw).length === 1 &&
    Object.hasOwn(raw, "implicitBinding") &&
    (raw as { implicitBinding?: unknown }).implicitBinding === "allow";
  if (raw !== true && !allow) {
    throw new TypeError('createCore: accessors must be a boolean or { implicitBinding: "allow" }');
  }
  if (!allow && authenticated && binding.mode === "implicit") {
    throw new TypeError(
      'createCore: accessors with authentication and implicit binding lets any deployer bind an accessor above another principal\'s objects; set objectBinding "strict", or set accessors.implicitBinding to "allow"',
    );
  }
  return true;
}

// The driver's output cap, to advertise. A driver that throws or reports no real limit advertises none.
function advertisedCap(runner: VerbRunner): number | undefined {
  try {
    const cap: unknown = runner.maxOutputBytes;
    return Number.isSafeInteger(cap) && (cap as number) > 0 ? (cap as number) : undefined;
  } catch {
    return undefined;
  }
}
const hasWrites = (s: object, ...methods: string[]) =>
  methods.some((m) => typeof (s as Record<string, unknown>)[m] === "function");

// ADR 0027 section 1: the mode, the operator predicate and whether the ancestor guard applies.
function resolveBinding<H>(opts: CoreOptions<H>, provider: PrincipalProvider<H>): BindingConfig {
  const { objectBinding, operator, mayCreate } = opts;
  if (objectBinding !== undefined && objectBinding !== "implicit" && objectBinding !== "strict") {
    throw new TypeError('createCore: objectBinding must be "implicit" or "strict"');
  }
  if (operator !== undefined && typeof operator !== "function") {
    throw new TypeError("createCore: operator must be a function when present");
  }
  if (mayCreate !== undefined && typeof mayCreate !== "function") {
    throw new TypeError("createCore: mayCreate must be a function when present");
  }
  if (mayCreate !== undefined && !provider.configured) {
    throw new TypeError(
      "createCore: mayCreate needs a configured principal provider; without one every caller is anonymous",
    );
  }
  const mode = objectBinding ?? (provider.configured ? "strict" : "implicit");
  if (mode === "implicit" && provider.configured && objectBinding === "implicit") {
    console.warn(
      'restact: objectBinding "implicit" with authentication lets any principal who may deploy bind a verb above ' +
        'another principal\'s objects; remove the option, or set "strict", to bind a verb to an object its deployer owns',
    );
  }
  return {
    mode,
    operator,
    mayCreate,
    guard: mode === "strict" && provider.configured,
    verbs: opts.verbs,
  };
}

// Strict binding needs the store pair to tie a write to the anchor it decided on, to list a cascade and to look
// below a path; each missing member is named with the opt-out. Only a writable store needs its members.
function checkStrictPair<H>(
  opts: CoreOptions<H>,
  objectsWritable: boolean,
  verbsWritable: boolean,
  guard: boolean,
): void {
  const need = (member: string, store: string) => {
    throw new TypeError(
      `createCore: objectBinding "strict" needs ${member} on the ${store} store; implement it or set objectBinding: "implicit"`,
    );
  };
  const { verbs, objects } = opts;
  if (verbsWritable) {
    if (typeof verbs.putBound !== "function") need("putBound", "verbs");
    if (verbs.anchors === undefined || verbs.anchors !== objects) {
      throw new TypeError(
        'createCore: objectBinding "strict" needs the verbs store\'s anchors to be the objects store the core is given; ' +
          'build the pair together or set objectBinding: "implicit"',
      );
    }
  }
  if (objectsWritable) {
    if (typeof verbs.anchored !== "function") need("anchored", "verbs");
    if (guard && typeof objects.foreignBelow !== "function") need("foreignBelow", "objects");
  }
}

export function createCore<H>(opts: CoreOptions<H>): Core<H> {
  const base = checkBasePath(opts.basePath);
  // Written into URI references only; routing keeps `base`. Never taken from a request header field.
  const publicBase =
    opts.publicBasePath === undefined ? base : checkBasePath(opts.publicBasePath, "publicBasePath");
  const publicOrigin = checkPublicOrigin(opts.publicOrigin);
  const ceiling = checkGrants(opts.grants);
  const identity = checkIdentity(opts.identity);
  const hosts = checkHosts(opts.hosts ?? ["localhost", "127.0.0.1", "[::1]"]);
  const allowedOrigins = new Set(checkOrigins(opts.origins ?? []));
  const { principal: provider } = opts;
  if (typeof (provider as { then?: unknown } | undefined)?.then === "function") {
    throw new TypeError(
      "createCore: principal is a Promise; await bearerProvider(...) before passing it",
    );
  }
  if (typeof provider.challenge !== "string" || provider.challenge === "") {
    throw new TypeError("createCore: the principal provider needs a non-empty challenge");
  }
  const admission = checkAdmission(opts.admission, provider.configured === true, () =>
    performance.now(),
  );
  const legal = legalHeader(provider.challenge);
  if (!legal) throw new TypeError("createCore: the provider challenge is not a legal header value");
  const { invalidChallenge } = provider;
  if (
    invalidChallenge !== undefined &&
    (typeof invalidChallenge !== "string" ||
      invalidChallenge === "" ||
      !legalHeader(invalidChallenge))
  ) {
    throw new TypeError(
      "createCore: the provider's invalidChallenge must be a non-empty string and a legal header value",
    );
  }
  // Each entry becomes a Vary field name, so it must be an RFC 9110 token.
  for (const f of provider.identityFields) {
    if (typeof f !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(f)) {
      throw new TypeError("createCore: identityFields entries must be legal header field names");
    }
  }
  // A store that cannot check and write in one step is read-only: first-writer-owns would race.
  for (const [name, store, methods] of [
    ["objects", opts.objects, ["putObject", "deleteObject"]],
    ["verbs", opts.verbs, ["put", "delete"]],
  ] as const) {
    if (!store.atomicConditional && hasWrites(store, ...methods)) {
      console.warn(
        `restact: the ${name} store has write methods but no atomic conditional writes; it is served read-only`,
      );
    }
  }
  if (typeof (opts.runner as { invoke?: unknown } | null | undefined)?.invoke !== "function") {
    throw new TypeError("createCore: runner needs an invoke function");
  }
  const validate = (opts.runner as { validate?: unknown }).validate;
  if (validate !== undefined && typeof validate !== "function") {
    throw new TypeError("createCore: runner validate must be a function when present");
  }
  if (opts.trustedVerbs !== undefined && typeof opts.trustedVerbs !== "boolean") {
    throw new TypeError("createCore: trustedVerbs must be a boolean when present");
  }
  const fuelClamp = (opts.runner as { fuelClamp?: unknown }).fuelClamp;
  if (fuelClamp !== undefined && typeof fuelClamp !== "boolean") {
    throw new TypeError("createCore: runner fuelClamp must be a boolean when present");
  }
  // One read, so a getter that flips later cannot lift the clamp, and discovery and the frame agree.
  const preempts = opts.runner.preempts;
  const fuelClamped = preempts !== true || fuelClamp === true;
  // A verb can run past the deadline inside a native builtin; only a preempting runner bounds it,
  // so a runner that cannot preempt needs the host to vouch for every verb.
  if (preempts !== true && opts.trustedVerbs !== true) {
    // The reason is advice for the operator, never authority; printable ASCII keeps it from splitting a log line.
    const why = (opts.runner as { preemptsReason?: unknown }).preemptsReason;
    const says =
      typeof why === "string" && why !== ""
        ? ` The runner says: ${why.slice(0, 300).replace(/[^\x20-\x7e]/g, "?")}.`
        : "";
    throw new TypeError(
      "createCore: the runner cannot preempt a running verb. For verbs you do not control, use createPool " +
        "from @restact/runner/node (Node, Deno and Bun), createProcessPool from @restact/runner/process " +
        "(Node on Linux, for tenants who do not trust each other), createWorkerdDriver from " +
        "@restact/runner/workerd (hosted Cloudflare Workers) or createExternalDriver from " +
        "@restact/runner/workerd/external (self-hosted workerd, with a server on Linux). Set " +
        "trustedVerbs: true only when every verb the store can return is your own." +
        says,
    );
  }
  const maxOutputBytes = advertisedCap(opts.runner);
  const binding = resolveBinding(opts, provider);
  const accessors = checkAccessors(opts.accessors, binding, provider.configured);
  const discovery = `${base}/.well-known/restact`;
  const maxBytes = opts.maxObjectBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError("createCore: maxObjectBytes must be a positive integer");
  }
  const maxTreeLogLines = opts.maxTreeLogLines === undefined ? 256 : opts.maxTreeLogLines;
  if (!Number.isSafeInteger(maxTreeLogLines) || maxTreeLogLines < 1) {
    throw new TypeError("createCore: maxTreeLogLines must be a positive integer");
  }
  const maxTreeLogBytes = opts.maxTreeLogBytes === undefined ? 262144 : opts.maxTreeLogBytes;
  if (!Number.isSafeInteger(maxTreeLogBytes) || maxTreeLogBytes < 1) {
    throw new TypeError("createCore: maxTreeLogBytes must be a positive integer");
  }
  const maxShapeChildren = opts.maxShapeChildren ?? 1000;
  if (!Number.isSafeInteger(maxShapeChildren) || maxShapeChildren < 1) {
    throw new TypeError("createCore: maxShapeChildren must be a positive integer");
  }
  const queryExaminedLimit =
    opts.queryExaminedLimit === undefined ? MIN_QUERY_EXAMINED : opts.queryExaminedLimit;
  if (!Number.isSafeInteger(queryExaminedLimit) || queryExaminedLimit < MIN_QUERY_EXAMINED) {
    throw new TypeError(
      `createCore: queryExaminedLimit must be an integer of at least ${MIN_QUERY_EXAMINED}`,
    );
  }
  const maxPathBytes = opts.maxPathBytes === undefined ? 1024 : opts.maxPathBytes;
  if (!Number.isSafeInteger(maxPathBytes) || maxPathBytes < 1) {
    throw new TypeError("createCore: maxPathBytes must be a positive integer");
  }
  const native = checkNativeVerbs(opts.nativeVerbs, maxPathBytes);
  // With the host's own lookup `secrets` stays undefined, so no management is served.
  const resolver = opts.secrets === undefined ? undefined : hostResolver(opts.secrets);
  const secrets = opts.secrets === undefined || resolver ? undefined : checkSecrets(opts.secrets);
  const lookup = resolver
    ? hostLookup(resolver, maxPathBytes)
    : secrets && storedLookup(opts.objects, secrets, maxPathBytes);
  const requestTimeoutMs = checkRequestTimeout(opts.requestTimeoutMs);
  const siteCheckTimeMs = checkSiteCheckTime(opts.siteCheckTimeMs);
  // One per core: the slots are fixed lines, never shared between cores.
  const note = createPrincipalNotes(() => performance.now());
  const { refuseSubject } = opts;
  if (refuseSubject !== undefined && typeof refuseSubject !== "function") {
    throw new TypeError("createCore: refuseSubject must be a function when present");
  }
  if (refuseSubject !== undefined && !provider.configured) {
    throw new TypeError(
      "createCore: refuseSubject needs a configured principal provider; without one every caller is anonymous",
    );
  }
  const { trustedAuthor } = opts;
  if (trustedAuthor !== undefined && typeof trustedAuthor !== "function") {
    throw new TypeError("createCore: trustedAuthor must be a function when present");
  }
  if (trustedAuthor !== undefined && !provider.configured) {
    throw new TypeError(
      "createCore: trustedAuthor needs a configured principal provider; without one every caller is anonymous",
    );
  }
  const refusals = refuseSubject === undefined ? undefined : askRefused(refuseSubject, note);
  if (opts.runsAsOwner !== undefined && typeof opts.runsAsOwner !== "boolean") {
    throw new TypeError("createCore: runsAsOwner must be a boolean");
  }
  const idempotency = checkIdempotency(opts.idempotency, requestTimeoutMs, MAX_INPUT);
  const k = opts.etagKey;
  // Copied once, so zeroing or detaching the caller's buffer later cannot change the key. A short key is
  // guessable, and an empty one cannot be imported.
  const keyBytes =
    typeof k === "string"
      ? new TextEncoder().encode(k)
      : k instanceof Uint8Array
        ? new Uint8Array(k)
        : undefined;
  if ((k !== undefined && keyBytes === undefined) || (keyBytes && keyBytes.length < 32)) {
    throw new TypeError("createCore: etagKey must be a string or Uint8Array of at least 32 bytes");
  }
  const objectsWritable =
    opts.objects.atomicConditional &&
    hasWrites(opts.objects, "putObject") &&
    hasWrites(opts.objects, "deleteObject");
  // The records are written to this store, and the listing walks them with `scan`.
  if (secrets && !(objectsWritable && hasWrites(opts.objects, "scan"))) {
    throw new TypeError("createCore: secrets.backend needs a writable objects store with scan");
  }
  const verbsWritable =
    opts.verbs.atomicConditional && hasWrites(opts.verbs, "put") && hasWrites(opts.verbs, "delete");
  const quota = checkOwnerQuota(opts.ownerQuota, {
    objects: opts.objects,
    objectsWritable,
    verbs: opts.verbs,
    verbsWritable,
  });
  // N5: nothing HTTP is advertised or accepted without the option, and a runner that cannot carry the frame refuses it.
  let http: VerbsCtx["http"];
  if (opts.httpVerbs !== undefined) {
    if (opts.runner.httpFrames !== true) {
      throw new TypeError("createCore: httpVerbs needs a runner that reports httpFrames");
    }
    http = checkHttpVerbs(opts.httpVerbs, provider.identityFields);
  }
  const site = checkSiteChecks(opts.siteChecks, maxPathBytes);
  const { decls, pairs } = parseDecls(opts.dataProperties, maxPathBytes, maxBytes);
  if (pairs.length > 0) {
    console.warn(
      "restact: these dataProperties entries declare one name for the same object, so every acl of a pair applies and " +
        `either can make the name final: ${pairs.map(([i, j]) => `[${i}] and [${j}]`).join(", ")}`,
    );
  }

  const objectsCtx: Omit<ObjectsCtx, "dl" | "writeScope"> = {
    etag: etagMaker(keyBytes),
    store: opts.objects,
    provider,
    maxBytes,
    maxShapeChildren,
    queryExaminedLimit,
    maxPathBytes,
    ...(secrets ? { secrets } : {}),
    ...(native ? { native } : {}),
    ...(site ? { site } : {}),
    siteCheckTimeMs,
    props: makeProps(decls, pairs),
    writable: objectsWritable,
    quota,
    binding,
    publicBase,
    // Identity fields a caller-dependent answer varies on, one entry per field name.
    vary: [
      ...new Map([
        ["authorization", "Authorization"],
        ...provider.identityFields.map((f) => [f.toLowerCase(), f] as const),
      ]),
    ]
      .map(([, f]) => f)
      .join(", "),
  };
  if (keyBytes === undefined && objectsCtx.writable) {
    console.warn(
      "restact: no etagKey is set; entity tags are per-instance and change on restart, " +
        "and instances sharing one store must share a key",
    );
  }

  const webhookConfig =
    opts.webhooks === undefined
      ? undefined
      : checkWebhooks(
          opts.webhooks,
          { httpVerbs: http !== undefined, secrets: lookup !== undefined },
          MAX_INPUT,
        );
  // No frame of a delivery runs past the lease, as for a keyed request (ADR 0029 section 5).
  const webhooks: WebhooksCtx | undefined =
    webhookConfig && lookup
      ? {
          ...webhookConfig,
          lookup,
          leaseMs: requestTimeoutMs + MAX_WALL_MS + 60_000,
          verifier: createDeliveryVerifier({
            lookup,
            webhooks: webhookConfig,
            now: Date.now,
          }),
        }
      : undefined;

  const m: unknown = opts.mcp;
  if (
    m !== undefined &&
    typeof m !== "boolean" &&
    !(m !== null && typeof m === "object" && !Array.isArray(m))
  ) {
    throw new TypeError("createCore: mcp must be a boolean or an options object");
  }
  const mcp = m === undefined || m === false ? undefined : opts.mcp;
  const maxRequestBytes =
    typeof mcp === "object" ? (mcp.maxRequestBytes ?? 4 * 1024 * 1024) : 4 * 1024 * 1024;
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1) {
    throw new TypeError("createCore: mcp.maxRequestBytes must be a positive integer");
  }
  // The one answer to what this host can grant; the feature tokens and every verb's bindings read it (ADR 0025).
  const grants = hostGrants({
    ceiling,
    runner: opts.runner,
    objects: {
      writable: objectsCtx.writable,
      children: hasWrites(opts.objects, "children"),
      sync: opts.objects.sync === true,
      // A `scan` that is not a function is absent, as for the store's other optional members.
      scan: hasWrites(opts.objects, "scan"),
    },
    verbs: { sync: opts.verbs.sync === true },
    http: http !== undefined,
    identity: identity !== undefined,
  });
  if (binding.mode === "strict") {
    checkStrictPair(opts, objectsCtx.writable, verbsWritable, binding.guard);
  }
  const features = [
    "query-input",
    ...(objectsCtx.writable ? ["conditional-requests"] : []),
    ...(objectsCtx.writable
      ? [
          "data-plane",
          "atomic-conditional",
          "typed-values",
          "object-policy",
          "data-properties",
          "put-null-removes",
          "property-inheritance",
          "delete-refuse-cascade",
        ]
      : []),
    ...(grants.object === "none" ? [] : ["object-data-read", "object-self-path"]),
    ...(grants.query ? ["verb-object-query"] : []),
    ...(grants.object === "full"
      ? ["object-data-access", "object-cas", "object-remove", "object-delete"]
      : []),
    ...(verbsWritable
      ? [
          "code-management",
          "verb-reference-deployment",
          "source-languages",
          "verb-owned-by-caller",
          "verb-schemas",
          "verb-private-default",
        ]
      : []),
    ...(grants.compose === "full" ? ["composition"] : []),
    ...(http ? ["verb-http-handler", "verb-relative-location", "verb-http-query"] : []),
    ...(mcp !== undefined ? ["mcp-facet"] : []),
    "invocation-write-scope",
    ...(provider.configured === true && opts.runner.computeUnits === true ? [COMPUTE_TOKEN] : []),
    "host-api-root",
    "presentation-verbs",
    ...(idempotency ? ["idempotency-key"] : []),
    ...(accessors
      ? ["active-properties", "set-list-accessors", "bare-path-accessor-dispatch"]
      : []),
    ...(binding.mode === "strict" ? ["object-binding"] : []),
    ...(binding.guard ? ["ancestor-creation-guard"] : []),
    ...identityTokens(identity),
    ...(identity && grants.object === "full" ? ["object-set-subject"] : []),
    ...(secrets ? ["secrets-management"] : []),
    ...(webhooks ? ["webhook-verification"] : []),
    ...(opts.runsAsOwner === true ? [RUNS_AS_TOKEN] : []),
  ];
  const executors = createExecutors();
  const verbsCtx: Omit<VerbsCtx, "dl" | "writeScope"> = {
    ...objectsCtx,
    executors,
    verbs: opts.verbs,
    verbsWritable,
    mayReplaceCode,
    accessors,
    features,
    grants,
    ...(identity ? { identity } : {}),
    ...(idempotency ? { idempotency } : {}),
    ...(admission ? { admission } : {}),
    ...(provider.configured === true ? { keyed: true } : {}),
    fuelClamped,
    ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
    base,
    runner: opts.runner,
    // Components need both a driver to validate them and a store to keep what the driver built.
    ...(opts.runner.wasmVerbs && opts.artifacts
      ? {
          wasm: {
            driver: opts.runner.wasmVerbs,
            artifacts: opts.artifacts,
            builds: new Map(),
          },
        }
      : {}),
    ...(http ? { http } : {}),
    ...(webhooks ? { webhooks } : {}),
    ...(refusals ? { refuseSubject: refusals } : {}),
    ...(trustedAuthor ? { trustedAuthor } : {}),
    ...(opts.log ? { log: opts.log } : {}),
    maxTreeLogLines,
    maxTreeLogBytes,
  };

  const service = {
    version: "0.1.0", // the companion extension version restactd sends (draft l.1796)
    features: verbsCtx.features,
    ...(http
      ? {
          httpVerbs: {
            requestHeaders: http.ceiling,
            ...(webhooks ? { webhookSchemes: [...SCHEMES].sort() } : {}),
          },
        }
      : {}),
    consistency: opts.objects.consistency,
    ...(accessors ? { accessorDispatch: true } : {}),
    ...(binding.mode === "strict" ? { objectBinding: "strict" } : {}),
    ...(verbsWritable
      ? {
          acceptedSourceLanguages: verbsCtx.wasm
            ? ["application/wasm", "text/javascript"]
            : ["text/javascript"],
        }
      : {}),
    // The runner's own limits; no compute limit, since the core sets none per verb. The WASI shim grants no network.
    defaultCapabilities: {
      networkAccess: "none",
      maxDurationSeconds: DEFAULT_WALL_MS / 1000,
      maxMemoryBytes: HEAP,
      maxInputBytes: MAX_INPUT,
    },
  };

  return {
    async fetch(request, host, target) {
      // Fixed before the Host check, so every step of the request counts against it (#240).
      const { dl, done } = startDeadline(requestTimeoutMs);
      // Set once the field is read and valid, and reset from the stored record on an Idempotency-Key replay; every
      // answer leaves through applyScope, so the echo and its Vary entry are present exactly when a scope applied.
      const applied: { text: string | null } = { text: null };
      try {
        const res = applyScope(await serve(request, host, target, dl, applied), applied.text);
        // A HEAD answer carries the GET answer's status and fields, never a body (RFC 9110 9.3.2).
        return request.method === "HEAD" && res.body ? new Response(null, res) : res;
      } catch (e) {
        if (e instanceof RequestTimeout) return applyScope(requestTimeout(), applied.text);
        throw e;
      } finally {
        done();
      }
    },
    executorContext: (id) => executors.lookup(id),
    cors: coreCors(allowedOrigins, features, acceptHost),
    async invoke(route, input, o) {
      let v: Principal | Rule = "principalThrew";
      try {
        v = validPrincipal(o?.principal);
      } catch {}
      if (typeof v === "string") {
        note(line(INVOKED, v));
        return { ok: false, status: 500, code: "internal" };
      }
      const p = v;
      // Never decoded: a path a verb names is not (draft l.539-540). Compose and `calls` use the same parse.
      const r =
        typeof route === "string" ? concreteRoute(route, maxPathBytes, accessors) : undefined;
      if (!r) return { ok: false, status: 400, code: "invalid-input" };
      // The caller's own argument is the one reference left, so the call is the input's only owner (#195).
      const give = handOver(input);
      input = null as never;
      const { dl, done } = startDeadline(requestTimeoutMs);
      try {
        return await invokeRoute({ ...verbsCtx, dl, writeScope: undefined }, r, give, p, o.onLog);
      } catch (e) {
        if (e instanceof RequestTimeout)
          return { ok: false, status: 504, code: "timeout", detail: TIMEOUT_DETAIL };
        throw e;
      } finally {
        done();
      }
    },
  };

  // The Host refusals, which `fetch` and `cors.preflight` share so that neither accepts a name the other refuses.
  function acceptHost(request: Request): URL | Response {
    // First refusal: a caller controls Host, and the principal provider must not see a joined or malformed value.
    // No field (HTTP/2, HTTP/1.0, a Request built in code) passes to the URL checks.
    const hostField = request.headers.get("host");
    if (
      hostField !== null &&
      (!HOST.test(hostField) ||
        (hostField.startsWith("[") &&
          !URL.canParse(`http://${hostField.slice(0, hostField.indexOf("]") + 1)}/`)))
    )
      return problem(400, "invalid-input");
    // A runtime may hand over a url it never parsed, from a Host the URL parser refuses (RFC 9112 §3.2).
    const url = URL.parse(request.url);
    if (!url) return problem(400, "invalid-input");
    // Before the target, base path or provider: a rebinding page presents a name we do not own.
    if (hosts && !hosts.has(url.hostname))
      return problem(
        403,
        "forbidden",
        {},
        {
          detail:
            "the request's host is not in this server's hosts list; add the name clients use to the hosts option of createCore",
        },
      );
    return url;
  }

  async function serve(
    request: Request,
    host: H,
    target: string | null,
    dl: Deadline,
    applied: { text: string | null },
  ): Promise<Response> {
    {
      // Shallow copies: the flight map and the stores are shared, only the deadline and the scope are the request's.
      const contexts = (writeScope: WriteScope | undefined) => ({
        octx: { ...objectsCtx, dl, writeScope } satisfies ObjectsCtx,
        vctx: { ...verbsCtx, dl, writeScope, applied } satisfies VerbsCtx,
      });
      const url = acceptHost(request);
      if (url instanceof Response) return url;
      // A parsed request.url has lost its dot segments and turned `\` into `/`, so the raw target shows them
      // (§grammar). Without one the core reads request.url, which Deno and workerd hand over as received (ADR 0004).
      if (target !== null && typeof target !== "string") return problem(500, "internal");
      if (pathRewritten(target ?? request.url)) return problem(400, "invalid-input");
      if (base !== "" && url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
        return problem(404, "not-found");
      }
      // Before authenticating, whatever the provider: a refusal here must not depend on the credential.
      if (isCrossSite(request, url, allowedOrigins)) return problem(403, "forbidden");

      // Before authenticating: the handshake and listing need no credential; a tool call authenticates itself.
      if (mcp !== undefined && url.pathname === `${base}/mcp`) {
        // Every method: the check above skips safe ones, and no cross-origin page has business here.
        if (isCrossSite(request, url, allowedOrigins, true)) return problem(403, "forbidden");
        const mctx: McpCtx = {
          // The facet reads the field itself: only a tools/call of call_function or call_action takes it, and it sets
          // the scope on a copy of this context, so the verbs here run unscoped until then.
          verbs: contexts(undefined).vctx,
          scopeField: request.headers.get(WRITE_SCOPE_HEADER),
          applied,
          maxRequestBytes,
          origin: url.origin,
          publicOrigin: publicOrigin ?? url.origin,
        };
        return serveMcp(mctx, request, () =>
          authenticate(provider, refusals, request, host, objectsCtx.vary, dl, note, true),
        );
      }

      if (underSecrets(url.pathname, base)) {
        // Before the body is looked at: a client that missed the feature may have sent a secret.
        if (!secrets) return problem(404, "not-found");
        const secretRoute = secretsRoute(request, url, base, maxPathBytes);
        if (secretRoute instanceof Response) return secretRoute;
        const who = await authenticate(
          provider,
          refusals,
          request,
          host,
          objectsCtx.vary,
          dl,
          note,
          false,
        );
        if (who instanceof Response) return who;
        return serveSecrets(contexts(undefined).octx, request, who, secretRoute);
      }

      const root = `${base}/act/`;
      // `<base>/act/` names no object; it is answered like `<base>/act`.
      const route =
        url.pathname.startsWith(root) && url.pathname !== root
          ? parseObjectPath(url.pathname.slice(root.length - 1), maxPathBytes)
          : null;
      // Before authentication's 401 (§grammar, order of refusals).
      const refusal = grammarRefusal(route);
      if (refusal) return refusal;

      // After the grammar and before authentication: the answer depends on the request alone, so it is the same
      // for every credential and the principal provider never sees a request refused here.
      const field = request.headers.get(WRITE_SCOPE_HEADER);
      let writeScope: ParsedScope | undefined;
      if (field !== null) {
        const takes =
          (route?.kind === "verb" && route.prop === undefined && !route.extra) ||
          (route?.kind === "object" && route.path !== "/modules");
        if (!takes) {
          const res = problem(400, "invalid-input", {}, { detail: SCOPE_DETAIL.route });
          return route?.kind === "verb" ? tagged(res, verbTag(route)) : res;
        }
        const read = readWriteScope(field, maxPathBytes);
        if ("detail" in read) {
          const res = problem(400, "invalid-input", {}, { detail: read.detail });
          return route?.kind === "verb" ? tagged(res, verbTag(route)) : res;
        }
        writeScope = read.scope;
        applied.text = read.scope.echo;
      }
      // From the request alone too. An upload judges its own parameters.
      const noCascade =
        (route?.kind === "object" && route.path !== "/modules") || route?.kind === "verb"
          ? asksNoCascade(request.method, url, route.kind === "object", objectsCtx.writable)
          : false;
      if (noCascade instanceof Response)
        return route?.kind === "verb" ? tagged(noCascade, verbTag(route)) : noCascade;
      if (route?.kind === "verb") {
        const res = refusePropertyQuery(request.method, url, route);
        if (res) return tagged(res, verbTag(route));
      }
      const invokes = route?.kind === "verb" && route.prop === undefined && !route.extra;
      const auth = await authenticate(
        provider,
        refusals,
        request,
        host,
        objectsCtx.vary,
        dl,
        note,
        invokes,
      );
      if (auth instanceof Response)
        return route?.kind === "verb" ? tagged(auth, verbTag(route)) : auth;
      // The scoping caller is the authenticated principal, never the owner a verb switches to.
      const { octx, vctx } = contexts(writeScope && { ...writeScope, by: auth.sub });

      // The service object is the same for every caller; only the verbs list is per caller (draft Per-caller listing).
      if (url.pathname === discovery) {
        if (request.method === "GET" || request.method === "HEAD") {
          const verbs = await verbEntries(vctx, auth);
          if (verbs instanceof Response) {
            // Computed for this caller like the 200, so it varies on the same fields.
            verbs.headers.set("vary", objectsCtx.vary);
            return verbs;
          }
          return new Response(JSON.stringify({ service, verbs }), {
            headers: { "content-type": "application/json", ...PRIVATE(octx) },
          });
        }
        return problem(405, "method-not-allowed", { allow: "GET, HEAD", vary: objectsCtx.vary });
      }
      if (route?.kind === "object" && route.path === "/modules") {
        return serveModules(vctx, request, auth);
      }
      if (route?.kind === "verb") {
        try {
          return await serveVerb(vctx, request, auth, route);
        } catch (e) {
          // A ledger call that outlasts the deadline throws past serveVerb's own tagging.
          if (e instanceof RequestTimeout) return tagged(requestTimeout(), verbTag(route));
          throw e;
        }
      }
      if (route?.kind === "object") {
        let res: Response | undefined;
        if (accessors) {
          res = await serveAccessor(octx, vctx, request, auth, route.path);
        }
        res ??= await serveObject(octx, request, auth, route.path, noCascade);
        // Every answer on a covered path is private to the caller, a skipped kind included (ADR 0049 section 4).
        if (!site || res.headers.has("cache-control")) return res;
        if (!site.covering(route.path.slice(1), "get")) return res;
        const out = new Response(res.body, res);
        out.headers.set("cache-control", "private");
        out.headers.set("vary", objectsCtx.vary);
        return out;
      }
      return problem(404, "not-found");
    }
  }
}

// A path URL parsing would rewrite: a `.` or `..` segment, or a `\`, which is no pchar but `/` to it for http(s).
// No real authority holds `\` or is `.`, `..` or `%2e`, so an absolute-form target needs no stripping.
function pathRewritten(target: string): boolean {
  // URL parsing also strips tab, CR and LF anywhere, so `.<TAB>.` is `..` to it.
  const path = target.replace(/[\t\n\r]/g, "").split(/[?#]/, 1)[0] ?? "";
  return path.includes("\\") || path.split("/").some((seg) => /^(?:\.|%2e){1,2}$/i.test(seg));
}

async function authenticate<H>(
  provider: PrincipalProvider<H>,
  refusals: AskRefused | undefined,
  request: Request,
  host: H,
  vary: string,
  dl: Deadline,
  note: (line: string) => void,
  invokes: boolean,
): Promise<Principal | Response> {
  // A refusal depends on the credential like the answer it stands in for, so a cache must key it on the same fields.
  const refusal = (status: number, code: string, headers: Record<string, string> = {}) =>
    problem(status, code, { ...headers, vary });
  // The provider's error text can carry backend internals, so the detail is fixed. No frame has run yet, and an
  // invocation says so like any other 503 raised before its frame (ADR 0023 section 5).
  const down = () =>
    invokes
      ? problem(
          503,
          "unavailable",
          { "retry-after": retryAfterSeconds(undefined), vary },
          { detail: withClause(NOT_STARTED, NOTHING_RAN) },
        )
      : refusal(503, "unavailable");
  let out: Awaited<ReturnType<typeof provider.authenticate>>;
  try {
    // Raced only: the provider is not handed the signal.
    out = await dl.gate(() => provider.authenticate(request, host));
  } catch {
    if (dl.expired()) return requestTimeout({ vary });
    note(UNAVAILABLE);
    return down();
  }
  // The provider is untrusted: a throwing getter or an illegal header value is a 500, not a rejected fetch. `stage`
  // names what was under way if one throws; the lines hold no value from the answer.
  let stage: Rule = "notObject";
  let who: Principal;
  const refused = (rule: Rule) => {
    note(line(ANSWER, rule));
    return refusal(500, "internal");
  };
  try {
    if (!out || typeof out !== "object") return refused("notObject");
    stage = "refuseThrew";
    if ("refuse" in out) {
      stage = "challengeThrew";
      const c = out.challenge;
      stage = "refuseThrew";
      if (out.refuse !== "unauthorized") return refused("refuseValue");
      if (c !== undefined && (typeof c !== "string" || c === "")) return refused("challengeType");
      stage = "challengeLegal";
      return refusal(401, "unauthorized", { "www-authenticate": c ?? provider.challenge });
    }
    stage = "principalThrew";
    const pr = out.principal;
    const v = validPrincipal(pr);
    if (typeof v === "string") {
      note(line(PROVIDER, v));
      return refusal(500, "internal");
    }
    who = v;
  } catch {
    return refused(stage);
  }
  // A refused person never continues as anonymous (ADR 0051).
  if (refusals && who.sub !== null) {
    const a = await refusals(who.sub, dl);
    if (a === "refused") {
      // As a credential that does not verify, so its holder cannot tell the two apart.
      return refusal(401, "unauthorized", {
        "www-authenticate": provider.invalidChallenge ?? provider.challenge,
      });
    }
    if (a === "unknown") return down();
  }
  return who;
}

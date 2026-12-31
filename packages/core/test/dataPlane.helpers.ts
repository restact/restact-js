import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type {
  ArtifactStore,
  Core,
  CoreOptions,
  ObjectStore,
  Principal,
  Stored,
  VerbStore,
} from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";
import {
  ANON,
  anchorOfRoute,
  BASE,
  fakeProvider,
  type Stub,
  spyStore,
  stubRunner,
  tiedTo,
} from "./helpers.ts";

export type Who = string | null;

// The operator predicate for a test that deploys at root scope (ADR 0027 section 2): alice is the operator.
export const aliceOperator = (p: Principal) => p.sub === "alice";
export type Spec = Partial<{
  sub: string;
  roles: string[];
  groups: string[];
  scopes: string[];
  claims: Record<string, string>;
}>;

// Principals are chosen per request by header, so a test names the caller without a provider per case.
export const USERS: Record<string, Spec> = {
  alice: { sub: "alice" },
  bob: { sub: "bob" },
  carol: { sub: "carol" },
};

function principalFor(who: string | null): Principal {
  if (who === null) return ANON;
  const s = USERS[who] ?? JSON.parse(who);
  return {
    sub: s.sub ?? null,
    roles: s.roles ?? [],
    groups: s.groups ?? [],
    scopes: s.scopes ?? [],
    claims: new Map(Object.entries(s.claims ?? {})),
  };
}

// A body of exactly `n` bytes: the 8 bytes of JSON framing plus padding.
export const bodyOf = (n: number) => `{"s":"${"x".repeat(n - 8)}"}`;

const RIG_KEY = "rig-key-padded-to-32-bytes-or-more";
export const PATH = "/pets/fido";
// Everyone reads; write and delete stay with the owner.
const SHARED = { read: ["public"] };

export type CallInit = {
  as?: Who | Spec;
  body?: unknown; // string is sent as is, anything else as JSON
  headers?: Record<string, string>;
  noType?: boolean; // sends the body with no Content-Type
  // A deploy by an authenticated caller gets its anchor object created first; this skips that.
  noAnchor?: boolean;
  // `path` is relative to the base URL, not to the API root: /secrets.
  root?: boolean;
};

// The route a deploy request names: the `verb` parameter of POST /modules, or the path of PUT <verb>/code.
function deployRoute(method: string, path: string): string | null {
  try {
    if (method === "POST" && /^\/modules(\?|$)/.test(path)) {
      return new URLSearchParams(path.split("?")[1] ?? "").get("verb");
    }
    if (method === "PUT" && path.endsWith("/code")) return decodeURIComponent(path.slice(0, -5));
  } catch {
    // a malformed escape is a refusal the test is after; there is no anchor to make
  }
  return null;
}

// Under strict binding (ADR 0027) a deploy needs its anchor, owned by the deployer. This creates it as the same
// principal would, straight in the store so a spy and the request counts stay untouched. `read` is the store the core
// sits on; `fallback` takes the write when that store is read-only (its reads see the memory store anyway).
export function anchoring(read: ObjectStore, fallback: ObjectStore) {
  return async (method: string, path: string, who: string | null) => {
    if (who === null) return;
    const route = deployRoute(method, path);
    const anchor = route === null ? null : anchorOfRoute(route);
    if (anchor === null) return;
    const sub = principalFor(who).sub;
    if (sub === null) return;
    // a store the test makes fail answers nothing here; the memory store underneath takes the anchor then
    let target = read;
    try {
      if ((await read.getObject(anchor)) !== undefined) return;
    } catch {
      target = fallback;
      if ((await fallback.getObject(anchor)) !== undefined) return;
    }
    await (target.putObject ? target : fallback).putObject?.(
      anchor,
      { owner: sub, members: {}, policy: SHARED } as Omit<Stored, "version">,
      null,
    );
  };
}

export type Rig = ReturnType<typeof rig>;

export function rig(
  over: {
    objects?: (inner: ObjectStore) => ObjectStore;
    // Wraps the verb registry (a read-only or failing one); the spy sees the wrapped store.
    verbs?: (inner: VerbStore) => VerbStore;
    // Wraps the artifact store; null leaves the core without one. Default: the memory store.
    artifacts?: ((inner: ArtifactStore) => ArtifactStore) | null;
    configured?: boolean;
    identityFields?: string[];
    maxObjectBytes?: number;
    maxShapeChildren?: number;
    maxPathBytes?: number;
    // The tree-wide log budget; unknown so a test can pass a value the type refuses.
    maxTreeLogLines?: unknown;
    maxTreeLogBytes?: unknown;
    // The request deadline (#240).
    requestTimeoutMs?: number;
    // ADR 0018 declarations; unknown because the bobSees and tree fixtures build them untyped.
    dataProperties?: unknown;
    // The runner the core calls; the default is a stub that answers "out" and records its calls.
    runner?: CoreOptions["runner"];
    log?: CoreOptions["log"];
    httpVerbs?: CoreOptions["httpVerbs"];
    mcp?: CoreOptions["mcp"];
    // Server secret for the entity tag (#48). Defaults to a fixed key to keep the unset-key warning out of the output.
    etagKey?: string | Uint8Array;
    // Leaves etagKey unset, for the tests that exercise the random per-core key.
    noEtagKey?: boolean;
    // ADR 0027: who may deploy at root scope. Passed through a cast so the rig typechecks before CoreOptions names it.
    operator?: (p: Principal) => boolean;
    // ADR 0052: whose code runs with a caller's authority; unknown so a test can pass a malformed one.
    trustedAuthor?: unknown;
    // ADR 0051: whom the host refuses; unknown so a test can pass a malformed one.
    refuseSubject?: unknown;
    // ADR 0050: who may create an object; unknown so a test can pass a malformed one.
    mayCreate?: unknown;
    // ADR 0027: "implicit" for a test whose point is a deploy with no anchor object.
    objectBinding?: "implicit" | "strict";
    // The routing base and the base that references carry (#37); both default to the rig's BASE.
    basePath?: string;
    publicBasePath?: unknown;
    // ADR 0028: the caller-identity option; unknown so a test can pass a malformed one.
    identity?: unknown;
    // The origin references carry, the Host allowlist and the cross-site allowlist (#347).
    publicOrigin?: unknown;
    hosts?: string[];
    origins?: string[];
    // ADR 0033: the per-owner caps. Passed through a cast so the rig typechecks before CoreOptions names it.
    ownerQuota?: unknown;
    // ADR 0036: the admission option; unknown so a test can pass a malformed or a not-yet-typed one.
    admission?: unknown;
    // ADR 0031 section 6: the objects one query call may examine; passed through a cast so the rig typechecks before CoreOptions names it.
    queryExaminedLimit?: number;
    // Skips creating anchors for deploys, for a suite whose point is a path with no object (it should also set objectBinding "implicit").
    noAnchors?: boolean;
    // ADR 0030: the secrets option; unknown so the rig typechecks before CoreOptions names it.
    secrets?: unknown;
    // ADR 0032: the webhook verification option; unknown so a test can pass a malformed one.
    webhooks?: unknown;
    // ADR 0029: the idempotency option; unknown so a test can pass a malformed one.
    idempotency?: unknown;
    // ADR 0038: the runs-as-owner option; unknown so a test can pass a malformed one.
    runsAsOwner?: unknown;
    // ADR 0040: host-registered native verbs; unknown so a test can pass a malformed one before CoreOptions names it.
    nativeVerbs?: unknown;
    // ADR 0025: the operator's ceiling on object and compose grants.
    grants?: unknown;
    // ADR 0039: the accessors option; unknown so a test can pass a malformed one.
    accessors?: unknown;
    // ADR 0049: the site checks; unknown so a test can pass a malformed one.
    siteChecks?: unknown;
    siteCheckTimeMs?: unknown;
  } = {},
) {
  const stub: Stub = Object.assign(stubRunner(), { preempts: true, heapCap: true });
  const m = memoryStore();
  const objects = over.objects ? over.objects(m.objects) : m.objects;
  const spy = spyStore(objects);
  const verbsSpied = spyStore(over.verbs ? over.verbs(m.verbs) : m.verbs);
  // Under strict binding (ADR 0027 section 6) the verb store's `anchors` must be the very ObjectStore the core
  // gets, which here is the spy; a store without the member keeps lacking it.
  const verbs = tiedTo(verbsSpied, spy);
  const artifacts =
    over.artifacts === null ? undefined : spyStore(over.artifacts?.(m.artifacts) ?? m.artifacts);
  const provider = fakeProvider((req) => ({ principal: principalFor(req.headers.get("x-as")) }), {
    ...(over.configured === undefined ? {} : { configured: over.configured }),
    ...(over.identityFields ? { identityFields: over.identityFields } : {}),
  });
  // A runner that cannot preempt needs the host's opt-in to construct (ADR 0019); the rig is the operator here.
  const runner = over.runner ?? stub;
  const preempts = (runner as { preempts?: unknown }).preempts === true;
  const core: Core = createCore({
    basePath: over.basePath ?? BASE,
    ...((over.publicBasePath === undefined
      ? {}
      : { publicBasePath: over.publicBasePath }) as Partial<CoreOptions>),
    ...((over.publicOrigin === undefined
      ? {}
      : { publicOrigin: over.publicOrigin }) as Partial<CoreOptions>),
    ...(over.hosts ? { hosts: over.hosts } : {}),
    ...(over.origins ? { origins: over.origins } : {}),
    runner,
    ...(preempts ? {} : { trustedVerbs: true }),
    ...(over.log ? { log: over.log } : {}),
    ...(over.httpVerbs ? { httpVerbs: over.httpVerbs } : {}),
    ...(over.mcp === undefined ? {} : { mcp: over.mcp }),
    ...(over.noEtagKey ? {} : { etagKey: over.etagKey === undefined ? RIG_KEY : over.etagKey }),
    objects: spy,
    verbs,
    ...(artifacts ? { artifacts } : {}),
    principal: provider,
    // spread: leave the option out entirely, not undefined, when the test sets no cap
    ...(over.maxObjectBytes === undefined ? {} : { maxObjectBytes: over.maxObjectBytes }),
    ...(over.maxShapeChildren === undefined ? {} : { maxShapeChildren: over.maxShapeChildren }),
    ...(over.maxPathBytes === undefined ? {} : { maxPathBytes: over.maxPathBytes }),
    ...((over.maxTreeLogLines === undefined
      ? {}
      : { maxTreeLogLines: over.maxTreeLogLines }) as Partial<CoreOptions>),
    ...((over.maxTreeLogBytes === undefined
      ? {}
      : { maxTreeLogBytes: over.maxTreeLogBytes }) as Partial<CoreOptions>),
    ...((over.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: over.requestTimeoutMs }) as Partial<CoreOptions>),
    ...((over.dataProperties === undefined
      ? {}
      : { dataProperties: over.dataProperties }) as Partial<CoreOptions>),
    ...((over.operator === undefined ? {} : { operator: over.operator }) as Partial<CoreOptions>),
    ...((over.trustedAuthor === undefined
      ? {}
      : { trustedAuthor: over.trustedAuthor }) as Partial<CoreOptions>),
    ...((over.refuseSubject === undefined
      ? {}
      : { refuseSubject: over.refuseSubject }) as Partial<CoreOptions>),
    ...((over.mayCreate === undefined
      ? {}
      : { mayCreate: over.mayCreate }) as Partial<CoreOptions>),
    ...((over.secrets === undefined ? {} : { secrets: over.secrets }) as Partial<CoreOptions>),
    ...((over.webhooks === undefined ? {} : { webhooks: over.webhooks }) as Partial<CoreOptions>),
    ...((over.idempotency === undefined
      ? {}
      : { idempotency: over.idempotency }) as Partial<CoreOptions>),
    ...((over.runsAsOwner === undefined
      ? {}
      : { runsAsOwner: over.runsAsOwner }) as Partial<CoreOptions>),
    ...((over.nativeVerbs === undefined
      ? {}
      : { nativeVerbs: over.nativeVerbs }) as Partial<CoreOptions>),
    ...((over.siteChecks === undefined
      ? {}
      : { siteChecks: over.siteChecks }) as Partial<CoreOptions>),
    // Unknown and cast, so a test typechecks before CoreOptions names it.
    ...((over.siteCheckTimeMs === undefined
      ? {}
      : { siteCheckTimeMs: over.siteCheckTimeMs }) as Partial<CoreOptions>),
    ...((over.grants === undefined ? {} : { grants: over.grants }) as Partial<CoreOptions>),
    ...((over.accessors === undefined
      ? {}
      : { accessors: over.accessors }) as Partial<CoreOptions>),
    ...((over.objectBinding === undefined
      ? {}
      : { objectBinding: over.objectBinding }) as Partial<CoreOptions>),
    ...((over.identity === undefined ? {} : { identity: over.identity }) as Partial<CoreOptions>),
    ...((over.ownerQuota === undefined
      ? {}
      : { ownerQuota: over.ownerQuota }) as Partial<CoreOptions>),
    ...((over.admission === undefined
      ? {}
      : { admission: over.admission }) as Partial<CoreOptions>),
    ...((over.queryExaminedLimit === undefined
      ? {}
      : { queryExaminedLimit: over.queryExaminedLimit }) as Partial<CoreOptions>),
  });
  const anchorFirst = anchoring(objects, m.objects);
  async function call(method: string, path: string, init: CallInit = {}): Promise<Response> {
    const target = `${over.basePath ?? BASE}${init.root ? "" : "/act"}${path}`;
    const headers: Record<string, string> = { ...init.headers };
    if (init.as !== undefined && init.as !== null) {
      headers["x-as"] = typeof init.as === "string" ? init.as : JSON.stringify(init.as);
    }
    if (!init.noAnchor && !over.noAnchors && init.as !== undefined && init.as !== null) {
      await anchorFirst(
        method,
        path,
        typeof init.as === "string" ? init.as : JSON.stringify(init.as),
      );
    }
    const body =
      init.body === undefined
        ? undefined
        : typeof init.body === "string" || init.body instanceof Uint8Array
          ? (init.body as BodyInit)
          : JSON.stringify(init.body);
    if (body !== undefined && !init.noType) headers["content-type"] ??= "application/json";
    // A string body would bring its own type.
    const sent = init.noType && typeof body === "string" ? new TextEncoder().encode(body) : body;
    const req = new Request(`http://localhost${target}`, { method, headers, body: sent });
    return core.fetch(req, {}, target);
  }
  // `inner` is the store without the spy, so seeding and reading back leave `spy.calls` alone.
  return {
    core,
    call,
    inner: m.objects,
    innerVerbs: m.verbs,
    innerArtifacts: m.artifacts,
    artifacts,
    spy,
    verbs,
    provider,
    stub,
  };
}

// Readable by everyone unless `o` names a policy; `policy: undefined` stores none, which leaves the object to its owner.
export async function seed(
  s: ObjectStore,
  path: string,
  o: Partial<Omit<Stored, "version">> = {},
): Promise<string> {
  const v = await s.putObject?.(
    path,
    { owner: "alice", members: { n: 1 }, policy: SHARED, ...o } as Omit<Stored, "version">,
    null,
  );
  assert.equal(typeof v, "string", "seed must create the object");
  return v as string;
}

export async function snapshot(res: Response) {
  const headers = [...res.headers]
    .filter(([k]) => k !== "date")
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return { status: res.status, headers, body: await res.text() };
}

// RFC 8785 form of data made of strings, integers, arrays and objects (the only kinds the tests store).
export function jcs(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(jcs).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${jcs((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}
export const etagOf = (members: unknown) =>
  `"${createHash("sha256").update(jcs(members)).digest("hex")}"`;

// The tag the server currently gives for a path, as observed over GET.
export async function tagNow(
  r: { call: ReturnType<typeof rig>["call"] },
  path = PATH,
  as = "alice",
) {
  const res = await r.call("GET", path, { as });
  assert.equal(res.status, 200, `GET ${path} as ${as}`);
  return res.headers.get("etag") ?? "";
}

// The tag a second core with the same key gives for the store's current state, so a spied core sees no extra reads.
export const SHARED_KEY = "shared-etag-key-for-order-tests-padded";
export const sideTag = (store: ObjectStore, path = PATH) =>
  tagNow(rig({ etagKey: SHARED_KEY, objects: () => store }), path);

export const ok = (r: Response) => r.status >= 200 && r.status < 300;

export function varyHas(res: Response, field: string) {
  const v = (res.headers.get("vary") ?? "").toLowerCase().split(/\s*,\s*/);
  return v.includes(field.toLowerCase()) || v.includes("*");
}
export const isPrivate = (res: Response) =>
  /(^|,)\s*private\s*(,|$)/i.test(res.headers.get("cache-control") ?? "");

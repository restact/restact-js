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
import { ANON, BASE, fakeProvider, type Stub, spyStore, stubRunner } from "./helpers.ts";

export type Who = string | null;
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

export type CallInit = {
  as?: Who | Spec;
  body?: unknown; // string is sent as is, anything else as JSON
  headers?: Record<string, string>;
};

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
  } = {},
) {
  const stub: Stub = Object.assign(stubRunner(), { preempts: true });
  const m = memoryStore();
  const objects = over.objects ? over.objects(m.objects) : m.objects;
  const spy = spyStore(objects);
  const verbs = spyStore(over.verbs ? over.verbs(m.verbs) : m.verbs);
  const artifacts =
    over.artifacts === null ? undefined : spyStore(over.artifacts?.(m.artifacts) ?? m.artifacts);
  const provider = fakeProvider((req) => ({ principal: principalFor(req.headers.get("x-as")) }), {
    ...(over.configured === undefined ? {} : { configured: over.configured }),
    ...(over.identityFields ? { identityFields: over.identityFields } : {}),
  });
  // Tests that need a runner that cannot preempt (a flag set without it, the real in-process runner) get the #94
  // warning at construction. It is swallowed here and asserted to fire, so a reworded warning breaks this loudly;
  // any other warning still reaches the output.
  const realWarn = console.warn;
  const preemptWarnings: unknown[] = [];
  console.warn = (...a: unknown[]) =>
    /cannot preempt/.test(String(a[0])) ? preemptWarnings.push(a) : realWarn(...a);
  let core: Core;
  try {
    core = createCore({
      basePath: BASE,
      runner: over.runner ?? stub,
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
      ...((over.dataProperties === undefined
        ? {}
        : { dataProperties: over.dataProperties }) as Partial<CoreOptions>),
    });
  } finally {
    console.warn = realWarn;
  }
  const runnerPreempts = ((over.runner ?? stub) as { preempts?: boolean }).preempts === true;
  // The condition core.ts warns on: a verb store it serves writable and a runner that cannot preempt.
  const fn = (k: string) => typeof (verbs as unknown as Record<string, unknown>)[k] === "function";
  const writable = verbs.atomicConditional === true && fn("put") && fn("delete");
  assert.equal(
    preemptWarnings.length,
    writable && !runnerPreempts ? 1 : 0,
    "rig: the #94 warning fires once exactly when the verb store is writable and the runner cannot preempt",
  );
  async function call(method: string, path: string, init: CallInit = {}): Promise<Response> {
    const target = `${BASE}/v1${path}`;
    const headers: Record<string, string> = { ...init.headers };
    if (init.as !== undefined && init.as !== null) {
      headers["x-as"] = typeof init.as === "string" ? init.as : JSON.stringify(init.as);
    }
    const body =
      init.body === undefined
        ? undefined
        : typeof init.body === "string" || init.body instanceof Uint8Array
          ? (init.body as BodyInit)
          : JSON.stringify(init.body);
    if (body !== undefined) headers["content-type"] ??= "application/json";
    const req = new Request(`http://localhost${target}`, { method, headers, body });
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

export async function seed(
  s: ObjectStore,
  path: string,
  o: Partial<Omit<Stored, "version">> = {},
): Promise<string> {
  const v = await s.putObject?.(
    path,
    { owner: "alice", members: { n: 1 }, ...o } as Omit<Stored, "version">,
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

// Shared rig for the grants tests (ADR 0025): a core whose host options (runner, both stores, the ceiling, httpVerbs)
// the test chooses, the store variants of section 2's table, and the answers section 2 and 3 give for each, written
// out here from the record and not from the code under test.
import assert from "node:assert/strict";
import {
  type CoreOptions,
  createCore,
  memoryStore,
  type ObjectStore,
  type VerbStore,
} from "../src/index.ts";
import type { Flags } from "./compose.helpers.ts";
import { anchoring, type Rig, rig } from "./dataPlane.helpers.ts";
import { deploy, discovery } from "./deploy.helpers.ts";
import {
  ANON,
  assertProblem,
  BASE,
  fakeProvider,
  outErr,
  outOk,
  type Stub,
  type StubCall,
  type StubOutcome,
  spyStore,
  stubRunner,
  tiedTo,
} from "./helpers.ts";
import { asyncStore } from "./object.helpers.ts";
import { type FakeWasm, fakeWasm } from "./wasm.helpers.ts";

export { rig };

// P is the Node pool (asyncImports, preempts); I is the in-process runner (neither).
export type RunnerKind = "P" | "I";
export const RUNNERS: RunnerKind[] = ["P", "I"];
export const flagsOf = (k: RunnerKind) =>
  k === "P" ? { asyncImports: true, preempts: true } : { asyncImports: false, preempts: false };

// ObjectStores: writable (W) or read-only (R), sync (s) or async (a), with children (c) or without.
export type StoreKind = "W,c,s" | "W,c,a" | "W,s" | "W,a" | "R,s" | "R,a";
export const STORE_KINDS: StoreKind[] = ["W,c,s", "W,c,a", "W,s", "W,a", "R,s", "R,a"];
const noChildren = (i: ObjectStore): ObjectStore => {
  const { children: _c, ...rest } = i;
  return rest;
};
const readOnly = (i: ObjectStore): ObjectStore => {
  const { putObject: _p, deleteObject: _d, ...rest } = i;
  return rest;
};
// The store with no `scan`, as a host store written before ADR 0031 has none.
export const noScan = (i: ObjectStore): ObjectStore => {
  const { scan: _s, ...rest } = i;
  return rest;
};
// asyncStore (object.helpers.ts) leaves `scan` out; this keeps the inner store's, answering as a promise.
const asyncKeepingScan = (i: ObjectStore): ObjectStore => {
  const out = asyncStore(i);
  const scan = i.scan?.bind(i);
  if (scan) out.scan = (...a) => Promise.resolve(scan(...a));
  return out;
};
export const STORES: Record<StoreKind, (i: ObjectStore) => ObjectStore> = {
  "W,c,s": (i) => i,
  "W,c,a": asyncKeepingScan,
  "W,s": noChildren,
  "W,a": (i) => noChildren(asyncKeepingScan(i)),
  "R,s": readOnly,
  "R,a": (i) => readOnly(asyncKeepingScan(i)),
};
const INFO: Record<StoreKind, { writable: boolean; children: boolean; sync: boolean }> = {
  "W,c,s": { writable: true, children: true, sync: true },
  "W,c,a": { writable: true, children: true, sync: false },
  "W,s": { writable: true, children: false, sync: true },
  "W,a": { writable: true, children: false, sync: false },
  "R,s": { writable: false, children: false, sync: true },
  "R,a": { writable: false, children: false, sync: false },
};

// VerbStores: sync (s) or async (a), as shape asks the VerbStore (ADR 0014).
export type VerbsKind = "s" | "a";
export const VERBS_KINDS: VerbsKind[] = ["s", "a"];
export const asyncVerbs = (v: VerbStore): VerbStore => {
  const out: VerbStore = {
    atomicConditional: v.atomicConditional,
    list: (...a) => Promise.resolve(v.list(...a)),
    candidates: (...a) => Promise.resolve(v.candidates(...a)),
    get: (...a) => Promise.resolve(v.get(...a)),
  };
  const put = v.put?.bind(v);
  if (put) out.put = (...a) => Promise.resolve(put(...a));
  // the strict-binding members (ADR 0027); `anchors` is re-tied to the core's object store by tiedTo
  const bound = v.putBound?.bind(v);
  if (bound) out.putBound = (...a) => Promise.resolve(bound(...a));
  const anch = v.anchored?.bind(v);
  if (anch) out.anchored = (...a) => Promise.resolve(anch(...a));
  if (v.anchors !== undefined) (out as { anchors?: unknown }).anchors = v.anchors;
  const del = v.delete?.bind(v);
  if (del) out.delete = (...a) => Promise.resolve(del(...a));
  return out;
};
export const VERBS: Record<VerbsKind, (v: VerbStore) => VerbStore> = {
  s: (v) => v,
  a: asyncVerbs,
};

export type Tier = "full" | "read" | "none";

// Section 2, "What the host can grant". deny is the ceiling's object member.
export function expectObject(
  runner: RunnerKind,
  store: StoreKind,
  verbs: VerbsKind,
  deny = false,
): Tier {
  const s = INFO[store];
  if (deny) return "none";
  if (!(runner === "P" || s.sync)) return "none";
  return s.writable && s.children && (runner === "P" || verbs === "s") ? "full" : "read";
}
export const expectComposition = (runner: RunnerKind, deny = false) => runner === "P" && !deny;

// Section 2's table, one row per line (the last row is the ceiling).
export const SECTION2: {
  runner: RunnerKind;
  store: StoreKind;
  verbs: VerbsKind;
  deny?: true;
  tier: Tier;
}[] = [
  { runner: "P", store: "W,c,s", verbs: "s", tier: "full" },
  { runner: "P", store: "W,c,a", verbs: "a", tier: "full" },
  { runner: "P", store: "W,s", verbs: "s", tier: "read" },
  { runner: "P", store: "W,a", verbs: "a", tier: "read" },
  { runner: "P", store: "R,s", verbs: "s", tier: "read" },
  { runner: "P", store: "R,a", verbs: "a", tier: "read" },
  { runner: "I", store: "W,c,s", verbs: "s", tier: "full" },
  { runner: "I", store: "W,c,s", verbs: "a", tier: "read" },
  { runner: "I", store: "W,s", verbs: "s", tier: "read" },
  { runner: "I", store: "W,s", verbs: "a", tier: "read" },
  { runner: "I", store: "R,s", verbs: "s", tier: "read" },
  { runner: "I", store: "R,s", verbs: "a", tier: "read" },
  { runner: "I", store: "W,c,a", verbs: "s", tier: "none" },
  { runner: "I", store: "R,a", verbs: "s", tier: "none" },
  { runner: "I", store: "W,a", verbs: "s", tier: "none" },
  { runner: "P", store: "W,c,s", verbs: "s", deny: true, tier: "none" },
  { runner: "I", store: "W,c,s", verbs: "s", deny: true, tier: "none" },
];

export const OBJECT_TOKENS = [
  "object-data-read",
  "object-self-path",
  "object-data-access",
  "object-cas",
  "object-remove",
  "object-delete",
] as const;
export const TOKENS: Record<Tier, readonly string[]> = {
  full: OBJECT_TOKENS,
  read: ["object-data-read", "object-self-path"],
  none: [],
};
// The tokens restact-js never advertises (section 2). verb-object-query is not among them: ADR 0031 section 7.
export const NEVER = ["object-binary", "object-binary-write", "object-set-subject"];

// ADR 0031 section 7: verb-object-query is advertised where object is full or read and the store has `scan`.
export const expectQuery = (tier: Tier, scan: boolean) => tier !== "none" && scan;
// What a features list holds of the one token (the other object tokens are in TOKENS).
export const queryTokens = (f: string[]) => f.filter((t) => t === "verb-object-query");

// The functions of the full tier, and the twenty-four of the interface (O l.693-754).
export const FULL_FNS = [
  "delete",
  "deleteAt",
  "get",
  "getAt",
  "path",
  "remove",
  "removeAt",
  "set",
  "setAt",
  "setAtIf",
  "shape",
  "shapeAt",
  "getBytes",
  "getBytesAt",
].sort();
export const TWENTY_FOUR = [
  ...FULL_FNS,
  "query",
  "querySelect",
  "removeBytes",
  "removeBytesAt",
  "setBytes",
  "setBytesAt",
  "setSubject",
  "setSubjectAt",
  "updateAt",
  "updateAtIf",
].sort();
// The functions a binding supplies (ADR 0031 section 7): under full, `query` joins FULL_FNS where the store has
// `scan`; under read all twenty-four are supplied either way (query answers an empty page without `scan`).
export const bindingFunctions = (tier: Tier, scan: boolean): string[] =>
  tier === "full"
    ? scan
      ? [...FULL_FNS, "query"].sort()
      : FULL_FNS
    : tier === "read"
      ? TWENTY_FOUR
      : [];

// What the core hands the runner: interface name ("object", "compose", ...) to its supplied function names, sorted.
export type Handed = Record<string, string[]>;
export const handedOf = (imports: unknown): Handed =>
  Object.fromEntries(
    Object.entries((imports ?? {}) as Record<string, Record<string, unknown> | undefined>)
      .filter(([, fns]) => fns && typeof fns === "object")
      .map(([iface, fns]) => [
        iface,
        Object.entries(fns as Record<string, unknown>)
          .filter(([, f]) => typeof f === "function")
          .map(([n]) => n)
          .sort(),
      ]),
  );

export type Capture = Stub & {
  seen: Handed[];
  // What object.path() answered inside each call: "absent" where the import has no path.
  paths: unknown[];
  use(f: (c: StubCall) => StubOutcome | Promise<StubOutcome>): void;
};
// A runner stub that records what each call was handed and runs a replaceable handler (`ok` by default).
export function captureRunner(
  flags: Flags & { httpFrames?: boolean; wasmVerbs?: unknown } = {},
): Capture {
  const seen: Handed[] = [];
  const paths: unknown[] = [];
  let fn: (c: StubCall) => StubOutcome | Promise<StubOutcome> = () => outOk("ok");
  const stub = stubRunner(async (c) => {
    const imports = c.opts.imports as { object?: Record<string, unknown> } | undefined;
    seen.push(handedOf(imports));
    const path = imports?.object?.path;
    if (typeof path !== "function") paths.push("absent");
    else {
      try {
        paths.push(await path.call(imports?.object));
      } catch (e) {
        paths.push("threw: " + String(e));
      }
    }
    return fn(c);
  });
  return Object.assign(stub, flags, {
    seen,
    paths,
    use(f: typeof fn) {
      fn = f;
    },
  }) as Capture;
}
export { outErr, outOk };

export type Over = {
  runner?: unknown;
  // A second core over this rig's stores, to read the same records under other host options.
  over?: Rig;
  flags?: Flags;
  objects?: (inner: ObjectStore) => ObjectStore;
  verbs?: (inner: VerbStore) => VerbStore;
  grants?: CoreOptions["grants"];
  httpVerbs?: CoreOptions["httpVerbs"];
  dataProperties?: unknown;
};
const POOL: Flags = { asyncImports: true, preempts: true };

export function grantRig(o: Over = {}) {
  const runner = (o.runner ??
    captureRunner({
      ...(o.flags ?? POOL),
      ...(o.httpVerbs ? { httpFrames: true } : {}),
    })) as Capture;
  const m = o.over
    ? { objects: o.over.inner, verbs: o.over.innerVerbs, artifacts: o.over.innerArtifacts }
    : memoryStore();
  const objectsInner = o.objects ? o.objects(m.objects) : m.objects;
  const spy = spyStore(objectsInner);
  const verbs = tiedTo(spyStore(o.verbs ? o.verbs(m.verbs) : m.verbs), spy);
  const artifacts = spyStore(m.artifacts);
  const provider = fakeProvider((req) => {
    const who = req.headers.get("x-as");
    return {
      principal:
        who === null ? ANON : { sub: who, roles: [], groups: [], scopes: [], claims: new Map() },
    };
  });
  const preempts = (runner as { preempts?: unknown }).preempts === true;
  const core = createCore({
    basePath: BASE,
    runner: runner as CoreOptions["runner"],
    ...(preempts ? {} : { trustedVerbs: true }),
    ...(o.httpVerbs ? { httpVerbs: o.httpVerbs } : {}),
    etagKey: "grant-rig-key-padded-to-32-bytes-or-more",
    objects: spy,
    verbs,
    artifacts,
    principal: provider,
    ...(o.grants === undefined ? {} : { grants: o.grants }),
    ...((o.dataProperties === undefined
      ? {}
      : { dataProperties: o.dataProperties }) as Partial<CoreOptions>),
  });
  const anchorFirst = anchoring(objectsInner, m.objects);
  async function call(
    method: string,
    path: string,
    init: { as?: string | null; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const target = `${BASE}/act${path}`;
    const headers: Record<string, string> = { ...init.headers };
    if (init.as !== undefined && init.as !== null) headers["x-as"] = init.as;
    await anchorFirst(method, path, init.as ?? null);
    const body =
      init.body === undefined
        ? undefined
        : typeof init.body === "string" || init.body instanceof Uint8Array
          ? (init.body as BodyInit)
          : JSON.stringify(init.body);
    if (body !== undefined) headers["content-type"] ??= "application/json";
    return core.fetch(
      new Request(`http://localhost${target}`, { method, headers, body }),
      {},
      target,
    );
  }
  // Shaped as a Rig, so deploy(), put() and entryFor() take it.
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
    stub: runner,
    runner,
  } as unknown as Rig & { runner: Capture };
}

// The wasmRig of wasm.helpers.ts with a `grants` option: a runner that carries the fake driver, in process unless
// `composes` (asyncImports and preempts, the pool's flags).
export function grantWasmRig(o: Over & { wasm?: FakeWasm; composes?: boolean } = {}) {
  const wasm = o.wasm ?? fakeWasm();
  const runner = Object.assign(stubRunner(), {
    preempts: true,
    httpFrames: true,
    ...(o.composes ? { asyncImports: true } : {}),
    wasmVerbs: wasm,
  });
  return Object.assign(grantRig({ httpVerbs: {}, ...o, runner }), { wasm });
}

export type GrantsRigOpts = {
  runner: CoreOptions["runner"];
  objects?: (inner: ObjectStore) => ObjectStore;
  verbs?: (inner: VerbStore) => VerbStore;
  grants?: CoreOptions["grants"];
  httpVerbs?: CoreOptions["httpVerbs"];
  // A second core over this rig's stores, to read the same records under other host options.
  over?: Rig;
};

// grantRig with the runner required: the rig the host-matrix tests build on. Principals are chosen by x-as.
export function grantsRig(o: GrantsRigOpts): Rig {
  return grantRig(o);
}

// A rig for a runner kind, a store variant and a verb store variant, over a capturing runner.
export function hostRig(
  runner: RunnerKind,
  store: StoreKind,
  verbs: VerbsKind,
  // `scan: false` drops `scan` from the object store; by default it keeps the memoryStore's.
  extra: Partial<GrantsRigOpts> & { http?: boolean; scan?: boolean } = {},
) {
  const { http, scan, ...rest } = extra;
  const cap = captureRunner({ ...flagsOf(runner), ...(http ? { httpFrames: true } : {}) });
  const r = grantsRig({
    runner: cap,
    objects: (i) => STORES[store](scan === false ? noScan(i) : i),
    verbs: VERBS[verbs],
    ...(http ? { httpVerbs: {} } : {}),
    ...rest,
  });
  return Object.assign(r, { cap });
}
export type HostRig = ReturnType<typeof hostRig>;

export async function features(r: Rig): Promise<string[]> {
  const res = await discovery(r);
  assert.equal(res.status, 200);
  return ((await res.json()) as { service: { features: string[] } }).service.features;
}

// The O l.822-834 implications, over a features list.
export function assertImplications(f: string[], label: string) {
  const has = (t: string) => f.includes(t);
  for (const t of [
    "object-data-access",
    "object-self-path",
    "object-binary",
    "verb-object-query",
  ]) {
    if (has(t)) assert.ok(has("object-data-read"), label + ": " + t + " implies object-data-read");
  }
  for (const t of [
    "object-cas",
    "object-remove",
    "object-delete",
    "object-set-subject",
    "object-binary-write",
  ]) {
    if (has(t))
      assert.ok(has("object-data-access"), label + ": " + t + " implies object-data-access");
  }
}

// A refused deploy: the problem, the parameter it names, and nothing stored.
export async function refused(r: Rig, res: Response, status: number, code: string, param: string) {
  const b = await assertProblem(res, status, code);
  const errs = b.errors as { source?: { parameter?: string } }[] | undefined;
  assert.ok(
    Array.isArray(errs) && errs.some((e) => e.source?.parameter === param),
    "errors[].source.parameter names " + param,
  );
  const hs = (await r.innerVerbs.list()).items;
  assert.deepEqual(hs, [], "nothing was deployed");
}

export const dep = (r: Rig, route: string, query: string, kind = "action") =>
  deploy(r, route, { as: "alice", kind, query, src: "return 1" });

// A rig for tests that need the `grants` option (ADR 0025), which the shared rigs do not forward. It builds its own core
// over the memory stores, with a stub runner that records, for each call, the functions it was handed per interface.
// `grants` is cast: the option does not exist in CoreOptions until the implementation adds it.
import {
  type CoreOptions,
  createCore,
  memoryStore,
  type ObjectStore,
  type VerbStore,
} from "../src/index.ts";
import type { Flags } from "./compose.helpers.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import {
  ANON,
  BASE,
  fakeProvider,
  outErr,
  outOk,
  type Stub,
  type StubCall,
  type StubOutcome,
  spyStore,
  stubRunner,
} from "./helpers.ts";
import { type FakeWasm, fakeWasm } from "./wasm.helpers.ts";

// What one call was handed: interface name ("object", "compose", ...) to its supplied function names, sorted.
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

export const READ_TIER = ["get", "getAt", "path"];
export const OBJECT_FULL = [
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
];
// All seventeen functions of the interface (O l.693-754): what the read tier hands, and what the runner's guest binds.
export const OBJECT_ALL = [
  ...OBJECT_FULL,
  "getBytes",
  "getBytesAt",
  "query",
  "setBytes",
  "setBytesAt",
  "setSubject",
  "setSubjectAt",
].sort();

export type Capture = Stub & {
  seen: Handed[];
  use(f: (c: StubCall) => StubOutcome | Promise<StubOutcome>): void;
};
// A runner stub that records what each call was handed and runs a replaceable handler (`ok` by default).
export function captureRunner(
  flags: Flags & { httpFrames?: boolean; wasmVerbs?: unknown } = {},
): Capture {
  const seen: Handed[] = [];
  let fn: (c: StubCall) => StubOutcome | Promise<StubOutcome> = () => outOk("ok");
  const stub = stubRunner((c) => {
    seen.push(handedOf(c.opts.imports));
    return fn(c);
  });
  return Object.assign(stub, flags, {
    seen,
    use(f: typeof fn) {
      fn = f;
    },
  }) as Capture;
}
export { outErr, outOk };

type Over = {
  runner?: unknown;
  flags?: Flags;
  objects?: (inner: ObjectStore) => ObjectStore;
  verbs?: (inner: VerbStore) => VerbStore;
  grants?: unknown; // passed as given, so a test can hand it a bad value
  noGrantsKey?: true; // leaves the option out entirely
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
  const m = memoryStore();
  const spy = spyStore(o.objects ? o.objects(m.objects) : m.objects);
  const verbs = spyStore(o.verbs ? o.verbs(m.verbs) : m.verbs);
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
    ...(o.noGrantsKey || o.grants === undefined ? {} : { grants: o.grants }),
    ...((o.dataProperties === undefined
      ? {}
      : { dataProperties: o.dataProperties }) as Partial<CoreOptions>),
  } as CoreOptions);
  async function call(
    method: string,
    path: string,
    init: { as?: string | null; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const target = `${BASE}/v1${path}`;
    const headers: Record<string, string> = { ...init.headers };
    if (init.as !== undefined && init.as !== null) headers["x-as"] = init.as;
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

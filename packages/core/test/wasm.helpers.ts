// A fake wasm driver the deploy and invoke tests steer, and a rig that carries it (#27).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type ArtifactStore, memoryStore, type VerbRecord, type VerbStore } from "../src/index.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { deploy, putCode } from "./deploy.helpers.ts";
import { stubRunner } from "./helpers.ts";

type Deploy = NonNullable<Parameters<typeof deploy>[2]>;

// A committed runner fixture, for the tests that run the real driver.
export const fixture = (n: string) =>
  new Uint8Array(
    readFileSync(new URL(`../../runner/test/fixtures/wasm/${n}.wasm`, import.meta.url)),
  );

export const WASM = "application/wasm";
export const MiB = 1024 * 1024;
// Not a real component: the fake driver never parses it; the real-pool tests use the fixtures.
export const COMPONENT = new Uint8Array([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0, 1, 2, 3, 4]);
export const COMPONENT2 = new Uint8Array([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0, 9, 9, 9, 9]);
// Differs from the component's own hash, so a core that hashed the component itself is caught.
export const ENV_SHA = "ab".repeat(32);
export const ENV_SHA2 = "cd".repeat(32);
export const PIN = "pin-fake-1";
export const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
// The store key of ADR 0015 section 3: the component's hash and the pin.
export const artifactKey = (component: Uint8Array, pin: string) => `${sha256(component)}-${pin}`;
// Unsorted and versioned, as the compiler lists them.
export const IMPORTS = [
  "rest-act:plugin/object@0.1.0",
  "wasi:random/random@0.2.12",
  "rest-act:plugin/host@0.1.0",
  "rest-act:plugin/types@0.1.0",
];
export const STORED_IMPORTS = ["rest-act:plugin/host", "rest-act:plugin/object"];

// What an HTTP handler component's compile gives and its record stores (the http-handler fixture's own).
export const HTTP_IMPORTS = [
  "rest-act:plugin/types@0.1.0",
  "rest-act:plugin/request@0.1.0",
  "rest-act:plugin/response@0.1.0",
];
export const HTTP_FUNCTIONS = [
  "rest-act:plugin/request@0.1.0#method",
  "rest-act:plugin/request@0.1.0#header",
  "rest-act:plugin/response@0.1.0#set-status",
  "rest-act:plugin/response@0.1.0#set-content-type",
];
export const STORED_HTTP_IMPORTS = ["rest-act:plugin/request", "rest-act:plugin/response"];

// The envelope v2 function list: "<import>#<function>", as the compiler lists them.
export const FUNCTIONS = [
  "rest-act:plugin/object@0.1.0#get",
  "wasi:random/random@0.2.12#get-random-bytes",
  "rest-act:plugin/host@0.1.0#log",
];

export type Envelope = {
  artifactSha256: string;
  imports: string[];
  functions: string[];
  artifact: Uint8Array;
};
export type CompileOutcome =
  | { ok: true; value: Envelope }
  | { ok: false; error: { code: string; message: string; minted: boolean } };
// `functions: null` omits the member, as a driver that predates envelope v2 would (the fail-closed test).
export const envelope = (
  over: Partial<Omit<Envelope, "functions">> & { functions?: string[] | null } = {},
): CompileOutcome => {
  const { functions = FUNCTIONS, ...rest } = over;
  return {
    ok: true,
    value: {
      artifactSha256: ENV_SHA,
      imports: IMPORTS,
      artifact: new Uint8Array([7, 7, 7]),
      ...rest,
      ...(functions === null ? {} : { functions }),
    } as Envelope,
  };
};
export const refuse = (code: string, message = `fake ${code}`): CompileOutcome => ({
  ok: false,
  error: { code, message, minted: true },
});

export type RunOutcome =
  | { ok: true; value: Uint8Array }
  | { ok: false; error: { code: string; message: string; minted: boolean } };
// The call options the core hands the driver: the header's three fields, the deadline and the imports.
export type RunCall = {
  expectedSha256: string;
  fuel: number;
  memoryBytes: number;
  deadlineMs: number;
  http?: boolean; // mode 0x03 (H17): set for a verb whose record carries `http`
  imports?: Record<string, Record<string, (...a: unknown[]) => unknown> | undefined>;
};
export const runErr = (code: string, message = `fake ${code}`, minted = true): RunOutcome => ({
  ok: false,
  error: { code, message, minted },
});

// Records every compile and every run; `next` decides a compile's outcome and `run` a run's (an echo by default).
// `pin` is mutable so a test can move it between deploys.
export function fakeWasm(
  next: (c: Uint8Array) => CompileOutcome | Promise<CompileOutcome> = () => envelope(),
) {
  const w = {
    pin: PIN,
    maxComponentBytes: 64,
    maxMemoryBytes: 32 * MiB, // below the 512 MiB header ceiling, so a clamp to the driver's would show
    next,
    compiles: [] as { component: Uint8Array; recompile: boolean }[],
    // The request deadline's signal of each compile, apart from `compiles` so those keep their shape (#240).
    compileSignals: [] as (AbortSignal | undefined)[],
    // The correlation id of each compile and each run, kept apart so the records stay what the core's own options make.
    compileIds: [] as (string | undefined)[],
    // The caller tree of each compile (ADR 0023), apart from `compiles` for the same reason.
    compileTrees: [] as unknown[],
    compile(component: Uint8Array, opts: { recompile: boolean }) {
      // Spreads the opts object it received, so a key the core adds at runtime shows in the record.
      // The request deadline's signal is not part of what a deploy's compile is asked (#240).
      const { signal, correlationId, tree, ...own } = opts as typeof opts & {
        signal?: AbortSignal;
        correlationId?: string;
        tree?: unknown;
      };
      w.compileTrees.push(tree);
      w.compileSignals.push(signal);
      w.compileIds.push(correlationId);
      w.compiles.push({ component: new Uint8Array(component), ...own });
      return Promise.resolve(w.next(component));
    },
    invokes: [] as { artifact: Uint8Array; input: Uint8Array; opts: RunCall }[],
    run: ((i) => ({ ok: true, value: i })) as (
      i: Uint8Array,
      o: RunCall,
    ) => RunOutcome | Promise<RunOutcome>,
    invoke(artifact: Uint8Array, input: Uint8Array, opts: RunCall) {
      w.invokes.push({ artifact: new Uint8Array(artifact), input: new Uint8Array(input), opts });
      return Promise.resolve(w.run(input, opts));
    },
  };
  return w;
}
export type FakeWasm = ReturnType<typeof fakeWasm>;

type WasmRigOpts = Omit<NonNullable<Parameters<typeof rig>[0]>, "runner"> & {
  wasm?: FakeWasm | null; // null: a runner without wasmVerbs
  composes?: boolean; // a runner that advertises composition
  preempts?: boolean; // false: an in-process driver, whose deadline cannot end a run (default true)
  heapCap?: boolean; // false: a runner that cannot lower the heap per call (default true)
};
export function wasmRig(o: WasmRigOpts = {}) {
  const { wasm, composes, preempts, heapCap, ...rest } = o;
  const w = wasm === null ? undefined : (wasm ?? fakeWasm());
  const runner = Object.assign(stubRunner(), {
    preempts: preempts ?? true,
    httpFrames: true,
    ...(heapCap === false ? {} : { heapCap: true }),
    ...(composes ? { asyncImports: true } : {}),
    ...(w ? { wasmVerbs: w } : {}),
  });
  return { ...rig({ httpVerbs: {}, ...rest, runner }), wasm: w as FakeWasm };
}

export const deployWasm = (r: Rig, route: string, o: Deploy = {}) =>
  deploy(r, route, { as: "alice", ...o, ct: WASM, src: o.src ?? COMPONENT });
export const putWasm = (r: Rig, path: string, o: Deploy = {}) =>
  putCode(r, path, { as: "alice", ...o, ct: WASM, src: o.src ?? COMPONENT });

// An ArtifactStore the test steers: each get can miss, throw or answer planted bytes, and every put is kept.
export function steerStore() {
  const s = {
    mode: "pass" as "pass" | "miss" | "throw" | "plant",
    planted: new Uint8Array([9, 9, 9]),
    failPut: false,
    gets: [] as string[],
    puts: [] as { key: string; bytes: Uint8Array }[],
    wrap: (inner: ArtifactStore): ArtifactStore => ({
      get(key) {
        s.gets.push(key);
        if (s.mode === "throw") throw new Error("store down");
        if (s.mode === "miss") return undefined;
        if (s.mode === "plant") return s.planted;
        return inner.get(key);
      },
      put(key, bytes) {
        s.puts.push({ key, bytes: new Uint8Array(bytes) });
        if (s.failPut) throw new Error("store full");
        return inner.put(key, bytes);
      },
    }),
  };
  return s;
}

// A component record written around the deploy, as a store shared with another host could hold it.
// `artifactHashes` is stored as given (a malformed value included); null leaves the field out.
export async function putWasmRaw(
  r: Rig,
  route: string,
  declarations: Record<string, unknown> = {},
  over: { artifactHashes?: unknown; code?: Uint8Array } = {},
) {
  const i = route.lastIndexOf(":");
  const v = await r.innerVerbs.put?.(
    {
      pattern: route.slice(0, i),
      name: route.slice(i + 1),
      declarations: { kind: "action", imports: STORED_IMPORTS, ...declarations },
      owner: "alice",
      lang: WASM,
      code: over.code ?? COMPONENT,
      ...(over.artifactHashes === null
        ? {}
        : {
            // Stored as given, so a test can plant a malformed list.
            artifactHashes: (over.artifactHashes ?? [
              { pin: PIN, sha256: ENV_SHA },
            ]) as VerbRecord["artifactHashes"],
          }),
    },
    null,
  );
  assert.equal(typeof v, "string", "putWasmRaw must create the record");
}

// Records every put the core makes to the verb store; `lose` makes each answer false (a lost race). A read-only store
// has no put at all, decided when the rig wraps it.
export function spyPuts(readOnly = false) {
  const s = {
    puts: [] as { ifVersion: string | null }[],
    results: [] as (string | false)[],
    lose: false,
    throws: false,
    wrap: (inner: VerbStore): VerbStore => {
      const { put: real, putBound: realBound, ...rest } = inner;
      if (readOnly) return rest;
      // Strict create and replace writes go through putBound (ADR 0027), so the same fault and the same count apply there.
      const write = async (go: () => Promise<string | false>, ifVersion: string | null) => {
        s.puts.push({ ifVersion });
        if (s.throws) throw new Error("store down");
        const r = s.lose ? false : await go();
        s.results.push(r);
        return r;
      };
      return {
        ...rest,
        put: (rec, ifVersion) =>
          write(
            async () =>
              (await (real as NonNullable<VerbStore["put"]>)(rec, ifVersion)) as string | false,
            ifVersion,
          ),
        ...(realBound
          ? {
              putBound: (rec, ifVersion, anchor, o) =>
                write(async () => realBound.call(inner, rec, ifVersion, anchor, o), ifVersion),
            }
          : {}),
      };
    },
  };
  return s;
}

// A distinct 64-hex hash per number, for rigs that move through many pins.
export const hashOf = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

// Lets every call already in flight reach its wait; a call that did not coalesce has compiled by then.
export const settle = (ms = 30) => new Promise<void>((f) => setTimeout(f, ms));

// Resolves once `cond` holds, so a test waits on an observable state instead of a fixed delay.
export async function until(cond: () => boolean, what: string, ms = 30_000) {
  const t = performance.now();
  while (!cond()) {
    if (performance.now() - t > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((f) => setTimeout(f, 2));
  }
}

// A promise a test resolves by hand, to hold a compile open.
export function gate() {
  let open!: () => void;
  const p = new Promise<void>((f) => {
    open = f;
  });
  return { p, open };
}

// Cores for different runner pins over one set of stores, as replicas in a rolling upgrade share them. Each core has its
// own fake driver (own pin, envelope hash and artifact bytes); `sp` sees every verb-store write of the writable cores
// and `store` every artifact get and put of all of them.
export type MixedCore = ReturnType<typeof wasmRig>;
export function mixedRig() {
  const m = memoryStore();
  const sp = spyPuts();
  const store = steerStore();
  const core = (pin: string, n: number, o: { readOnly?: boolean } = {}): MixedCore => {
    const w = fakeWasm();
    w.pin = pin;
    w.next = () => envelope({ artifactSha256: hashOf(n), artifact: new Uint8Array([n, n, n]) });
    return wasmRig({
      wasm: w,
      objects: () => m.objects,
      verbs: () => (o.readOnly ? spyPuts(true).wrap(m.verbs) : sp.wrap(m.verbs)),
      artifacts: () => store.wrap(m.artifacts),
    });
  };
  const record = (pattern: string, name: string) => m.verbs.get(pattern, name);
  return { m, sp, store, core, record };
}

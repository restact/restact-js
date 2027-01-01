// The in-process driver's wasm-verb member (ADR 0015 section 2): VALIDATE through the pinned compiler build.
// No node: imports, so it loads on any runtime.
import { pin, wasmCompiler, wasmRunner, wasmRunnerJspi } from "../gen/integrity.js";
import { instantiate } from "../gen/wasm_compiler/wasm_compiler.js";
import {
  type ImportObject,
  instantiate as instantiateRunner,
} from "../gen/wasm_runner/wasm_runner.js";
import { jspiCoreFile } from "./coreNames.ts";
import {
  compileModules,
  type Digest,
  loadFailure,
  type PluginImports,
  RunnerIntegrityError,
  type RunnerSource,
  readSource,
} from "./load.ts";
import {
  type AsyncCallOptions,
  type AsyncImports,
  type AsyncSpare,
  aborted,
  type CallOptions,
  checkCallOptions,
  frameFailure,
  isU8,
  type Outcome,
  type RunnerError,
  type Spare,
} from "./runner.ts";
import { isAborted, notSignal } from "./signal.ts";
import { createWasiStubs, withHost } from "./stubs.ts";
import type { Gate, Place } from "./suspend.ts";
import { checkTree, readOptions, type Tree } from "./tree.ts";
import {
  type CallLimits,
  composeRefusal,
  fuelImportAsync,
  mapValidateTrap,
  WASM_CODES,
} from "./wasmCodes.ts";
import {
  decodeEnvelope,
  encodeRun,
  encodeValidate,
  FUEL_IMPORT,
  MAX_MEMORY,
  WasmFrameError,
} from "./wasmFrame.ts";

export { fuelImportAsync, mapValidateTrap, WASM_CODES };

export type Envelope = {
  artifactSha256: string;
  imports: string[];
  functions: string[];
  artifact: Uint8Array;
};

type FuelImport = ImportObject["restactd:wasm-runner/fuel"];
// The wired compose functions; the call behind them is the sync or the awaiting one.
type FuelCompose = {
  invoke(verb: string, input: Uint8Array): Promise<unknown>;
  invokeLimited(verb: string, input: Uint8Array, limits: CallLimits): Promise<unknown>;
};

// The runtime build's per-frame fuel import: a verb's compose, limited or not, goes to the embedder's. `lent` never reaches
// the embedder (the core meters by the wall clock) and comes straight back as `back`, so no fuel is credited or lost.
export function fuelImport(
  invoke: (verb: string, input: Uint8Array) => unknown,
  invokeLimited: (verb: string, input: Uint8Array, limits: CallLimits) => unknown,
) {
  const metered = (run: () => unknown, lent: bigint) => {
    try {
      return { reply: run() as { tag: "ok"; val: Uint8Array }, back: lent };
    } catch (e) {
      return { reply: composeRefusal(e), back: lent };
    }
  };
  return {
    compose: (verb: string, input: Uint8Array, lent: bigint) =>
      metered(() => invoke(verb, input), lent),
    composeLimited: (verb: string, input: Uint8Array, limits: CallLimits, lent: bigint) =>
      metered(() => invokeLimited(verb, input, limits), lent),
    settle(_left: bigint): void {},
  } satisfies FuelImport;
}
// RUN carries only what the header holds (H11): the hash the compile recorded, the fuel and the memory cap.
export type WasmCall = AsyncCallOptions & {
  expectedSha256: string;
  fuel: number;
  memoryBytes: number;
};
export type WasmVerbs = {
  readonly pin: string; // sha256 of the pair's SHA256SUMS
  readonly maxComponentBytes: number; // refused before VALIDATE
  readonly maxMemoryBytes: number; // the ceiling a verb's memory is clamped to
  // A compile runs under the driver's own limit: the pool ends one at its validate limit, and the in-process driver
  // cannot interrupt one.
  compile(
    component: Uint8Array,
    opts: { recompile: boolean; signal?: AbortSignal; correlationId?: string; tree?: Tree },
  ): Promise<Outcome<Envelope>>;
  invoke(artifact: Uint8Array, input: Uint8Array, opts: WasmCall): Promise<Outcome<Uint8Array>>;
};

// What the js driver shares with the wasm one: the per-call imports wiring and the one outcome mapper.
export type WasmHost = {
  wire(): { slot: Spare["slot"]; plugin: PluginImports } & NonNullable<
    Parameters<typeof createWasiStubs>[0]
  >;
  runOn(
    spare: Spare,
    bytes: Uint8Array<ArrayBuffer>,
    imports: AsyncImports | undefined,
    deadlineAt: number,
    sink: CallOptions["onLog"],
    attested: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Outcome<Uint8Array>;
  // In JSPI mode a component runs on the JSPI build of the runner under the same cap as a script (ADR 0003, amendment of
  // 2026-11-29, Q15-1): a place first, then its imports suspend through the same race.
  jspi?: {
    gate: Gate;
    wire(): ReturnType<WasmHost["wire"]>;
    runOn(
      spare: AsyncSpare,
      bytes: Uint8Array<ArrayBuffer>,
      imports: AsyncImports | undefined,
      deadlineAt: number,
      sink: CallOptions["onLog"],
      attested: ReadonlySet<string>,
      signal?: AbortSignal,
    ): Promise<Outcome<Uint8Array>>;
  };
};

const MiB = 1024 * 1024;
const NONE = new Uint8Array();
const fail = (code: string, message: string): { ok: false; error: RunnerError } => ({
  ok: false,
  error: { code, message, minted: true },
});

// maxTicks is the js runner's variable; a wasm verb's guest gets no environment.
export const withoutEnv = <T extends { env?: unknown }>({
  env: _jsEnv,
  ...rest
}: T): Omit<T, "env"> => rest;

type Stubs = ReturnType<typeof createWasiStubs>;

type Mods = Record<string, WebAssembly.Module>;
// One lazy, cached load per build. A {modules} source that bundles only the js runner's modules holds
// neither build: scripts keep working and a wasm call is refused as unavailable (ADR 0015 section 8).
// The pool uses it on the main thread so a build is fetched and compiled once, however many jobs race.
export const lazyModules = (
  source: RunnerSource | undefined,
  map: Record<string, string>,
  digest?: Digest,
  // Modules this build shares with another: holding only those does not count as holding this build.
  shared: Record<string, string> = {},
) => {
  let modules: Promise<Mods> | undefined;
  let ready: Mods | undefined;
  return {
    // The modules get() would answer with, once they are loaded.
    ready: () => ready,
    present: () => {
      const read = source && readSource(source);
      if (!read || !("modules" in read)) return true;
      const given = read.modules as Mods;
      return Object.keys(map).some((n) => !Object.hasOwn(shared, n) && Object.hasOwn(given, n));
    },
    get(): Promise<Mods> {
      if (modules) return modules;
      const p = compileModules(source, map, { digest });
      modules = p;
      // Tampered bytes never improve on retry and stay cached; any other failure is retried.
      p.then(
        (mods) => {
          if (modules === p) ready = mods;
        },
        (e) => {
          if (modules === p && !(e instanceof RunnerIntegrityError)) modules = undefined;
        },
      );
      return p;
    },
  };
};

// `hook` sees each compile's stubs before the instance is built; tests use it to make the compiler's stderr
// receive a marker and trap. Nothing in the package passes one.
export function createWasmVerbs(
  source: RunnerSource | undefined,
  isClosed: () => boolean,
  hook?: (stubs: Stubs) => void,
  host?: WasmHost,
  componentCap?: number, // the pool worker's 2 MiB (ADR 0015 section 5); in process it stays 1 MiB
  memoryCeiling: number = 16 * MiB, // the pool worker's 512 MiB; set explicitly, never inferred from componentCap
  digest?: Digest, // the process child's synchronous hash; see compileModules
): WasmVerbs {
  const maxComponentBytes = componentCap ?? 1 * MiB;
  const maxMemoryBytes = memoryCeiling;
  const lazyBuild = (map: Record<string, string>, shared?: Record<string, string>) =>
    lazyModules(source, map, digest, shared);
  const compiler = lazyBuild(wasmCompiler);
  const runtime = lazyBuild(wasmRunner);
  const runtimeJspi = lazyBuild(wasmRunnerJspi, wasmRunner);
  const closed = () => fail("unavailable", "the runner is closed");

  return {
    pin,
    maxComponentBytes,
    maxMemoryBytes,
    async invoke(artifact, input, o) {
      try {
        if (isClosed()) return closed();
        const {
          deadlineMs,
          onLog: sink,
          imports,
          expectedSha256,
          fuel,
          memoryBytes,
          http,
          signal,
          tree,
        } = readOptions(
          o ?? ({} as WasmCall),
          "deadlineMs",
          "onLog",
          "imports",
          "expectedSha256",
          "fuel",
          "memoryBytes",
          "http",
          "signal",
          "tree",
        );
        const bad = checkCallOptions(input, deadlineMs, sink, signal) ?? checkTree(tree);
        if (bad) return bad;
        // Before the frame is built and the runtime loaded: the caller's deadline is already spent.
        if (isAborted(signal)) return aborted();
        if (!isU8(artifact)) return fail("host-error", "the artifact must be a Uint8Array");
        const deadlineAt = performance.now() + deadlineMs;
        const jspi = host?.jspi;
        // The place comes before the frame, so a queued call holds no copy of its input and artifact.
        let place: Place | undefined;
        if (jspi) {
          const acquired = jspi.gate.acquire(deadlineAt, signal);
          const got = acquired instanceof Promise ? await acquired : acquired;
          if (!got.ok) return got;
          place = got.value;
        }
        try {
          if (isClosed()) return closed();
          if (isAborted(signal)) return aborted();
          // The header is checked before anything loads: a refused one fetches no module (H11).
          let frame: Uint8Array<ArrayBuffer>;
          try {
            frame = encodeRun({
              hash: expectedSha256,
              fuel,
              // An out-of-range ask stays out of range so encodeRun still refuses it; only a valid one is clamped.
              memory:
                Number.isInteger(memoryBytes) && memoryBytes <= MAX_MEMORY
                  ? Math.min(memoryBytes, maxMemoryBytes)
                  : memoryBytes,
              artifact,
              input,
              http: http === true,
            });
          } catch (e) {
            return frameFailure(e);
          }
          // The frame holds both now; letting go of the caller's buffers lets the input and the artifact be collected
          // while the run is under way (#195).
          artifact = input = NONE;
          if (!host) return fail("unavailable", "this host cannot run wasm verbs");
          const build = jspi ? runtimeJspi : runtime;
          if (!build.present()) return fail("unavailable", "this host has no wasm runner");
          let mods: Mods;
          let glue: typeof import("../gen/wasm_runner_jspi/wasm_runner_jspi.js") | undefined;
          try {
            // The JSPI glue loads beside the modules, so a cold first run pays for the slower of the two.
            [mods, glue] = await Promise.all([
              build.get(),
              jspi ? import("../gen/wasm_runner_jspi/wasm_runner_jspi.js") : undefined,
            ]);
          } catch (e) {
            const f = loadFailure(e);
            return fail(f.code, f.message);
          }
          if (isClosed()) return closed(); // a load finishing after close() is dropped
          // An abort during the load, or a spent deadline, refuses before the verb's instance exists.
          if (isAborted(signal)) return aborted();
          if (performance.now() >= deadlineAt) return fail("timeout", "deadline exceeded");
          // A fresh runner instance per RUN, never shared across callers (H4).
          const { slot, ...wired } = (jspi ?? host).wire();
          const w = withoutEnv(wired);
          const stubs = createWasiStubs(w);
          // wire() always supplies compose; the cast narrows the wiring's generic signature.
          const compose = w.plugin["rest-act:plugin/compose"] as unknown as FuelCompose;
          const get = (name: string) => {
            const m = mods[jspi ? jspiCoreFile("wasm_runner_jspi", name) : `wasm_runner/${name}`];
            if (!m) throw new Error(`missing core module ${name}`);
            return m;
          };
          // The casts: w.plugin's type names no interface, and jco's typings show the async compose as synchronous.
          const root = glue
            ? await glue.instantiate(get, {
                ...withHost(stubs, w.plugin),
                [FUEL_IMPORT]: fuelImportAsync(compose.invoke, compose.invokeLimited),
              } as never)
            : await instantiateRunner(get, {
                ...withHost(stubs, w.plugin),
                [FUEL_IMPORT]: fuelImport(compose.invoke, compose.invokeLimited),
              } as never);
          if (isClosed()) return closed();
          if (jspi) {
            return await jspi.runOn(
              { inst: Object.assign(root, { end: stubs.end }) as AsyncSpare["inst"], slot },
              frame,
              imports,
              deadlineAt,
              sink,
              WASM_CODES,
              signal,
            );
          }
          return host.runOn(
            { inst: Object.assign(root, { end: stubs.end }) as Spare["inst"], slot },
            frame,
            imports,
            deadlineAt,
            sink,
            WASM_CODES,
            signal,
          );
        } finally {
          place?.release();
        }
      } catch {
        return fail("host-error", "the host failed during the call");
      }
    },
    async compile(component, o) {
      if (isClosed()) return closed();
      const { signal, tree, recompile } = readOptions(o, "signal", "tree", "recompile");
      if (notSignal(signal)) return fail("host-error", "signal must be an AbortSignal");
      const badTree = checkTree(tree);
      if (badTree) return badTree;
      if (isAborted(signal)) return aborted();
      // The cap comes first: nothing over it is fetched or compiled (H12).
      let frame: Uint8Array;
      try {
        frame = encodeValidate(component, maxComponentBytes);
      } catch (e) {
        return frameFailure(e);
      }
      // A Worker that bundles only the js runner's modules has no compiler: scripts keep working and a
      // deploy is refused as unavailable (ADR 0015 section 8).
      if (!compiler.present()) return fail("unavailable", "this host has no wasm compiler");
      let mods: Mods;
      try {
        mods = await compiler.get();
      } catch (e) {
        const f = loadFailure(e);
        return fail(f.code, f.message);
      }
      if (isClosed()) return closed(); // a load finishing after close() is dropped
      // A compile cannot be interrupted in process, so the signal is checked at each gap before it starts (#240).
      if (isAborted(signal)) return aborted();
      // A fresh compiler instance per VALIDATE, never shared across callers (H4).
      const stubs = createWasiStubs({ capture: true });
      hook?.(stubs);
      try {
        const root = await instantiate((name) => {
          const m = mods[`wasm_compiler/${name}`];
          if (!m) throw new Error(`missing core module ${name}`);
          return m;
        }, stubs as never);
        if (isClosed()) return closed();
        if (isAborted(signal)) return aborted();
        const env = decodeEnvelope(root.invoke(frame));
        return {
          ok: true,
          value: {
            artifactSha256: env.hash,
            imports: env.imports,
            functions: env.functions,
            artifact: env.artifact.slice(),
          },
        };
      } catch (e) {
        if (e instanceof WasmFrameError)
          return fail("internal", "the compiler returned a malformed envelope");
        // The compiler's own refusal arrives as an err the glue throws with a payload.
        const p = (e as { payload?: { code?: unknown; message?: unknown } } | null)?.payload;
        if (typeof p?.code === "string" && typeof p.message === "string")
          return fail(p.code, p.message);
        return {
          ok: false,
          error: mapValidateTrap({ capture: stubs.captured(), recompile }),
        };
      }
    },
  };
}

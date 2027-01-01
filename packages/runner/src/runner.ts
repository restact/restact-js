// The in-process driver: a fresh component instance per call, plus one spare made ahead (ADR 0003), the
// per-call imports, the deadline and the `minted` bit. No node: imports, so it loads on any runtime.

import type { ImportObject } from "../gen/js_runner.js";
import {
  ABORTED,
  aborted,
  Call,
  checkCallOptions,
  checkMaxTicks,
  endRun,
  failed,
  frameFailure,
  type InstanceLike,
  isOverflow,
  isRefusal,
  isU8,
  PluginAbort,
  RUNNER_CODES,
  runOnAsync,
  type Slot,
  TICK_CAP_ENV,
  validateOverflow,
} from "./call.ts";
import {
  encodeFrame,
  FRAME_HTTP,
  FRAME_RUN,
  FRAME_VALIDATE,
  MAX_INPUT_BYTES,
  MAX_SOURCE_BYTES,
  PayloadTooLargeError,
} from "./frame.ts";
import {
  type Digest,
  type JspiRunnerComponent,
  loadFailure,
  loadJspiRunner,
  loadRunner,
  measuresScripts,
  type PluginImports,
  pluginFunctions,
  type RunnerComponent,
  RunnerIntegrityError,
  type RunnerSource,
} from "./load.ts";
import { isAborted, notSignal } from "./signal.ts";
import type { LogEntry } from "./stubs.ts";
import {
  checkCount,
  chooseAsyncImports,
  createGate,
  DEFAULT_MAX_QUEUE,
  DEFAULT_MAX_SUSPENDED,
  type Place,
  suspendable,
} from "./suspend.ts";
import { checkTree, readOptions, type Tree } from "./tree.ts";
import { createWasmVerbs, type WasmVerbs } from "./wasm.ts";
import { checkMemoryOption } from "./wasmFrame.ts";

export type { Slot };
export {
  ABORTED,
  aborted,
  checkCallOptions,
  checkMaxTicks,
  failed,
  frameFailure,
  isRefusal,
  isU8,
  RUNNER_CODES,
  runOnAsync,
  TICK_CAP_ENV,
};
// The driver alone sets retryAfterMs on a refusal it minted (unavailable or child-time quota).
// The core turns it into Retry-After on a root refusal. An executor's claim never carries it.
export type RunnerError = { code: string; message: string; minted: boolean; retryAfterMs?: number };
export type Outcome<T> =
  | { ok: true; value: T; computeUnits?: number }
  | { ok: false; error: RunnerError };
export type PropertyValue = { tag: "text"; val: string } | { tag: "json"; val: string };

// Imports are synchronous on the synchronous build; where the engine has JSPI (`asyncImports` is true) they may return
// promises, see AsyncImports. To refuse, throw a plain `{code, message}`; any other throw is host-error.
// Every embedder-suppliable function of the WIT interfaces, typed from the generated declarations. The compose functions
// are the exception: each takes the tree's remaining time as one more argument. host.log is the runner's own, never supplied.
type Plugin<K extends "event" | "host" | "identity" | "llm" | "object" | "request" | "response"> =
  Partial<ImportObject[`rest-act:plugin/${K}` & keyof ImportObject]>;
export type Imports = {
  compose?: {
    // `remainingMs` is the tree's time left; the embedder runs the child under min(its own limit, this). `signal`,
    // where a driver gives one, aborts if the composing frame ends while this import is open: end the child then.
    invoke?(
      verb: string,
      input: Uint8Array,
      call: { remainingMs: number; signal?: AbortSignal },
    ): Uint8Array;
    // A child under limits of its own (feature composition-limits), beside the time left. Unsupplied, the verb's
    // composeLimited is unsupported-feature and no child runs. The limits come as the verb wrote them: refuse a call with
    // neither, or with a zero one, as invalid-input.
    invokeLimited?(
      verb: string,
      input: Uint8Array,
      limits: { fuel?: bigint; wallMs?: number },
      call: { remainingMs: number; signal?: AbortSignal },
    ): Uint8Array;
  };
  event?: Plugin<"event">;
  host?: Omit<Plugin<"host">, "log">;
  llm?: Plugin<"llm">;
  identity?: Plugin<"identity">;
  object?: Plugin<"object">;
  request?: Plugin<"request">;
  response?: Plugin<"response">;
};

// Imports for an adapter that lets an import suspend: each function may return a promise of what it would return.
type MaySuspend<T> = {
  [K in keyof T]?: NonNullable<T[K]> extends (...a: infer A) => infer R
    ? (...a: A) => R | Promise<R>
    : T[K];
};
export type AsyncImports = { [K in keyof Required<Imports>]?: MaySuspend<NonNullable<Imports[K]>> };

// `onLog` replaces the runner-level sink for this call only.
// `http` runs the verb in HTTP mode (frame 0x03), where it may read the request and shape the response.
export type CallOptions = {
  deadlineMs: number;
  imports?: Imports;
  onLog?: (e: LogEntry) => void;
  http?: boolean;
  // #240: the request deadline's signal. An aborted call is `timeout`.
  signal?: AbortSignal;
  // Names the call in a pool's events; accepted and ignored in process.
  correlationId?: string;
  // The call's place in a tree of composed calls and the tenant it is charged to (ADR 0026, ADR 0023 amendment
  // 2026-12-04). A pool shares its places between tenants by it; the in-process runner checks it and ignores it. A
  // malformed one is host-error.
  tree?: Tree;
  // Lowers this call's QuickJS heap below the runner's 24 MiB (restactd ADR-0171): an integer of at least 1 MiB, else
  // the call is host-error. Omitted, or at or above 24 MiB, the call gets the 24 MiB heap.
  heapBytes?: number;
};

// What `invoke` takes: the same options with imports that may suspend.
export type AsyncCallOptions = Omit<CallOptions, "imports"> & { imports?: AsyncImports };

// Thrown by invokeSync until the modules have loaded: a synchronous caller cannot wait for them. The call
// starts the load, so a retry after the load lands succeeds.
export class RunnerNotReadyError extends Error {
  override name = "RunnerNotReadyError";
  constructor() {
    super(
      "the runner has not loaded its modules yet; the load has started, so retry, or await an invoke or validate",
    );
  }
}

export type Runner = {
  validate(
    source: string,
    opts?: { signal?: AbortSignal; correlationId?: string; tree?: Tree },
  ): Promise<Outcome<void>>;
  // `imports` may return promises where `asyncImports` is true; on the synchronous build a promise is host-error.
  invoke(source: string, input: Uint8Array, opts: AsyncCallOptions): Promise<Outcome<Uint8Array>>;
  // In process only, for composition where the import must return bytes. Blocks the thread and cannot be
  // preempted; the deadline is checked at imports. Instantiates synchronously from the compiled modules. Where
  // `asyncImports` is true it answers host-error without loading anything: the synchronous modules are not loaded.
  invokeSync(source: string, input: Uint8Array, opts: CallOptions): Outcome<Uint8Array>;
  readonly httpFrames: true; // the runner accepts frame mode 0x03
  readonly computeUnits: boolean;
  readonly heapCap: true; // the runner honours CallOptions.heapBytes
  // true: an import may return a promise and the instance suspends at it (the JSPI build); false: imports must return
  // synchronously. The pool's may be async.
  readonly asyncImports: boolean;
  readonly preempts: false; // in process a native builtin call runs past the deadline (ADR 0010 section 7)
  readonly wasmVerbs: WasmVerbs;
  close(): Promise<void>;
};

export type Spare = { inst: Awaited<ReturnType<RunnerComponent["instantiate"]>>; slot: Slot };

// Not exported from the package entries: only the pool's worker can raise the in-process component cap, which a
// caller's thread cannot preempt. A string key in the options would be reachable by any embedder.
export const poolCap = Symbol("poolCap");
// Internal, like poolCap: the warm-up of a pool worker or child, and the refill of a host that passes ownerRefills.
// It loads the modules and builds the spare instance if there is none, with no parse.
export const warmUp = Symbol("warmUp");

export type RunnerOptions = {
  wasm?: RunnerSource;
  onLog?: (e: LogEntry) => void;
  // Lowers the runner's per-call tick cap (default and ceiling 4,000,000); a call that spends it ends in cpu-budget.
  maxTicks?: number;
  // The ceiling a wasm verb's memory clamps to, 65,536 to 536,870,912; default 16 MiB.
  wasmMaxMemoryBytes?: number;
  // Omitted: the JSPI build where WebAssembly.Suspending and promising exist, else the synchronous one. false forces the
  // synchronous build; true requires JSPI and throws at construction where it is absent.
  asyncImports?: boolean;
  // JSPI build only: how many calls may hold an instance at once (default 8, an integer of at least 1), and how many may
  // wait for a place (default 64, an integer of at least 0). A call past both is `unavailable`.
  maxSuspended?: number;
  maxQueue?: number;
};

// Instances of the JSPI build hand back a promise from invoke.
export type AsyncSpare = { inst: InstanceLike<Promise<Uint8Array>>; slot: Slot };

// Runs one framed call on an instance; shared by the async path (the spare) and invokeSync (a fresh one).
const runOn = (
  { inst, slot }: Spare,
  bytes: Uint8Array<ArrayBuffer>,
  imports: AsyncImports | undefined,
  deadlineAt: number,
  sink: ((e: LogEntry) => void) | undefined,
  attested?: ReadonlySet<string>,
  signal?: AbortSignal,
): Outcome<Uint8Array> => {
  const call = new Call(imports ?? {}, deadlineAt, attested);
  call.sink = sink;
  call.signal = signal;
  slot.call = call;
  try {
    let result: Outcome<Uint8Array>;
    try {
      const value = inst.invoke(bytes);
      if (!call.failure) call.check();
      result = { ok: true, value };
    } catch (e) {
      result = { ok: false, error: call.outcome(e) };
    }
    return endRun(call, inst, result);
  } finally {
    slot.call = undefined;
  }
};

export function createRunner(opts: RunnerOptions = {}): Runner {
  // Read once: a getter must not change between the check and the use.
  const read = readOptions(
    opts,
    "maxTicks",
    "wasmMaxMemoryBytes",
    "asyncImports",
    "maxSuspended",
    "maxQueue",
    "onLog",
    "wasm",
  );
  const { maxTicks, wasm } = read;
  checkMaxTicks(maxTicks);
  const memoryOption = checkMemoryOption(read.wasmMaxMemoryBytes);
  // Checked in both modes: a bad option is a caller bug whichever build the engine gives.
  const jspi = chooseAsyncImports(read.asyncImports);
  const maxSuspended = checkCount("maxSuspended", read.maxSuspended, DEFAULT_MAX_SUSPENDED, 1);
  const maxQueue = checkCount("maxQueue", read.maxQueue, DEFAULT_MAX_QUEUE, 0);
  const gate = jspi ? createGate(maxSuspended, maxQueue) : undefined;
  const seam = (
    opts as {
      [poolCap]?: {
        component?: unknown;
        memory?: unknown;
        rawLog?: unknown;
        digest?: Digest;
        ownerRefills?: unknown;
      };
    }
  )[poolCap];
  const ownerRefills = seam?.ownerRefills === true; // the owner calls warmUp itself
  const raw = seam?.rawLog === true; // a pool worker's log lines go to the host as raw text
  // The memory ceiling is its own field, never inferred from the component cap.
  const field = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
  const cap = field(seam?.component);
  const digest = typeof seam?.digest === "function" ? seam.digest : undefined;
  const ceiling = field(seam?.memory) ?? memoryOption;
  let component: Promise<RunnerComponent> | undefined;
  let jspiComponent: Promise<JspiRunnerComponent> | undefined;
  let closed = false;
  let permanent: unknown; // the cached integrity failure: invokeSync reports it instead of waiting
  let loaded: RunnerComponent | undefined; // set once the modules are compiled: invokeSync needs them

  // An instance can be built before its call, so its imports read the call it is later given through the slot. On the
  // JSPI build every import is awaited, so it reaches the call's dispatchAsync.
  const wire = (suspends = false) => {
    const slot: Slot = {};
    const plugin: PluginImports = {};
    for (const [iface, fns] of Object.entries(pluginFunctions)) {
      plugin[`rest-act:plugin/${iface}`] = Object.fromEntries(
        fns.map((fn) => [
          fn,
          suspends
            ? async (...args: unknown[]) => {
                // Fail closed: an import with no invocation attached must not look like success.
                if (!slot.call) throw new PluginAbort("unavailable", "no invocation is attached");
                return await slot.call.dispatchAsync(iface, fn, args);
              }
            : (...args: unknown[]) => {
                if (!slot.call) throw new PluginAbort("unavailable", "no invocation is attached");
                return slot.call.dispatch(iface, fn, args);
              },
        ]),
      );
    }
    const onLog = (e: LogEntry) => {
      const call = slot.call;
      if (call) return call.log(e, read.onLog);
      // No call attached: the runner-level sink only, and nothing to record a failure on.
      try {
        const r: unknown = read.onLog?.(e);
        if (r && typeof (r as PromiseLike<unknown>).then === "function")
          (r as PromiseLike<unknown>).then(undefined, () => {});
      } catch {}
    };
    return {
      slot,
      plugin,
      env: maxTicks === undefined ? undefined : ([[TICK_CAP_ENV, String(maxTicks)]] as const),
      onLog,
      raw,
      wanted: () => !!(slot.call?.sink ?? read.onLog),
      deadline: () => slot.call?.check(),
    };
  };
  const build = async (): Promise<Spare> => {
    component ??= loadRunner(wasm, digest);
    const comp = component;
    try {
      loaded = await comp;
    } catch (e) {
      // Tampered bytes never improve on retry, so that failure stays cached; any other is retried.
      if (component === comp && !(e instanceof RunnerIntegrityError)) component = undefined;
      else if (e instanceof RunnerIntegrityError) permanent = e;
      throw e;
    }
    if (closed) throw new Error("the runner is closed"); // a build finishing after close() is dropped
    const { slot, ...instOpts } = wire();
    return { inst: await loaded.instantiate(instOpts), slot };
  };
  const buildAsync = async (): Promise<AsyncSpare> => {
    jspiComponent ??= loadJspiRunner(wasm, digest);
    const comp = jspiComponent;
    let loadedJspi: JspiRunnerComponent;
    try {
      loadedJspi = await comp;
    } catch (e) {
      if (jspiComponent === comp && !(e instanceof RunnerIntegrityError)) jspiComponent = undefined;
      throw e;
    }
    if (closed) throw new Error("the runner is closed");
    const { slot, ...instOpts } = wire(true);
    return { inst: await loadedJspi.instantiate(instOpts), slot };
  };
  // At most one spare made ahead. A spare that failed to build is dropped, not handed out.
  const spares = <T>(make1: () => Promise<T>) => {
    let spare: Promise<T> | undefined;
    let built = false; // an instance has been built, so the modules have loaded
    const make = () => {
      const p: Promise<T> = make1().then(
        (v) => {
          built = true;
          return v;
        },
        (e) => {
          if (spare === p) spare = undefined;
          throw e;
        },
      );
      return p;
    };
    return {
      // `retry` is for the caller's rejection branch, so a ready spare costs its call no extra turn. A replacement can
      // fail after a call took it, and that failure is not the call's: `retry` builds it an instance of its own, once.
      // It rethrows the failure of the call's own build and of a first load, which would read the source again. It is
      // undefined for an aborted call, which answers as aborted and builds nothing.
      take(signal?: AbortSignal) {
        const s = spare;
        spare = undefined;
        const replacement = s !== undefined && built;
        return {
          inst: s ?? make(),
          retry: (e: unknown): Promise<T> | undefined => {
            if (!replacement || closed) throw e;
            return isAborted(signal) ? undefined : make();
          },
        };
      },
      start() {
        spare ??= make();
        return spare;
      },
      drop() {
        spare = undefined;
      },
    };
  };
  const syncSpares = spares(build);
  const asyncSpares = spares(buildAsync);
  // Two microtasks: the caller resumes after the second, so a call it makes at once takes the pending replacement, and
  // the replacement's synchronous wiring runs only after the caller has resumed.
  const refill = (s: { start: () => Promise<unknown> }) => {
    if (ownerRefills) return;
    queueMicrotask(() =>
      queueMicrotask(() => {
        if (!closed) s.start().catch(() => {}); // a failed build is dropped, and the next call makes its own
      }),
    );
  };

  const tryFrame = (frame: () => Uint8Array<ArrayBuffer>) => {
    try {
      return { bytes: frame() };
    } catch (e) {
      return frameFailure(e);
    }
  };

  const run = async (
    frame: () => Uint8Array<ArrayBuffer>,
    imports: AsyncImports | undefined,
    deadlineAt: number,
    sink?: (e: LogEntry) => void,
    signal?: AbortSignal,
  ): Promise<Outcome<Uint8Array>> => {
    if (closed) return failed("unavailable", "the runner is closed");
    if (isAborted(signal)) return aborted();
    const framed = tryFrame(frame);
    if (!("bytes" in framed)) return framed;
    let spareInst: Spare;
    try {
      const taken = syncSpares.take(signal);
      try {
        spareInst = await taken.inst;
      } catch (e) {
        const again = taken.retry(e);
        if (!again) return aborted();
        spareInst = await again;
      }
    } catch (e) {
      if (closed) return failed("unavailable", "the runner is closed");
      const f = loadFailure(e);
      return failed(f.code, f.message);
    }
    try {
      if (closed) return failed("unavailable", "the runner is closed"); // closed while the build ran
      if (isAborted(signal)) return aborted(); // the cold load can outlast the deadline (#240)
      return runOn(spareInst, framed.bytes, imports, deadlineAt, sink, undefined, signal);
    } finally {
      refill(syncSpares);
    }
  };

  // The JSPI build's run: a place under the cap first, held until the guest has unwound, and a frame built only once
  // the call has its place, so a queued call holds no copy of its input. `placed` is false for validate, which makes no
  // import call and so never suspends.
  const runAsync = async (
    frame: () => Uint8Array<ArrayBuffer>,
    imports: AsyncImports | undefined,
    deadlineAt: number,
    sink?: (e: LogEntry) => void,
    signal?: AbortSignal,
    placed = true,
  ): Promise<Outcome<Uint8Array>> => {
    if (closed) return failed("unavailable", "the runner is closed");
    if (isAborted(signal)) return aborted();
    let place: Place | undefined;
    if (placed) {
      const acquired = (gate as NonNullable<typeof gate>).acquire(deadlineAt, signal);
      const got = acquired instanceof Promise ? await acquired : acquired;
      if (!got.ok) return got;
      place = got.value;
    }
    try {
      if (closed) return failed("unavailable", "the runner is closed");
      if (isAborted(signal)) return aborted();
      const framed = tryFrame(frame);
      if (!("bytes" in framed)) return framed;
      let spareInst: AsyncSpare;
      try {
        const taken = asyncSpares.take(signal);
        try {
          spareInst = await taken.inst;
        } catch (e) {
          const again = taken.retry(e);
          if (!again) return aborted();
          spareInst = await again;
        }
      } catch (e) {
        if (closed) return failed("unavailable", "the runner is closed");
        const f = loadFailure(e);
        return failed(f.code, f.message);
      }
      try {
        if (closed) return failed("unavailable", "the runner is closed");
        if (isAborted(signal)) return aborted();
        return await runOnAsync(
          spareInst,
          framed.bytes,
          suspendable(imports, spareInst.slot, deadlineAt, signal),
          deadlineAt,
          sink,
          undefined,
          signal,
        );
      } finally {
        refill(asyncSpares);
      }
    } finally {
      place?.release();
    }
  };

  const utf8 = new TextEncoder();
  // Each UTF-16 unit is at least one UTF-8 byte, so a longer string is over the cap without encoding it.
  const encodeSource = (source: string) => {
    if (source.length > MAX_SOURCE_BYTES)
      throw new PayloadTooLargeError("script exceeds the source cap");
    return utf8.encode(source);
  };
  const badSource = failed("host-error", "the script source must be a string");
  const badSignal = failed("host-error", "signal must be an AbortSignal");
  const validate: Runner["validate"] = async (source, o) => {
    if (typeof source !== "string") return badSource;
    const { signal, tree } = readOptions(o ?? {}, "signal", "tree");
    if (notSignal(signal)) return badSignal;
    const badTree = checkTree(tree);
    if (badTree) return badTree;
    const frame = () => encodeFrame(FRAME_VALIDATE, encodeSource(source));
    const r = jspi
      ? await runAsync(frame, undefined, Number.POSITIVE_INFINITY, undefined, signal, false)
      : await run(frame, undefined, Number.POSITIVE_INFINITY, undefined, signal);
    return r.ok ? { ok: true, value: undefined } : validateOverflow(r);
  };
  // Shared by invoke and invokeSync.
  const prepare = (source: unknown, input: unknown, o: AsyncCallOptions | undefined) => {
    if (typeof source !== "string") return badSource;
    const {
      deadlineMs,
      imports,
      onLog: sink,
      signal,
      http,
      heapBytes,
      tree,
    } = readOptions(
      o ?? ({} as Partial<AsyncCallOptions>),
      "deadlineMs",
      "imports",
      "onLog",
      "signal",
      "http",
      "heapBytes",
      "tree",
    );
    const mode = http === true ? FRAME_HTTP : FRAME_RUN;
    const bad = checkCallOptions(input, deadlineMs, sink, signal) ?? checkTree(tree);
    if (bad) return bad;
    return {
      frame: () => {
        // byteLength works across realms; checked first so an oversized input is never copied.
        if ((input as Uint8Array).byteLength > MAX_INPUT_BYTES)
          throw new PayloadTooLargeError("input exceeds the input cap");
        return encodeFrame(
          mode,
          encodeSource(source),
          new Uint8Array(input as Uint8Array),
          heapBytes,
        );
      },
      imports,
      sink,
      signal,
      deadlineAt: performance.now() + (deadlineMs as number),
    };
  };
  const syncOnly = failed(
    "host-error",
    "invokeSync needs the synchronous build; create the runner with asyncImports: false",
  );
  // The warm-up is the pool worker's hook; it stays off the public Runner type.
  const runner: Runner & { [warmUp]: () => Promise<void> } = {
    validate,
    invoke: async (source, input, o) => {
      try {
        const p = prepare(source, input, o);
        if (!("frame" in p)) return p;
        if (jspi) return await runAsync(p.frame, p.imports, p.deadlineAt, p.sink, p.signal);
        return await run(p.frame, p.imports, p.deadlineAt, p.sink, p.signal);
      } catch {
        return failed("host-error", "the host failed during the call");
      }
    },
    invokeSync: (source, input, o) => {
      // Known at construction: nothing loads and nothing is instantiated.
      if (jspi) return syncOnly;
      try {
        const p = prepare(source, input, o);
        if (!("frame" in p)) return p;
        if (closed) return failed("unavailable", "the runner is closed");
        if (isAborted(p.signal)) return aborted();
        if (!loaded) {
          if (permanent) {
            const f = loadFailure(permanent);
            return failed(f.code, f.message);
          }
          syncSpares.start().catch(() => {}); // starts the load once; the instance becomes the next spare
          throw new RunnerNotReadyError();
        }
        const framed = tryFrame(p.frame);
        if (!("bytes" in framed)) return framed;
        const { slot, ...instOpts } = wire();
        let spareInst: Spare;
        try {
          spareInst = { inst: loaded.instantiateSync(instOpts), slot };
        } catch (e) {
          if (isOverflow(e)) return failed("memory-limit", "call stack exhausted");
          const f = loadFailure(e);
          return failed(f.code, f.message);
        }
        return runOn(spareInst, framed.bytes, p.imports, p.deadlineAt, p.sink, undefined, p.signal);
      } catch (e) {
        if (e instanceof RunnerNotReadyError) throw e;
        // The overflow can land again while mapping the first one to an outcome.
        if (isOverflow(e)) return failed("memory-limit", "call stack exhausted");
        return failed("host-error", "the host failed during the call");
      }
    },
    [warmUp]: async () => {
      if (closed) throw new Error("the runner is closed");
      await (jspi ? asyncSpares.start() : syncSpares.start());
    },
    wasmVerbs: createWasmVerbs(
      wasm,
      () => closed,
      undefined,
      {
        wire,
        runOn,
        jspi: gate && {
          gate,
          wire: () => wire(true),
          runOn: (spare, bytes, imports, deadlineAt, sink, attested, signal) =>
            runOnAsync(
              spare,
              bytes,
              suspendable(imports, spare.slot, deadlineAt, signal),
              deadlineAt,
              sink,
              attested,
              signal,
            ),
        },
      },
      cap,
      ceiling,
      digest,
    ),
    httpFrames: true,
    computeUnits: measuresScripts(wasm),
    heapCap: true,
    asyncImports: jspi,
    preempts: false,
    close: async () => {
      closed = true;
      syncSpares.drop();
      asyncSpares.drop();
      gate?.close();
    },
  };
  return runner;
}

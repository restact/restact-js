// The worker pool (ADR 0003, ADR 0023 section 7): modules compiled once on the main thread, one in-process driver per
// slot, imports run on the main thread through a blocking bridge, and the deadline enforced by ending the slot (terminate()
// on a Node thread, SIGKILL on a Deno or Bun child process). The queue, the slots, the backoff and the events are the
// scheduler's; this file keeps the options and the four calls.
import { pin, wasmCompiler, wasmRunner } from "../../gen/integrity.js";
import type { ExecutorCounts, ExecutorEvent } from "../events.ts";
import { heapCapToSend, MAX_INPUT_BYTES, MAX_SOURCE_BYTES } from "../frame.ts";
import { compileModules, loadFailure, type RunnerSource } from "../load.ts";
import {
  aborted,
  checkCallOptions,
  checkMaxTicks,
  failed,
  frameFailure,
  isU8,
  type Outcome,
  type Runner,
} from "../runner.ts";
import {
  checkMaxQueuedBytes,
  createScheduler,
  type SchedulerImports,
  type WasmJob as SchedulerWasmJob,
  unavailable,
} from "../scheduler.ts";
import { isAborted, onAbort as listenAbort, notSignal } from "../signal.ts";
import type { LogEntry } from "../stubs.ts";
import { jspiAvailable } from "../suspend.ts";
import { badTree, parseTree, type Tree } from "../tree.ts";
import { type Envelope, lazyModules, type WasmCall, type WasmVerbs } from "../wasm.ts";
import { checkMemoryOption, checkRun, checkValidate, MAX_MEMORY } from "../wasmFrame.ts";
import { checkChildSupport, createChildFactory } from "./childproc.ts";
import { checkPackageFiles } from "./located.ts";
import { nodeSource } from "./source.ts";
import { createThreadFactory } from "./thread.ts";

export type PoolOptions = {
  size?: number;
  maxWorkers?: number;
  // Calls waiting on the pool's cold load count here as well as calls queued behind busy workers.
  maxQueue?: number;
  // The most bytes the calls waiting on the cold load or in the queue may hold, 16,777,216 to Number.MAX_SAFE_INTEGER;
  // default 268,435,456. A call counts its input, its component or artifact and twice its source length. A call over
  // it, or over maxQueue, is unavailable.
  maxQueuedBytes?: number;
  // Most trees of one tenant (a call's `tree.tenant`) that hold a worker at once: an integer from 1 to `size`, else a
  // RangeError. Default size - 1, at least 1, so a second tenant's call always finds a place; `size` turns the share off.
  // A free place goes to the tenant whose last call started longest ago; the last free place goes first to a call of a
  // tree that already holds a worker. Calls with no `tree` are one group with no share.
  maxRunningPerKey?: number;
  onLog?: (e: LogEntry) => void;
  wasm?: RunnerSource;
  // Lowers the runner's per-call tick cap in every worker (see RunnerOptions).
  maxTicks?: number;
  // The ceiling a wasm verb's memory clamps to, 65,536 to 536,870,912; default 512 MiB.
  wasmMaxMemoryBytes?: number;
  // Operator events: a worker that failed to start, was lost, or whose end was not observed. A throw or a
  // rejection from it touches no call. Absent, each event is one console.warn line.
  onEvent?: (e: ExecutorEvent) => void;
};
// Imports may be async here: they run on the main thread.
export type PoolImports = SchedulerImports;
export type Pool = {
  validate(
    source: string,
    opts?: { signal?: AbortSignal; correlationId?: string; tree?: Tree },
  ): ReturnType<Runner["validate"]>;
  invoke(
    source: string,
    input: Uint8Array,
    opts: {
      deadlineMs: number;
      imports?: PoolImports;
      onLog?: (e: LogEntry) => void;
      http?: boolean;
      heapBytes?: number; // see CallOptions
      signal?: AbortSignal; // #240
      // Names the call in the pool's events: 1 to 128 printable ASCII characters, else the call is host-error.
      correlationId?: string;
      // See CallOptions; the pool counts it against its tenant's share and never sends it to a worker.
      tree?: Tree;
    },
  ): Promise<Outcome<Uint8Array>>;
  // A fresh frozen snapshot of the executors' counts.
  readonly executors: ExecutorCounts;
  readonly httpFrames: true; // the runner accepts frame mode 0x03
  readonly heapCap: true; // the pool honours heapBytes
  readonly asyncImports: true; // imports may return promises: they run on the main thread
  readonly composes: true; // on worker threads and on child processes alike (ADR 0010 section 7)
  readonly preempts: true; // the deadline ends a running invocation: terminate() on Node, SIGKILL of a child process on Deno and Bun
  readonly wasmVerbs: PoolWasmVerbs;
  close(): Promise<void>;
};

export type WasmJob = SchedulerWasmJob;
// Imports here run on the main thread, so they may return promises.
export type PoolWasmVerbs = Omit<WasmVerbs, "invoke" | "compile"> & {
  compile(
    component: Uint8Array,
    opts: Parameters<WasmVerbs["compile"]>[1] & { correlationId?: string; tree?: Tree },
  ): ReturnType<WasmVerbs["compile"]>;
  invoke(
    artifact: Uint8Array,
    input: Uint8Array,
    opts: Omit<WasmCall, "imports"> & {
      imports?: PoolImports;
      correlationId?: string;
    },
  ): Promise<Outcome<Uint8Array>>;
};

type Mods = Record<string, WebAssembly.Module>;
const VALIDATE_MS = 10_000;
const MiB = 1024 * 1024;
const MAX_TIMER_MS = 2_147_483_647; // setTimeout treats a longer delay as 1 ms; a longer deadline ends here
const utf8 = new TextEncoder();
const CORRELATION = /^[\x21-\x7e]{1,128}$/;

// A bad id resolves host-error before anything runs, as a bad signal does.
const badCorrelation = (id: unknown) =>
  id === undefined || (typeof id === "string" && CORRELATION.test(id))
    ? undefined
    : failed("host-error", "correlationId must be 1 to 128 printable ASCII characters");

// On Deno and Bun terminate() does not stop a wasm loop or a JS verb kept from QuickJS's interrupt check (#487), so a slot
// there is a child process that is killed at the deadline (ADR 0023 section 7). Read per createPool call.
function usesChildProcesses(): boolean {
  const g = globalThis as { Deno?: unknown; Bun?: unknown };
  return g.Deno !== undefined || g.Bun !== undefined || process.versions.bun !== undefined;
}

// A slot is a process of the host's own runtime, so a Deno host must be allowed to run it. Asked up front, because the
// scheduler reports a failed spawn only as a failed start and the flag is what the operator needs to read. A permission
// that would prompt is not refused here: the spawn asks.
function checkDenoRun(): void {
  const deno = (
    globalThis as {
      Deno?: {
        permissions?: {
          querySync?(d: { name: "run"; command: string }): { state: string };
          requestSync?(d: { name: "run"; command: string }): { state: string };
        };
      };
    }
  ).Deno;
  const query = deno?.permissions?.querySync;
  if (!query) return;
  const descriptor = { name: "run" as const, command: process.execPath };
  let state: string | undefined;
  try {
    state = query.call(deno?.permissions, descriptor).state;
    // Not granted yet: under --no-prompt asking answers denied at once, and otherwise the spawn would prompt for the same
    // permission, so the prompt comes here, once.
    if (state === "prompt") state = deno?.permissions?.requestSync?.(descriptor).state;
  } catch {
    return; // an engine that cannot answer is left to the spawn
  }
  if (state !== undefined && state !== "granted")
    throw new Error(
      `createPool starts one child process per slot on Deno and needs --allow-run=${process.execPath}`,
    );
}

export function createPool(opts: PoolOptions = {}): Pool {
  // Read once: a getter must not change between the check and the use.
  const maxTicks = opts.maxTicks;
  const wasm = opts.wasm;
  checkMaxTicks(maxTicks);
  const onEvent = opts.onEvent;
  if (onEvent !== undefined && typeof onEvent !== "function")
    throw new TypeError("onEvent must be a function");
  const memoryCeiling = checkMemoryOption(opts.wasmMaxMemoryBytes) ?? MAX_MEMORY;
  // The seam makes Node start child-process slots too, so the driver is tested where the Deno and Bun one runs.
  const children =
    usesChildProcesses() || (opts as { __childSlots?: unknown }).__childSlots === true;
  if (children) {
    // A child awaits each host import over the bridge, so without JSPI none of its slots would start. Refused here, before
    // checkDenoRun can prompt for a permission that would not be used.
    if (!jspiAvailable())
      throw new Error(
        "createPool child slots need JSPI (WebAssembly.Suspending and WebAssembly.promising) and this engine lacks it",
      );
    checkChildSupport();
    checkDenoRun();
  } else checkPackageFiles({ worker: true, wasm: wasm === undefined }); // the thread path reads the worker entry, and the default wasm unless one is supplied
  const size = Math.max(1, opts.size ?? 2);
  // Depth 8 + 1, so one deepest composition tree fits, on a thread or a process alike. A tree deeper than maxWorkers - 1
  // is refused at once: its frames hold every executor and the next one is queued behind them.
  const maxWorkers = Math.max(opts.maxWorkers ?? 9, size, 1);
  const maxQueue = Math.max(0, opts.maxQueue ?? 64);
  const maxQueuedBytes = checkMaxQueuedBytes(opts.maxQueuedBytes);
  const maxRunningPerKey = opts.maxRunningPerKey; // read once
  if (maxRunningPerKey !== undefined && typeof maxRunningPerKey !== "number")
    throw new TypeError("maxRunningPerKey must be a number");
  if (
    maxRunningPerKey !== undefined &&
    (!Number.isInteger(maxRunningPerKey) || maxRunningPerKey < 1 || maxRunningPerKey > size)
  )
    throw new RangeError("maxRunningPerKey must be an integer from 1 to size");
  const inflight = new Set<Promise<unknown>>();
  let closed = false;
  let modulesReady: Record<string, WebAssembly.Module> | undefined;
  let closing: Promise<void> | undefined;
  let modules: Promise<Record<string, WebAssembly.Module>> | undefined;
  // Internal test seams, deliberately not in PoolOptions or the docs: the first worker exits on its first call; the first
  // bridge reply reaches its worker late (the worker also reaches its wait late); the first reply is delivered twice; the
  // first worker exits with its first import outstanding; the pool's second job ends its worker when it takes the job;
  // the first worker sends a message the protocol forbids; the next __failStarts starts fail; an asked end is observed
  // __lateEnd ms late. Each can only make the pool fail.
  // Own properties only, so a polluted Object.prototype cannot switch one on.
  const seam = (name: string): unknown =>
    Object.hasOwn(opts, name) ? (opts as Record<string, unknown>)[name] : undefined;
  const seamCount = (v: unknown, max: number) =>
    typeof v === "number" && Number.isInteger(v) && v > 0 ? Math.min(v, max) : 0;
  const seams = {
    exitInImportNext: seam("__exitInImport") === true,
    breachNext: seam("__breach") === true,
    crashSecondJob: seam("__crashSecondJob") === true,
    jobsSent: 0,
    failStarts: seamCount(seam("__failStarts"), 100),
    lateEndMs: seamCount(seam("__lateEnd"), 60_000),
    crashNext: seam("__crashFirstWorker") === true,
    lateNext: seam("__lateNotify") === true,
    extraNext: seam("__extraReply") === true,
  };

  // Internal test seam, like the ones above: a short compile limit.
  const validateMs = seam("__validateMs");
  const compileMs = typeof validateMs === "number" ? validateMs : VALIDATE_MS;
  const wasmSource = wasm ?? nodeSource;
  const compiler = lazyModules(wasmSource, wasmCompiler);
  const runtime = lazyModules(wasmSource, wasmRunner);

  // A call refused for capacity still starts the loads, so a pool that refuses everything while cold warms. Marking
  // the modules ready here, not in the calls, means the next call finds them loaded even if this one was refused.
  const builtReady = new WeakSet<object>();
  const load = () => {
    if (modules) return modules;
    const m = compileModules(wasmSource);
    modules = m;
    m.then(
      (mods) => {
        modulesReady = mods;
      },
      () => {
        if (modules === m) modules = undefined; // a failed load is retried, not cached
      },
    );
    return m;
  };
  const startLoads = (build: ReturnType<typeof lazyModules> | undefined) => {
    load().catch(() => {});
    build?.get().then(
      () => builtReady.add(build),
      () => {},
    );
  };

  const sched = createScheduler({
    factory: children
      ? createChildFactory({ memoryCeiling, maxTicks })
      : createThreadFactory({
          modules: () => {
            if (!modulesReady) throw new Error("the runner is not loaded");
            return modulesReady;
          },
          memoryCeiling,
          maxTicks,
          seams,
        }),
    size,
    maxWorkers,
    maxQueue,
    maxQueuedBytes,
    maxRunningPerKey,
    onEvent,
    onLog: opts.onLog,
  });

  const submit = <T = Uint8Array>(
    kind: "run" | "validate",
    source: string,
    input: Uint8Array | undefined,
    imports: PoolImports | undefined,
    ms: number,
    // The optional tail is named, so a branch that adds a field does not shift the others.
    {
      onLog,
      http,
      heapBytes,
      wasm,
      signal,
      correlationId,
      tree,
    }: {
      onLog?: (e: LogEntry) => void;
      http?: boolean;
      heapBytes?: number;
      // `bytes` is the caller's view of the component or artifact: it is copied after the reservation.
      wasm?: {
        job: Omit<WasmJob, "mods" | "bytes">;
        bytes: Uint8Array;
        build: ReturnType<typeof lazyModules>;
      };
      signal?: AbortSignal;
      correlationId?: string;
      tree?: Tree; // already parsed
    } = {},
  ): Promise<Outcome<T>> => {
    if (closed) return Promise.resolve(unavailable("the pool is closed", "closed"));
    // #240: an aborted request never takes a queue slot or a worker.
    if (isAborted(signal)) return Promise.resolve(aborted());
    // Over the caps before any load, queue or spawn; a UTF-16 unit is at least one UTF-8 byte, and at most three.
    const n = input?.byteLength; // read once
    if (n !== undefined && n > MAX_INPUT_BYTES)
      return Promise.resolve(failed("payload-too-large", "input exceeds the input cap"));
    if (
      typeof source === "string" &&
      (source.length > MAX_SOURCE_BYTES ||
        (source.length * 3 > MAX_SOURCE_BYTES && utf8.encode(source).length > MAX_SOURCE_BYTES))
    )
      return Promise.resolve(failed("payload-too-large", "script exceeds the source cap"));
    // After the size caps, so the order matches the in-process runner; the worker re-frames the checked value.
    try {
      heapBytes = heapCapToSend(heapBytes);
    } catch (e) {
      return Promise.resolve(frameFailure(e));
    }
    // Reserved before any copy, so a call over a ceiling copies nothing. A call that will wait (on a cold load, or in
    // the queue because no executor is free) also takes a place in maxQueue; the scheduler re-checks once it is
    // queued, for a call that raced this one.
    const waits =
      modulesReady === undefined ||
      (wasm !== undefined && !builtReady.has(wasm.build)) ||
      sched.wouldWait(tree);
    const wasmBytes = wasm?.bytes.byteLength ?? 0; // read once
    const reservation = sched.reserve(
      (n ?? 0) + wasmBytes + (typeof source === "string" ? 2 * source.length : 0),
      waits,
      tree,
    );
    if (!reservation) {
      startLoads(wasm?.build);
      return Promise.resolve(unavailable("the pool is at capacity", "queue-full"));
    }
    // The only references to the copies are in `held`, which the hand-over empties. The closures below use `wasmJob`,
    // not `wasm`, so they do not keep the caller's view of the component alive.
    const wasmJob = wasm && { job: wasm.job, build: wasm.build };
    const held: { input?: Uint8Array; bytes?: Uint8Array } = {};
    try {
      // A copy of the view's own bytes (Buffer.slice() would share the parent buffer). A detached view throws into
      // the caller's try and resolves host-error.
      held.input = input === undefined ? undefined : new Uint8Array(input);
      held.bytes = wasm && new Uint8Array(wasm.bytes);
    } catch (e) {
      reservation.release();
      throw e;
    }
    const deadlineAt = performance.now() + ms;
    // The cold load runs under the call's own timer and abort, so a slow source cannot outlast the deadline; the
    // scheduler takes over with the time that is left.
    const loaded = new Promise<{ early: Outcome<never> } | { early?: undefined; wasmMods?: Mods }>(
      (resolve) => {
        const end = (v: { early: Outcome<never> } | { wasmMods?: Mods }) => {
          clearTimeout(timer);
          unlisten();
          resolve(v);
        };
        const unlisten = listenAbort(signal, () => end({ early: aborted() }));
        const timer = setTimeout(
          () => end({ early: failed("timeout", "deadline exceeded") }),
          Math.min(ms, MAX_TIMER_MS),
        );
        Promise.all([load(), wasmJob?.build.get()]).then(
          ([mods, wasmMods]) => {
            modulesReady = mods;
            if (wasmJob) builtReady.add(wasmJob.build);
            end({ wasmMods });
          },
          (e) => {
            const f = loadFailure(e);
            end({ early: failed(f.code, f.message) });
          },
        );
      },
    );
    const p = loaded.then((l): Promise<Outcome<T>> | Outcome<T> => {
      if (l.early) {
        reservation.release();
        held.input = held.bytes = undefined;
        return l.early as Outcome<T>;
      }
      const { input: copy, bytes: wasmCopy } = held;
      held.input = held.bytes = undefined;
      return sched.submit({
        kind,
        source,
        input: copy,
        reservation,
        imports,
        correlationId,
        tree,
        deadlineMs: Math.max(0, deadlineAt - performance.now()),
        signal,
        onLog,
        http,
        heapBytes,
        wasm:
          wasmJob && wasmCopy && l.wasmMods
            ? { ...wasmJob.job, bytes: wasmCopy, mods: l.wasmMods }
            : undefined,
      }) as Promise<Outcome<T>>;
    });
    // Only the load is awaited: once it hands over, the scheduler's close() covers the job, and a held nested outcome
    // must not keep close() waiting on the core's import.
    inflight.add(loaded);
    void loaded.finally(() => inflight.delete(loaded)).catch(() => {});
    return p;
  };

  const gone = () => unavailable("the pool is closed", "closed");
  const wasmVerbs: PoolWasmVerbs = {
    pin,
    maxComponentBytes: 2 * MiB, // ruling D: a verb's ceiling; the pinned compiler's own is MAX_COMPONENT_BYTES
    maxMemoryBytes: memoryCeiling,
    async compile(component, o) {
      // Never rejects (ADR 0023 section 1): undefined options and a detached component are host-error.
      try {
        if (closed) return gone();
        if (typeof o !== "object" || o === null)
          return failed("host-error", "compile needs an options object");
        const signal = o.signal; // read once
        const correlationId = o.correlationId;
        const recompile = o.recompile;
        if (notSignal(signal)) return failed("host-error", "signal must be an AbortSignal");
        const bad = badCorrelation(correlationId);
        if (bad) return bad;
        const tree = parseTree(o.tree);
        if (tree === null) return badTree();
        if (isAborted(signal)) return aborted(); // before any work, as in process (#240)
        // The cap comes first: nothing over it is fetched or compiled (H12).
        try {
          checkValidate(component, wasmVerbs.maxComponentBytes);
        } catch (e) {
          return frameFailure(e);
        }
        if (!compiler.present()) return failed("unavailable", "this host has no wasm compiler");
        // A VALIDATE is a job with its own limit: terminate() ends it, so a runaway compile cannot hold a worker.
        const pending = submit<Envelope>("validate", "", undefined, undefined, compileMs, {
          http: false,
          wasm: {
            build: compiler,
            job: { op: "compile", cap: wasmVerbs.maxComponentBytes, recompile },
            bytes: component,
          },
          signal,
          correlationId,
          tree,
        });
        // submit has copied the bytes: this frame must not keep the caller's view alive until the call ends.
        component = undefined as unknown as Uint8Array;
        return await pending;
      } catch {
        return failed("host-error", "the host failed during the call");
      }
    },
    async invoke(artifact, input, o) {
      try {
        if (closed) return gone();
        // Options are read once: a getter must not change between the check and the use.
        const {
          deadlineMs: ms,
          onLog,
          imports,
          expectedSha256,
          fuel,
          memoryBytes,
          http,
          signal,
          correlationId,
        } = o;
        const tree = parseTree(o.tree);
        const badCall = checkCallOptions(input, ms, onLog, signal);
        if (badCall) return badCall;
        const bad = badCorrelation(correlationId);
        if (bad) return bad;
        if (tree === null) return badTree();
        if (isAborted(signal)) return aborted(); // before any work, as in process (#240)
        if (!isU8(artifact)) return failed("host-error", "the artifact must be a Uint8Array");
        // The header is checked before anything loads: a refused one fetches no module (H11).
        try {
          checkRun({ hash: expectedSha256, fuel, memory: memoryBytes });
        } catch (e) {
          return frameFailure(e);
        }
        if (!runtime.present()) return failed("unavailable", "this host has no wasm runner");
        const pending = submit("run", "", input, imports, ms, {
          onLog,
          http: http === true,
          wasm: {
            build: runtime,
            job: {
              op: "run",
              cap: wasmVerbs.maxComponentBytes,
              call: { expectedSha256, fuel, memoryBytes },
            },
            bytes: artifact,
          },
          signal,
          correlationId,
          tree,
        });
        // Copied by submit; see compile.
        artifact = input = undefined as unknown as Uint8Array;
        return await pending;
      } catch {
        return failed("host-error", "the host failed during the call");
      }
    },
  };

  return {
    wasmVerbs,
    httpFrames: true,
    heapCap: true,
    asyncImports: true,
    preempts: true,
    composes: true,
    get executors() {
      return sched.executors;
    },
    validate: async (source, o) => {
      const signal = o?.signal; // read once
      const correlationId = o?.correlationId;
      const tree = parseTree(o?.tree);
      if (notSignal(signal)) return failed("host-error", "signal must be an AbortSignal");
      const bad = badCorrelation(correlationId);
      if (bad) return bad;
      if (tree === null) return badTree();
      try {
        const r = await submit("validate", source, undefined, undefined, VALIDATE_MS, {
          signal,
          correlationId,
          tree,
        });
        return r.ok ? { ok: true, value: undefined } : r;
      } catch {
        return failed("host-error", "the host failed during the call");
      }
    },
    invoke: async (source, input, o) => {
      try {
        const ms = o?.deadlineMs; // read once
        const imports = o?.imports;
        const onLog = o?.onLog;
        const http = o?.http === true;
        const signal = o?.signal;
        const correlationId = o?.correlationId;
        const tree = parseTree(o?.tree);
        const badCall = checkCallOptions(input, ms, onLog, signal);
        if (badCall) return badCall;
        const bad = badCorrelation(correlationId);
        if (bad) return bad;
        if (tree === null) return badTree();
        const heapBytes = o?.heapBytes; // read once; checked in submit, after the size caps, as in process
        const pending = submit("run", source, input as Uint8Array, imports, ms, {
          onLog,
          http,
          heapBytes,
          signal,
          correlationId,
          tree,
        });
        // Copied by submit; the caller's reference ends with the hand-over, not with the call.
        input = undefined as unknown as typeof input;
        return await pending;
      } catch {
        return failed("host-error", "the host failed during the call");
      }
    },
    close: () =>
      (closing ??= (async () => {
        closed = true;
        await sched.close(); // queued calls end unavailable, calls in flight end at their own deadline
        await Promise.allSettled([...inflight]);
      })()),
  };
}

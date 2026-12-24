// The worker pool (ADR 0003, ADR 0023 section 7): modules compiled once on the main thread, one in-process driver per
// slot, imports run on the main thread through a blocking bridge, and the deadline enforced by ending the slot (terminate()
// on a Node thread, SIGKILL on a Deno or Bun child process). The queue, the slots, the backoff and the events are the
// scheduler's; this file keeps the options and the four calls.
import { pin, wasmCompiler, wasmRunner } from "../../gen/integrity.js";
import type { ExecutorCounts, ExecutorEvent } from "../events.ts";
import { compileModules, loadFailure, type RunnerSource } from "../load.ts";
import {
  checkCaps,
  checkCompileCall,
  checkInvokeCall,
  checkValidateCall,
  checkWasmInvokeCall,
  MAX_TIMER_MS,
  VALIDATE_CEILING_MS,
  VALIDATE_MS,
} from "../poolCalls.ts";
import { aborted, checkMaxTicks, failed, type Outcome, type Runner } from "../runner.ts";
import {
  checkMaxQueuedBytes,
  createScheduler,
  type SchedulerImports,
  type WasmJob as SchedulerWasmJob,
  unavailable,
} from "../scheduler.ts";
import { isAborted, onAbort as listenAbort } from "../signal.ts";
import type { LogEntry } from "../stubs.ts";
import { jspiAvailable } from "../suspend.ts";
import { readOptions, type Tree } from "../tree.ts";
import { type Envelope, lazyModules, type WasmCall, type WasmVerbs } from "../wasm.ts";
import { checkMemoryOption, MAX_MEMORY } from "../wasmFrame.ts";
import { checkChildSupport, createChildFactory } from "./childproc.ts";
import { checkPackageFiles } from "./located.ts";
import { nodeSource } from "./source.ts";
import { createThreadFactory } from "./thread.ts";
import { turnWasmCodeGcOff } from "./wasmCodeGc.ts";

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
  // On Node with V8 13.6, createPool turns wasm code GC off for the whole process (see the README). true leaves V8's
  // flags alone, for a host that manages them itself.
  keepV8Flags?: boolean;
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
const MiB = 1024 * 1024;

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
  const read = readOptions(
    opts,
    "maxTicks",
    "wasm",
    "onEvent",
    "wasmMaxMemoryBytes",
    "size",
    "maxWorkers",
    "maxQueue",
    "maxQueuedBytes",
    "maxRunningPerKey",
    "onLog",
    "keepV8Flags",
  );
  const { maxTicks, wasm, onEvent, maxRunningPerKey, keepV8Flags } = read;
  checkMaxTicks(maxTicks);
  if (onEvent !== undefined && typeof onEvent !== "function")
    throw new TypeError("onEvent must be a function");
  if (keepV8Flags !== undefined && typeof keepV8Flags !== "boolean")
    throw new TypeError("keepV8Flags must be a boolean");
  const memoryCeiling = checkMemoryOption(read.wasmMaxMemoryBytes) ?? MAX_MEMORY;
  // Internal test seams, deliberately not in PoolOptions or the docs: __childSlots starts child-process slots on Node;
  // the first worker exits on its first call; the first bridge reply reaches its worker late (the worker also reaches
  // its wait late); the first reply is delivered twice; the first worker exits with its first import outstanding; the
  // pool's second job ends its worker when it takes the job; the first worker sends a message the protocol forbids; the
  // next __failStarts starts fail; an asked end is observed __lateEnd ms late; __validateMs shortens the compile limit
  // and never lengthens it past VALIDATE_MS. None loosens a check or a limit.
  // Own properties only, so a polluted Object.prototype cannot switch one on.
  const seam = (name: string): unknown =>
    Object.hasOwn(opts, name) ? (opts as Record<string, unknown>)[name] : undefined;
  // The seam makes Node start child-process slots too, so the driver is tested where the Deno and Bun one runs.
  const children = usesChildProcesses() || seam("__childSlots") === true;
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
  const size = Math.max(1, read.size ?? 2);
  // Depth 8 + 1, so one deepest composition tree fits, on a thread or a process alike. A tree deeper than maxWorkers - 1
  // is refused at once: its frames hold every executor and the next one is queued behind them.
  const maxWorkers = Math.max(read.maxWorkers ?? 9, size, 1);
  const maxQueue = Math.max(0, read.maxQueue ?? 64);
  const maxQueuedBytes = checkMaxQueuedBytes(read.maxQueuedBytes);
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

  const validateMs = seam("__validateMs");
  const compileMs =
    typeof validateMs === "number" && Number.isFinite(validateMs) && validateMs > 0
      ? Math.min(validateMs, VALIDATE_MS)
      : VALIDATE_MS;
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
    onLog: read.onLog,
  });
  // After the scheduler's own checks, so a refused createPool changes nothing; it starts no worker before a call.
  if (!children && keepV8Flags !== true) turnWasmCodeGcOff();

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
      runMs,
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
      runMs?: number; // the job's own limit, see SchedulerJob
    } = {},
  ): Promise<Outcome<T>> => {
    if (closed) return Promise.resolve(unavailable("the pool is closed", "closed"));
    // #240: an aborted request never takes a queue slot or a worker.
    if (isAborted(signal)) return Promise.resolve(aborted());
    // Over the caps before any load, queue or spawn; a UTF-16 unit is at least one UTF-8 byte, and at most three.
    const n = input?.byteLength; // read once
    // The heap cap comes after the size caps, so the order matches the in-process runner; the worker re-frames the checked value.
    const caps = checkCaps(n, source, heapBytes);
    if (caps.fail) return Promise.resolve(caps.fail as Outcome<T>);
    heapBytes = caps.v.heapBytes;
    // Reserved before any copy, so a call over a ceiling copies nothing. A call that will wait (on a cold load, or in
    // the queue because no executor is free) also takes a place in maxQueue; the scheduler re-checks once it is
    // queued, for a call that raced this one.
    const waits =
      modulesReady === undefined ||
      (wasm !== undefined && !builtReady.has(wasm.build)) ||
      sched.wouldWait(tree);
    // Asked before the reservation, which counts this call as in transit.
    const refusal = waits ? undefined : sched.backoffRefusal(tree);
    const wasmBytes = wasm?.bytes.byteLength ?? 0; // read once
    const reservation = sched.reserve(
      (n ?? 0) + wasmBytes + (typeof source === "string" ? 2 * source.length : 0),
      waits,
      tree,
    );
    if (!reservation) {
      startLoads(wasm?.build);
      return Promise.resolve(sched.reserveRefusal());
    }
    // After the ceilings, so a call over one still answers for capacity.
    if (refusal) {
      reservation.release();
      return Promise.resolve(refusal);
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
        runMs,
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
        const checked = checkCompileCall(component, o, wasmVerbs.maxComponentBytes);
        if (checked.fail) return checked.fail;
        const { signal, correlationId, recompile, tree } = checked.v;
        if (!compiler.present()) return failed("unavailable", "this host has no wasm compiler");
        // A VALIDATE is a job with its own limit: terminate() ends it, so a runaway compile cannot hold a worker.
        const pending = submit<Envelope>(
          "validate",
          "",
          undefined,
          undefined,
          VALIDATE_CEILING_MS,
          {
            runMs: compileMs,
            http: false,
            wasm: {
              build: compiler,
              job: { op: "compile", cap: wasmVerbs.maxComponentBytes, recompile },
              bytes: component,
            },
            signal,
            correlationId,
            tree,
          },
        );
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
        const checked = checkWasmInvokeCall(artifact, input, o);
        if (checked.fail) return checked.fail;
        const {
          ms,
          onLog,
          imports,
          expectedSha256,
          fuel,
          memoryBytes,
          http,
          signal,
          correlationId,
          tree,
        } = checked.v;
        if (!runtime.present()) return failed("unavailable", "this host has no wasm runner");
        const pending = submit("run", "", input, imports, ms, {
          onLog,
          http,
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
      const checked = checkValidateCall(o);
      if (checked.fail) return checked.fail;
      const { signal, correlationId, tree } = checked.v;
      try {
        const r = await submit("validate", source, undefined, undefined, VALIDATE_CEILING_MS, {
          runMs: VALIDATE_MS,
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
        const checked = checkInvokeCall(input, o);
        if (checked.fail) return checked.fail;
        // heapBytes is checked in submit, after the size caps, as in process.
        const { ms, imports, onLog, http, signal, correlationId, tree, heapBytes } = checked.v;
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

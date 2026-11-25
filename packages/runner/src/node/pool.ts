// The Node worker pool (ADR 0003): modules compiled once on the main thread, one in-process driver per worker
// thread, imports run on the main thread through a blocking bridge, and the deadline enforced by terminate().
import { MessageChannel, type MessagePort as NodePort, Worker } from "node:worker_threads";
import { pin, wasmCompiler, wasmRunner } from "../../gen/integrity.js";
import { heapCapToSend, MAX_INPUT_BYTES, MAX_SOURCE_BYTES } from "../frame.ts";
import { compileModules, loadFailure, pluginFunctions, type RunnerSource } from "../load.ts";
import {
  aborted,
  checkCallOptions,
  checkMaxTicks,
  failed,
  frameFailure,
  type Imports,
  isRefusal,
  isU8,
  type Outcome,
  type Runner,
} from "../runner.ts";
import { isAborted, onAbort as listenAbort, notSignal } from "../signal.ts";
import type { LogEntry } from "../stubs.ts";
import { type Envelope, lazyModules, type WasmCall, type WasmVerbs } from "../wasm.ts";
import { checkMemoryOption, checkRun, checkValidate, MAX_MEMORY } from "../wasmFrame.ts";
import { nodeSource } from "./source.ts";

export type PoolOptions = {
  size?: number;
  maxWorkers?: number;
  maxQueue?: number;
  onLog?: (e: LogEntry) => void;
  wasm?: RunnerSource;
  // Lowers the runner's per-call tick cap in every worker (see RunnerOptions).
  maxTicks?: number;
  // The ceiling a wasm verb's memory clamps to, 65,536 to 536,870,912; default 512 MiB.
  wasmMaxMemoryBytes?: number;
};
// Imports may be async here: they run on the main thread.
export type PoolImports = {
  [K in keyof Imports]?: Record<string, unknown>;
};
export type Pool = {
  validate: Runner["validate"];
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
    },
  ): Promise<Outcome<Uint8Array>>;
  readonly httpFrames: true; // the runner accepts frame mode 0x03
  readonly heapCap: true; // the pool honours heapBytes
  readonly asyncImports: true; // imports may return promises: they run on the main thread
  readonly preempts: true; // terminate() ends a running invocation at its deadline
  readonly wasmVerbs: PoolWasmVerbs;
  close(): Promise<void>;
};

// A wasm job rides a validate or run job: the build's compiled modules (posted to the worker, which cannot fetch
// them itself), and the call's bytes.
export type WasmJob = {
  op: "compile" | "run";
  mods: Record<string, WebAssembly.Module>;
  cap: number; // the component cap the worker's verbs apply
  bytes: Uint8Array; // the component, or the artifact
  recompile?: boolean;
  call?: { expectedSha256: string; fuel: number; memoryBytes: number };
};
// Imports here run on the main thread, so they may return promises.
export type PoolWasmVerbs = Omit<WasmVerbs, "invoke"> & {
  invoke(
    artifact: Uint8Array,
    input: Uint8Array,
    opts: Omit<WasmCall, "imports"> & { imports?: PoolImports },
  ): Promise<Outcome<Uint8Array>>;
};
type Job = {
  wasm?: WasmJob;
  kind: "run" | "validate";
  source: string;
  input?: Uint8Array;
  imports?: PoolImports;
  onLog?: (e: LogEntry) => void; // replaces the pool-level sink for this job
  http?: boolean;
  heapBytes?: number; // already checked: undefined or a cap that lowers the heap
  deadlineAt: number;
  settle(o: Outcome<Uint8Array>): void;
  done: boolean;
  logFailed: boolean; // onLog threw: nothing more reaches the embedder, the call ends host-error
  rec?: Rec;
};
// seen: the last bridge request id taken from this worker; ids count up for the worker's life, across jobs.
type Rec = {
  w: Worker;
  port: NodePort;
  flag: Int32Array;
  blocked: boolean;
  seen: number;
  late?: boolean;
  job?: Job;
};
type WorkerMsg =
  | { t: "bridge"; id: unknown; iface: string; fn: string; args: unknown[] }
  | { t: "done"; outcome: Outcome<Uint8Array>; stray: boolean }
  | { t: "log"; e: LogEntry };

const VALIDATE_MS = 10_000;
const MiB = 1024 * 1024;
const MAX_TIMER_MS = 2_147_483_647; // setTimeout treats a longer delay as 1 ms; a longer deadline ends here
const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js"; // src/ under type stripping, dist/ when built
const utf8 = new TextEncoder();
const workerUrl = new URL(`./worker${ext}`, import.meta.url);

export function createPool(opts: PoolOptions = {}): Pool {
  // Read once: a getter must not change between the check and the use.
  const maxTicks = opts.maxTicks;
  checkMaxTicks(maxTicks);
  const memoryCeiling = checkMemoryOption(opts.wasmMaxMemoryBytes) ?? MAX_MEMORY;
  const size = Math.max(1, opts.size ?? 2);
  const maxWorkers = Math.max(opts.maxWorkers ?? 9, size, 1); // depth 8 + 1: one deepest tree fits
  const maxQueue = Math.max(0, opts.maxQueue ?? 64);
  const recs = new Set<Rec>();
  const queue: Job[] = [];
  const inflight = new Set<Promise<unknown>>();
  let closed = false;
  let modulesReady: Record<string, WebAssembly.Module> | undefined;
  let closing: Promise<void> | undefined;
  let modules: Promise<Record<string, WebAssembly.Module>> | undefined;
  // Internal test seam, deliberately not in PoolOptions: the first worker exits on its first call.
  let crashNext = (opts as { __crashFirstWorker?: unknown }).__crashFirstWorker === true;

  // Internal test seams, like the one above: the first bridge reply reaches its worker late (the worker also reaches
  // its wait late), and the first reply is delivered twice.
  let lateNext = (opts as { __lateNotify?: unknown }).__lateNotify === true;
  let extraNext = (opts as { __extraReply?: unknown }).__extraReply === true;

  // Internal test seam, like the one above: a short compile limit.
  const validateMs = (opts as { __validateMs?: unknown }).__validateMs;
  const compileMs = typeof validateMs === "number" ? validateMs : VALIDATE_MS;
  const wasmSource = opts.wasm ?? nodeSource;
  const compiler = lazyModules(wasmSource, wasmCompiler);
  const runtime = lazyModules(wasmSource, wasmRunner);

  const load = () => {
    const m = modules ?? compileModules(opts.wasm ?? nodeSource);
    modules = m;
    m.catch(() => {
      if (modules === m) modules = undefined; // a failed load is retried, not cached
    });
    return m;
  };

  const kill = (rec: Rec): Promise<number> => {
    recs.delete(rec); // first, so the exit event our own terminate() causes is ignored
    rec.port.close();
    return rec.w.terminate();
  };

  const spawn = (mods: Record<string, WebAssembly.Module>): Rec => {
    const ch = new MessageChannel();
    const sab = new SharedArrayBuffer(4);
    const w = new Worker(workerUrl, {
      workerData: {
        modules: mods,
        memoryCeiling,
        sab,
        port: ch.port2,
        crash: crashNext,
        late: lateNext,
        maxTicks,
      },
      transferList: [ch.port2],
    });
    crashNext = false;
    const rec: Rec = {
      w,
      port: ch.port1,
      flag: new Int32Array(sab),
      blocked: false,
      seen: 0,
      late: lateNext,
    };
    lateNext = false;
    recs.add(rec);
    w.on("message", (m: WorkerMsg) => onMessage(rec, m));
    const lost = () => {
      if (!recs.has(rec)) return;
      kill(rec);
      // A crash this package did not cause: host-error, never retried (an action may have written already).
      rec.job?.settle(failed("host-error", "the worker failed during the call"));
      pump(); // spawns on demand, so a worker that cannot start does not respawn in a loop
    };
    w.on("error", lost);
    w.on("exit", lost);
    w.on("messageerror", lost); // an unreadable message: the call cannot finish, so replace the worker
    return rec;
  };

  // Replacements for killed workers keep `size` warm.
  const warm = () => {
    if (closed || recs.size >= size) return;
    void load().then(
      (m) => {
        try {
          while (!closed && recs.size < size) spawn(m);
        } catch {
          // the next call reports a worker that cannot start
        }
      },
      () => {},
    );
  };

  const pump = () => {
    // Workers blocked in the bridge do not count: their child needs a worker to finish.
    let active = [...recs].filter((r) => r.job && !r.blocked).length;
    while (queue.length > 0 && active < size) {
      let rec = [...recs].find((r) => !r.job);
      if (!rec) {
        if (recs.size >= maxWorkers || !modulesReady) break;
        try {
          rec = spawn(modulesReady);
        } catch {
          // new Worker threw (resource limits): settle this job, never crash the process
          (queue.shift() as Job).settle(failed("host-error", "the pool could not start a worker"));
          continue;
        }
      }
      const job = queue.shift() as Job;
      rec.job = job;
      job.rec = rec;
      active++;
      try {
        rec.w.postMessage({
          kind: job.kind,
          source: job.source,
          input: job.input,
          wasm: job.wasm,
          http: job.http,
          heapBytes: job.heapBytes,
          log: (job.onLog ?? opts.onLog) !== undefined,
          ms: Math.max(0, job.deadlineAt - performance.now()),
        });
      } catch {
        // not cloneable: the caller's input was not data
        rec.job = undefined;
        active--;
        job.settle(failed("host-error", "the request could not be sent to a worker"));
      }
    }
  };

  // The worker matches a reply to its request by id and re-checks the flag after every wake, so a notify that
  // arrives late or twice cannot hand it another request's reply (ADR 0003).
  const reply = (rec: Rec, id: number, r: unknown) => {
    let msg: object;
    try {
      msg = { ...(r as object), id };
      rec.port.postMessage(msg);
    } catch {
      msg = { k: "host", id }; // not cloneable
      rec.port.postMessage(msg);
    }
    if (extraNext) {
      extraNext = false;
      rec.port.postMessage(msg);
    }
    Atomics.store(rec.flag, 0, 1);
    if (rec.late) {
      rec.late = false;
      for (const until = performance.now() + 500; performance.now() < until; ) {}
    }
    Atomics.notify(rec.flag, 0);
  };

  const current = (rec: Rec, job: Job) => recs.has(rec) && rec.job === job && !job.done;

  const onMessage = (rec: Rec, m: WorkerMsg) => {
    // A worker we killed (deadline) may still have messages queued; nothing it says reaches the embedder.
    if (!recs.has(rec)) return;
    if (m.t === "log") {
      if (rec.job?.logFailed) return; // the call has failed; the worker records any other failure itself
      try {
        // Routed by the worker's current job, never by arrival order across workers.
        const r: unknown = (rec.job?.onLog ?? opts.onLog)?.(m.e);
        if (r && typeof (r as PromiseLike<unknown>).then === "function")
          (r as PromiseLike<unknown>).then(undefined, () => {}); // an async sink's rejection must not crash Node
      } catch {
        if (rec.job) rec.job.logFailed = true; // fail closed, as createRunner does
      }
    } else if (m.t === "done") {
      const job = rec.job;
      rec.job = undefined;
      rec.blocked = false;
      job?.settle(job.logFailed ? failed("host-error", "onLog failed in the host") : m.outcome);
      // A reply nobody read (flag still set, or a message left on the port) means the worker's bridge is out of
      // step with ours; the next job would read it as its own. The worker is replaced, never reused.
      if (m.stray !== false || Atomics.load(rec.flag, 0) !== 0) {
        void kill(rec);
        warm();
      } else if (recs.size > size && queue.length === 0) void kill(rec); // surplus from a deep tree
      pump();
    } else if (rec.job) {
      const job = rec.job;
      // Ids are consecutive per worker; anything else means a request was lost or repeated.
      if (m.id !== rec.seen + 1) {
        void kill(rec);
        job.settle(failed("host-error", "the worker failed during the call"));
        warm();
        pump();
        return;
      }
      const id = m.id as number;
      rec.seen = id;
      rec.blocked = true;
      pump(); // the child this import starts may need a worker
      bridge(rec, job, id, m).catch(() => {
        if (!current(rec, job)) return;
        rec.blocked = false;
        reply(rec, id, { k: "host" });
      });
    }
  };

  const bridge = async (
    rec: Rec,
    job: Job,
    id: number,
    m: { iface: string; fn: string; args: unknown[] },
  ) => {
    let r: unknown = { k: "host" };
    const left = job.deadlineAt - performance.now();
    // Past the deadline or after a log failure nothing may reach the embedder; the worker records the host failure.
    if (!job.done && !job.logFailed && left > 0) {
      try {
        // Allowlist: only WIT names are ever looked up on the embedder's object, and only when the guest calls them.
        const names: readonly string[] | undefined = Object.hasOwn(pluginFunctions, m.iface)
          ? (pluginFunctions as Record<string, readonly string[]>)[m.iface]
          : undefined;
        const target = names?.includes(m.fn)
          ? job.imports?.[m.iface as keyof PoolImports]
          : undefined;
        const f = target?.[m.fn];
        if (typeof f !== "function") {
          r = { k: "unsupported" };
        } else {
          // compose gets the tree's time left, as in process; the guest's own extra arguments are not passed on.
          const args =
            m.iface === "compose" ? [...m.args.slice(0, 2), { remainingMs: left }] : m.args;
          const v: unknown = await f.apply(target, args);
          // Only the view's own bytes cross, never its parent buffer.
          r = { k: "ok", v: isU8(v) ? new Uint8Array(v) : v }; // a copy: Buffer.slice() is a view
        }
      } catch (e) {
        try {
          r = isRefusal(e) ? { k: "refuse", code: e.code, message: e.message } : { k: "host" }; // never the host's own text
        } catch {
          r = { k: "host" };
        }
      }
    }
    // The call ended (deadline) while the import ran: the worker is gone, there is no one to reply to.
    if (!current(rec, job)) return;
    rec.blocked = false;
    reply(rec, id, r);
  };

  const submit = <T = Uint8Array>(
    kind: Job["kind"],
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
    }: {
      onLog?: (e: LogEntry) => void;
      http?: boolean;
      heapBytes?: number;
      wasm?: { job: Omit<WasmJob, "mods">; build: ReturnType<typeof lazyModules> };
      signal?: AbortSignal;
    } = {},
  ): Promise<Outcome<T>> => {
    if (closed) return Promise.resolve(failed("unavailable", "the pool is closed"));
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
    // A copy of the view's own bytes (Buffer.slice() would share the parent buffer). Taken before the promise,
    // so a detached input throws into the caller's try and resolves host-error.
    const copy = input === undefined ? undefined : new Uint8Array(input);
    const p = new Promise<Outcome<T>>((resolve) => {
      const job: Job = {
        kind,
        source,
        input: copy,
        imports,
        onLog,
        http,
        heapBytes,
        deadlineAt: performance.now() + ms,
        done: false,
        logFailed: false,
        settle: (o) => {
          if (job.done) return;
          job.done = true;
          clearTimeout(timer);
          unlisten();
          // A result handled after the deadline is a timeout, not a late success.
          resolve(
            performance.now() > job.deadlineAt
              ? failed("timeout", "deadline exceeded")
              : (o as Outcome<T>),
          );
        },
      };
      // Wall-clock, on the main thread: preempts a loop and a hung import alike.
      // The job's own timer and the request's abort end it the same way.
      const expire = (outcome: Outcome<never> = failed("timeout", "deadline exceeded")) => {
        const i = queue.indexOf(job);
        if (i >= 0) queue.splice(i, 1);
        job.settle(outcome);
        if (job.rec && job.rec.job === job) {
          void kill(job.rec);
          warm();
          pump();
        }
      };
      // The listener goes first and cannot throw, so no timer is armed before a step that can still fail (#240).
      const unlisten = listenAbort(signal, () => expire(aborted()));
      const timer = setTimeout(() => expire(), Math.min(ms, MAX_TIMER_MS));
      // The wasm build loads under the same timer, so a slow source cannot outlast the deadline.
      Promise.all([load(), wasm?.build.get()]).then(
        ([mods, wasmMods]) => {
          modulesReady = mods;
          if (wasm && wasmMods) job.wasm = { ...wasm.job, mods: wasmMods };
          if (job.done) return;
          if (closed) return job.settle(failed("unavailable", "the pool is closed")); // closed during the cold load
          queue.push(job);
          pump();
          // Still waiting with the queue over its bound: refuse this one, whatever the worker count.
          const i = queue.indexOf(job);
          if (queue.length > maxQueue && i >= 0) {
            queue.splice(i, 1);
            job.settle(failed("unavailable", "the pool is at capacity"));
          }
        },
        (e) => {
          const f = loadFailure(e);
          job.settle(failed(f.code, f.message));
        },
      );
    });
    inflight.add(p);
    void p.finally(() => inflight.delete(p)).catch(() => {});
    return p;
  };

  const gone = () => failed("unavailable", "the pool is closed");
  const wasmVerbs: PoolWasmVerbs = {
    pin,
    maxComponentBytes: 2 * MiB, // ruling D: a verb's ceiling; the pinned compiler's own is MAX_COMPONENT_BYTES
    maxMemoryBytes: memoryCeiling,
    async compile(component, o) {
      if (closed) return gone();
      const signal = o.signal; // read once
      if (notSignal(signal)) return failed("host-error", "signal must be an AbortSignal");
      if (isAborted(signal)) return aborted(); // before any work, as in process (#240)
      // The cap comes first: nothing over it is fetched or compiled (H12).
      try {
        checkValidate(component, wasmVerbs.maxComponentBytes);
      } catch (e) {
        return frameFailure(e);
      }
      if (!compiler.present()) return failed("unavailable", "this host has no wasm compiler");
      // A VALIDATE is a job with its own limit: terminate() ends it, so a runaway compile cannot hold a worker.
      return submit<Envelope>("validate", "", undefined, undefined, compileMs, {
        http: false,
        wasm: {
          build: compiler,
          job: {
            op: "compile",
            cap: wasmVerbs.maxComponentBytes,
            bytes: new Uint8Array(component),
            recompile: o.recompile,
          },
        },
        signal,
      });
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
        } = o;
        const bad = checkCallOptions(input, ms, onLog, signal);
        if (bad) return bad;
        if (isAborted(signal)) return aborted(); // before any work, as in process (#240)
        if (!isU8(artifact)) return failed("host-error", "the artifact must be a Uint8Array");
        // The header is checked before anything loads: a refused one fetches no module (H11).
        try {
          checkRun({ hash: expectedSha256, fuel, memory: memoryBytes });
        } catch (e) {
          return frameFailure(e);
        }
        if (!runtime.present()) return failed("unavailable", "this host has no wasm runner");
        return await submit("run", "", input, imports, ms, {
          onLog,
          http: http === true,
          wasm: {
            build: runtime,
            job: {
              op: "run",
              cap: wasmVerbs.maxComponentBytes,
              bytes: new Uint8Array(artifact),
              call: { expectedSha256, fuel, memoryBytes },
            },
          },
          signal,
        });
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
    validate: async (source, o) => {
      const signal = o?.signal; // read once
      if (notSignal(signal)) return failed("host-error", "signal must be an AbortSignal");
      try {
        const r = await submit("validate", source, undefined, undefined, VALIDATE_MS, { signal });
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
        const bad = checkCallOptions(input, ms, onLog, signal);
        if (bad) return bad;
        const heapBytes = o?.heapBytes; // read once; checked in submit, after the size caps, as in process
        return await submit("run", source, input as Uint8Array, imports, ms, {
          onLog,
          http,
          heapBytes,
          signal,
        });
      } catch {
        return failed("host-error", "the host failed during the call");
      }
    },
    close: () =>
      (closing ??= (async () => {
        closed = true;
        for (const j of queue.splice(0)) j.settle(failed("unavailable", "the pool is closed"));
        await Promise.allSettled([...inflight]); // each ends at its own deadline
        await Promise.allSettled([...recs].map(kill));
      })()),
  };
}

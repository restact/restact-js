// The thread executor (ADR 0023 section 10): one worker thread, a message channel for bridge replies and a shared flag
// the worker blocks on. The scheduler sees the Executor seam only. A worker is given no ambient authority here.
import { totalmem } from "node:os";
import {
  MessageChannel,
  type MessagePort as NodePort,
  type ResourceLimits,
  Worker,
} from "node:worker_threads";
import { verifiedScripts } from "../load.ts";
import { own } from "../own.ts";
import type { Executor, ExecutorExit, ExecutorFactory, WasmJob, WorkerJob } from "../scheduler.ts";
import { REPLY, STOP } from "./flag.ts";
import { codeExt, here } from "./located.ts";

// Resolved at start, not at load: a bundled host must reach createPool's named refusal, not fail on import.
const workerUrl = () => new URL(`./worker${codeExt()}`, here());

// Every call builds a fresh instance and leaves a few hundred KB of short-lived objects, and V8 lets a worker's young
// generation grow on them up to its limit, by default 48 to 192 MB on a host with 4 GB or more. V8 rounds the 16 up to
// 24 MB. At 1 GiB or less V8's default can be lower than that, so it stays: the option would raise it (ADR 0003).
function youngGenerationLimit(): ResourceLimits {
  const total = totalmem();
  const constrained = process.constrainedMemory(); // 0 or a huge number when there is no limit
  const memory = constrained > 0 ? Math.min(constrained, total) : total;
  return memory > 1024 ** 3 ? { maxYoungGenerationSizeMb: 16 } : {};
}

// Internal test seams, owned by the pool (see __crashFirstWorker and the others there). Each one can only make a worker or
// a start fail or an end late, never widen what a guest or an import can do.
export type ThreadSeams = {
  crashNext: boolean;
  lateNext: boolean;
  extraNext: boolean;
  exitInImportNext: boolean;
  breachNext: boolean;
  crashSecondJob: boolean; // the pool's second job makes its worker exit when it takes the job
  jobsSent: number; // jobs sent so far; counts only while crashSecondJob is on
  failStarts: number; // the next this many starts throw
  lateEndMs: number; // an asked end is observed this much later
};
export type ThreadConfig = {
  modules(): Record<string, WebAssembly.Module>; // the compiled runner, posted to each worker
  memoryCeiling: number;
  maxTicks: number | undefined;
  seams: ThreadSeams;
};

export function createThreadFactory(cfg: ThreadConfig): ExecutorFactory {
  return {
    start(): Executor {
      if (cfg.seams.failStarts > 0) {
        cfg.seams.failStarts--;
        throw new Error("test seam: the start fails");
      }
      const ch = new MessageChannel();
      const sab = new SharedArrayBuffer(4);
      const seams = cfg.seams;
      let w: Worker;
      try {
        const modules = cfg.modules();
        w = new Worker(workerUrl(), {
          workerData: {
            modules,
            verified: verifiedScripts.has(modules["js_runner.core.wasm"] as WebAssembly.Module),
            memoryCeiling: cfg.memoryCeiling,
            sab,
            port: ch.port2,
            crash: seams.crashNext,
            exitInImport: seams.exitInImportNext,
            breach: seams.breachNext,
            late: seams.lateNext,
            maxTicks: cfg.maxTicks,
          },
          transferList: [ch.port2],
          resourceLimits: youngGenerationLimit(),
        });
      } catch (e) {
        ch.port1.close();
        ch.port2.close();
        throw e;
      }
      seams.crashNext = false;
      seams.exitInImportNext = false;
      seams.breachNext = false;
      let late = seams.lateNext;
      seams.lateNext = false;
      return thread(
        w,
        ch.port1,
        new Int32Array(sab),
        () => late,
        () => (late = false),
        seams,
      );
    },
  };
}

function thread(
  w: Worker,
  port: NodePort,
  flag: Int32Array,
  isLate: () => boolean,
  clearLate: () => void,
  seams: ThreadSeams,
): Executor {
  let onMsg: ((m: unknown) => void) | undefined;
  let onExit: ((e: ExecutorExit) => void) | undefined;
  let up!: () => void;
  let gone!: () => void;
  const ready = new Promise<void>((r) => {
    up = r;
  });
  const ended = new Promise<void>((r) => {
    gone = r;
  });
  let first = true;
  let ending = false; // the scheduler asked for the end: the exit that follows is not a loss
  let reported = false;
  const holds = new Set<string>(); // the wasm builds (by op) whose modules this worker has
  const report = (e: ExecutorExit) => {
    if (ending || reported) return;
    reported = true;
    onExit?.(e);
  };

  w.on("message", (m: unknown) => {
    if (ending) return;
    // Ready is only a first message that is a ready; any other first message leaves it unresolved, so the scheduler
    // still counts the worker as started but a later breach is a failed start.
    if (first && typeof m === "object" && m !== null && (m as { t?: unknown }).t === "ready") up();
    first = false;
    // A reply nobody read (the flag still set) means the worker's bridge is out of step with ours.
    if (
      typeof m === "object" &&
      m !== null &&
      (m as { t?: unknown }).t === "done" &&
      Atomics.load(flag, 0) !== 0
    ) {
      onMsg?.({ ...m, stray: true });
      return;
    }
    onMsg?.(m);
  });
  w.on("error", (e: unknown) =>
    report({ cause: "error", message: e instanceof Error ? e.message : undefined }),
  );
  // An unreadable message: the call cannot finish, so the worker is replaced.
  w.on("messageerror", () => {
    up(); // a message arrived, so the worker is up
    report({ cause: "messageerror" });
  });
  // The instant terminate()'s promise fulfils: the end is observed.
  w.on("exit", () => {
    report({ cause: "exit" });
    if (ending && seams.lateEndMs > 0) setTimeout(gone, seams.lateEndMs).unref();
    else gone();
  });

  return {
    reusable: true,
    ready,
    ended,
    // The flag rides beside the job, in a field the guest cannot reach.
    send: (job: WorkerJob) => {
      let msg = seams.crashSecondJob && seams.jobsSent++ === 1 ? { ...job, crashJob: true } : job;
      // A build's modules go to a worker once. The job is the scheduler's, so a copy drops them.
      const sent = own(job, "wasm") as WasmJob | undefined;
      const build = sent && own(sent, "mods") ? sent.op : undefined;
      if (sent && build && holds.has(build)) {
        const { mods: _, ...wasm } = sent;
        msg = { ...msg, wasm };
      }
      w.postMessage(msg);
      if (build) holds.add(build); // only once the post has succeeded
    },
    onMessage: (cb) => {
      onMsg = cb;
    },
    onExit: (cb) => {
      onExit = cb;
    },
    // The worker waits on the flag; a reply goes on the port first, then the flag, then the wake, so a notify that
    // arrives late or twice cannot hand it another request's reply (ADR 0003).
    reply: (id, r) => {
      if (ending) return;
      let msg: object;
      try {
        msg = { ...(r as object), id };
        port.postMessage(msg);
      } catch {
        msg = { k: "host", id }; // not cloneable
        port.postMessage(msg);
      }
      if (seams.extraNext) {
        seams.extraNext = false;
        port.postMessage(msg);
      }
      Atomics.store(flag, 0, REPLY);
      if (isLate()) {
        clearLate();
        for (const until = performance.now() + 500; performance.now() < until; ) {}
      }
      Atomics.notify(flag, 0);
    },
    end: () => {
      ending = true;
      // A worker blocked in the bridge is woken to exit: terminate() alone leaves its thread on Deno. The worker takes
      // a reply only, so a stop that lands on one still ends it at its next wait and the port is never read.
      Atomics.store(flag, 0, STOP);
      Atomics.notify(flag, 0);
      try {
        port.close();
      } catch {
        // already closed
      }
      void w.terminate().catch(() => {});
    },
  };
}

// The Node worker pool (ADR 0003): modules compiled once on the main thread, one in-process driver per worker
// thread, imports run on the main thread through a blocking bridge, and the deadline enforced by terminate().
import { MessageChannel, type MessagePort as NodePort, Worker } from "node:worker_threads";
import { compileModules, loadFailure, pluginFunctions, type RunnerSource } from "../load.ts";
import type { Imports, Outcome, Runner, RunnerError } from "../runner.ts";
import type { LogEntry } from "../stubs.ts";
import { nodeSource } from "./source.ts";

export type PoolOptions = {
  size?: number;
  maxWorkers?: number;
  maxQueue?: number;
  onLog?: (e: LogEntry) => void;
  wasm?: RunnerSource;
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
    opts: { deadlineMs: number; imports?: PoolImports },
  ): Promise<Outcome<Uint8Array>>;
  close(): Promise<void>;
};

type Job = {
  kind: "run" | "validate";
  source: string;
  input?: Uint8Array;
  imports?: PoolImports;
  deadlineAt: number;
  settle(o: Outcome<Uint8Array>): void;
  rec?: Rec;
};
type Rec = { w: Worker; port: NodePort; flag: Int32Array; blocked: boolean; job?: Job };
type WorkerMsg =
  | { t: "bridge"; iface: string; fn: string; args: unknown[] }
  | { t: "done"; outcome: Outcome<Uint8Array> }
  | { t: "log"; e: LogEntry };

const failed = (code: string, message: string): { ok: false; error: RunnerError } => ({
  ok: false,
  error: { code, message, minted: true },
});
const VALIDATE_MS = 10_000;
const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js"; // src/ under type stripping, dist/ when built
const workerUrl = new URL(`./worker${ext}`, import.meta.url);

export function createPool(opts: PoolOptions = {}): Pool {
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
  // Test-only: the first worker exits on its first call, to exercise crash handling without a verb.
  let crashNext = process.env.RESTACT_POOL_TEST_CRASH === "1";

  const load = () => {
    const m = modules ?? compileModules(opts.wasm ?? nodeSource);
    modules = m;
    m.catch(() => {
      if (modules === m) modules = undefined; // a failed load is retried, not cached
    });
    return m;
  };

  const kill = (rec: Rec) => {
    recs.delete(rec); // first, so the exit event our own terminate() causes is ignored
    rec.port.close();
    void rec.w.terminate();
  };

  const spawn = (mods: Record<string, WebAssembly.Module>): Rec => {
    const ch = new MessageChannel();
    const sab = new SharedArrayBuffer(4);
    const w = new Worker(workerUrl, {
      workerData: {
        modules: mods,
        sab,
        port: ch.port2,
        crash: crashNext,
        log: opts.onLog !== undefined,
      },
      transferList: [ch.port2],
    });
    crashNext = false;
    const rec: Rec = { w, port: ch.port1, flag: new Int32Array(sab), blocked: false };
    recs.add(rec);
    w.on("message", (m: WorkerMsg) => onMessage(rec, m));
    const lost = () => {
      if (!recs.has(rec)) return;
      kill(rec);
      // A crash this package did not cause: host-error, never retried (an action may have written already).
      rec.job?.settle(failed("host-error", "the worker failed during the call"));
      warm();
      pump();
    };
    w.on("error", lost);
    w.on("exit", lost);
    return rec;
  };

  // Replacements for killed workers keep `size` warm.
  const warm = () => {
    if (closed || recs.size >= size) return;
    void load().then(
      (m) => {
        while (!closed && recs.size < size) spawn(m);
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
        rec = spawn(modulesReady);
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
          ms: job.deadlineAt - performance.now(),
        });
      } catch {
        // not cloneable: the caller's input was not data
        rec.job = undefined;
        active--;
        job.settle(failed("host-error", "the request could not be sent to a worker"));
      }
    }
  };

  const reply = (rec: Rec, r: unknown) => {
    try {
      rec.port.postMessage(r);
    } catch {
      rec.port.postMessage({ k: "host" }); // not cloneable
    }
    Atomics.store(rec.flag, 0, 1);
    Atomics.notify(rec.flag, 0);
  };

  const onMessage = (rec: Rec, m: WorkerMsg) => {
    if (m.t === "log") {
      try {
        opts.onLog?.(m.e);
      } catch {
        // an embedder's logging bug must not reach the call
      }
    } else if (m.t === "done") {
      const job = rec.job;
      rec.job = undefined;
      rec.blocked = false;
      job?.settle(m.outcome);
      if (recs.size > size && queue.length === 0) kill(rec); // surplus from a deep tree
      pump();
    } else if (rec.job) {
      rec.blocked = true;
      pump(); // the child this import starts may need a worker
      void bridge(rec, rec.job, m);
    }
  };

  const bridge = async (rec: Rec, job: Job, m: { iface: string; fn: string; args: unknown[] }) => {
    // Allowlist: only WIT names are ever looked up on the embedder's object, and only when the guest calls them.
    const names: readonly string[] | undefined = Object.hasOwn(pluginFunctions, m.iface)
      ? (pluginFunctions as Record<string, readonly string[]>)[m.iface]
      : undefined;
    let r: unknown;
    if (!names?.includes(m.fn)) {
      r = { k: "unsupported" };
    } else {
      const target = job.imports?.[m.iface as keyof PoolImports];
      const f = target?.[m.fn];
      if (typeof f !== "function") {
        r = { k: "unsupported" };
      } else {
        try {
          r = { k: "ok", v: await f.apply(target, m.args) };
        } catch (e) {
          const x = e as { code?: unknown; message?: unknown } | null;
          r =
            typeof x?.code === "string" && typeof x.message === "string" && !(e instanceof Error)
              ? { k: "refuse", code: x.code, message: x.message }
              : { k: "host" }; // never the host's own text
        }
      }
    }
    if (rec.job !== job) return; // the call ended (deadline) while the import ran; the reply is dropped
    rec.blocked = false;
    reply(rec, r);
  };

  const submit = (
    kind: Job["kind"],
    source: string,
    input: Uint8Array | undefined,
    imports: PoolImports | undefined,
    ms: number,
  ): Promise<Outcome<Uint8Array>> => {
    if (closed) return Promise.resolve(failed("unavailable", "the pool is closed"));
    const p = new Promise<Outcome<Uint8Array>>((resolve) => {
      let done = false;
      const job: Job = {
        kind,
        source,
        input,
        imports,
        deadlineAt: performance.now() + ms,
        settle: (o) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(o);
        },
      };
      // Wall-clock, on the main thread: preempts a loop and a hung import alike.
      const timer = setTimeout(() => {
        const i = queue.indexOf(job);
        if (i >= 0) queue.splice(i, 1);
        job.settle(failed("timeout", "deadline exceeded"));
        if (job.rec && job.rec.job === job) {
          kill(job.rec);
          warm();
          pump();
        }
      }, ms);
      load().then(
        (mods) => {
          modulesReady = mods;
          if (done) return;
          const idle = [...recs].some((r) => !r.job);
          if (!idle && recs.size >= maxWorkers && queue.length >= maxQueue) {
            return job.settle(failed("unavailable", "the pool is at capacity"));
          }
          queue.push(job);
          pump();
        },
        (e) => {
          const f = loadFailure(e);
          job.settle(failed(f.code, f.message));
        },
      );
    });
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
    return p;
  };

  return {
    validate: async (source) => {
      const r = await submit("validate", source, undefined, undefined, VALIDATE_MS);
      return r.ok ? { ok: true, value: undefined } : r;
    },
    invoke: async (source, input, o) => {
      const ms = o?.deadlineMs; // read once
      const imports = o?.imports;
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
        return failed("host-error", "invoke needs a Uint8Array input and a finite deadlineMs >= 0");
      }
      return submit("run", source, input, imports, ms);
    },
    close: () =>
      (closing ??= (async () => {
        closed = true;
        for (const j of queue.splice(0)) j.settle(failed("unavailable", "the pool is closed"));
        await Promise.allSettled([...inflight]); // each ends at its own deadline
        for (const r of [...recs]) kill(r);
      })()),
  };
}

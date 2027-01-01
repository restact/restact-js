// A pool worker: the in-process driver (createRunner) with the embedder's imports replaced by the bridge, which
// blocks this thread while the main thread runs the (possibly async) import. No ambient authority is added.
import {
  type MessagePort,
  parentPort,
  receiveMessageOnPort,
  workerData,
} from "node:worker_threads";
import { pluginFunctions, verifiedScripts } from "../load.ts";
import { own } from "../own.ts";
import { dispatchJob } from "../process/job.ts";
import type { Imports, Runner } from "../runner.ts";
import { createRunner, failed, poolCap, warmUp } from "../runner.ts";
import type { WasmJob } from "../scheduler.ts";
import type { LogEntry } from "../stubs.ts";
import { REPLY } from "./flag.ts";

const { modules, verified, memoryCeiling, sab, port, crash, exitInImport, breach, late, maxTicks } =
  workerData as {
    modules: Record<string, WebAssembly.Module>;
    verified: boolean;
    memoryCeiling: number; // the pool's wasmMaxMemoryBytes, already checked
    sab: SharedArrayBuffer;
    port: MessagePort;
    crash: boolean;
    exitInImport: boolean; // test seam: the worker exits with its first import outstanding, see __exitInImport in pool.ts
    breach: boolean; // test seam: the worker sends a message the protocol forbids, see __breach in pool.ts
    maxTicks?: number;
    late: boolean; // test seam: the first request waits late, see __lateNotify in pool.ts
  };
const script = modules["js_runner.core.wasm"];
if (script && verified === true) verifiedScripts.add(script);
const port0 = parentPort as NonNullable<typeof parentPort>;
const flag = new Int32Array(sab);

type Reply = { id: number } & (
  | { k: "ok"; v: unknown }
  | { k: "refuse"; code: string; message: string }
  | { k: "unsupported" }
  | { k: "host" }
);

// Request ids count up for the worker's life, so a reply left over from an earlier job never matches a later request.
let seq = 0;
let slow = late;
// The bridge is out of step with the main thread. Leaving the worker running would hand a later call another
// call's reply, so it exits: the pool settles the call host-error and replaces it.
const desynced = (): never => process.exit(8);

const bridge =
  (iface: string, fn: string) =>
  (...args: unknown[]) => {
    const id = ++seq;
    // The in-process driver appends the tree's time left to each compose call; the host's own clock supplies it.
    port0.postMessage({
      t: "bridge",
      id,
      iface,
      fn,
      args: iface === "compose" ? args.slice(0, -1) : args,
    });
    if (exitInImport) {
      // Let the request leave the thread before it ends, so the main thread has the import outstanding.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      process.exit(7);
    }
    if (slow) {
      slow = false;
      for (const until = performance.now() + 200; performance.now() < until; ) {}
    }
    // A wake is not a reply: a notify can arrive after the flag was already consumed, so wait until it is set.
    // A stop is the pool ending this worker: Deno's terminate() does not end a thread blocked here, so it leaves on its
    // own, before it reads the port.
    while (Atomics.load(flag, 0) === 0) Atomics.wait(flag, 0, 0);
    // Takes a reply only: a stop that lands after this stays in the flag and ends the worker at its next wait.
    if (Atomics.compareExchange(flag, 0, REPLY, 0) !== REPLY) process.exit(0);
    const r = receiveMessageOnPort(port)?.message as Reply | undefined;
    if (r?.id !== id) return desynced();
    // A plain object is a refusal the driver hands to the guest; an Error is a host failure.
    if (r?.k === "ok") return r.v;
    if (r?.k === "refuse") throw { code: r.code, message: r.message };
    if (r?.k === "unsupported") {
      throw { code: "unsupported-feature", message: `${iface}.${fn} is not supplied` };
    }
    throw new Error("bridge failed");
  };

const imports = Object.fromEntries(
  Object.entries(pluginFunctions).map(([iface, fns]) => [
    iface,
    Object.fromEntries(fns.map((fn) => [fn, bridge(iface, fn)])),
  ]),
) as Imports;

// poolCap is a symbol key, so it is outside createRunner's public option type; rawLog makes the stubs send each log
// line as raw text, and the host escapes it.
// The worker runs the synchronous build: the pool bridges imports itself and its composition needs invokeSync.
const runner = createRunner({
  wasm: { modules },
  maxTicks,
  asyncImports: false,
  [poolCap]: { rawLog: true, ownerRefills: true },
} as never) as Runner & { [warmUp]: () => Promise<void> };
const sink = (e: LogEntry) => port0.postMessage({ t: "log", e });

// The main thread sends each build's compiled modules once, so the source's map grows as they arrive. Only those: the
// shim stays empty, and the pool's limits apply (ADR 0015 section 5).
const wasmModules: Record<string, WebAssembly.Module> = Object.create(null);
// One per component cap, for the worker's life; every call still gets a fresh instance.
const wasmRunners = new Map<number, Runner>();
const wasmVerbs = (job: WasmJob) => {
  const { cap } = job;
  // A job without modules must not take any that Object.prototype holds.
  Object.assign(wasmModules, own(job, "mods"));
  let r = wasmRunners.get(cap);
  if (!r) {
    // poolCap is a symbol key, so it is outside createRunner's public option type.
    r = createRunner({
      wasm: { modules: wasmModules },
      asyncImports: false,
      [poolCap]: { component: cap, memory: memoryCeiling, rawLog: true },
    } as never);
    wasmRunners.set(cap, r);
  }
  return r.wasmVerbs;
};

// Ready means the module graph is loaded and the runner's one spare instance is built, so a worker whose own setup fails
// is a failed start, not a failed call. A job waits for it: a job taken before ready would not be a clean "nothing ran".
// Not a top-level await: terminating a worker inside an async module's evaluation aborts the process. A failure here
// ends the worker before it says ready.
const warm = runner[warmUp]().then(
  () => port0.postMessage({ t: "ready" }),
  () => process.exit(9),
);

port0.on(
  "message",
  async (m: {
    kind: "run" | "validate";
    source: string;
    input: Uint8Array;
    log: boolean;
    ms: number;
    http?: boolean;
    heapBytes?: number;
    wasm?: WasmJob;
    crashJob?: boolean; // test seam: see __crashSecondJob in pool.ts
  }) => {
    await warm;
    if (crash || m.crashJob === true) process.exit(7); // test-only hook, see __crashFirstWorker in pool.ts
    if (breach) port0.postMessage({ t: "breach" }); // test-only hook, see __breach in pool.ts
    let outcome: unknown;
    try {
      outcome = await dispatchJob(m, {
        runner: () => runner,
        verbs: () => wasmVerbs(m.wasm as WasmJob),
        imports,
        onLog: m.log ? sink : undefined,
      });
    } catch {
      outcome = failed("host-error", "the worker failed");
    }
    // A reply still queued was never read; the main thread replaces this worker.
    const stray = receiveMessageOnPort(port) !== undefined;
    port0.postMessage({ t: "done", outcome, stray });
    // Same tick as the post, so no job comes between. A failed refill is dropped and the next job builds its own.
    runner[warmUp]().catch(() => {});
  },
);

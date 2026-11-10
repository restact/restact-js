// A pool worker: the in-process driver (createRunner) with the embedder's imports replaced by the bridge, which
// blocks this thread while the main thread runs the (possibly async) import. No ambient authority is added.
import {
  type MessagePort,
  parentPort,
  receiveMessageOnPort,
  workerData,
} from "node:worker_threads";
import { pluginFunctions } from "../load.ts";
import type { Imports } from "../runner.ts";
import { createRunner, failed } from "../runner.ts";

const { modules, sab, port, crash } = workerData as {
  modules: Record<string, WebAssembly.Module>;
  sab: SharedArrayBuffer;
  port: MessagePort;
  crash: boolean;
};
const port0 = parentPort as NonNullable<typeof parentPort>;
const flag = new Int32Array(sab);

type Reply =
  | { k: "ok"; v: unknown }
  | { k: "refuse"; code: string; message: string }
  | { k: "unsupported" }
  | { k: "host" };

const bridge =
  (iface: string, fn: string) =>
  (...args: unknown[]) => {
    port0.postMessage({ t: "bridge", iface, fn, args });
    Atomics.wait(flag, 0, 0); // returns at once if the reply already landed
    Atomics.store(flag, 0, 0);
    const r = receiveMessageOnPort(port)?.message as Reply | undefined;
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

// Whether this job has a sink on the main thread; the pool decides, so unwatched calls post nothing.
let log = false;
const runner = createRunner({
  wasm: { modules },
  onLog: (e) => {
    if (log) port0.postMessage({ t: "log", e });
  },
});

port0.on(
  "message",
  async (m: { kind: string; source: string; input: Uint8Array; log: boolean; ms: number }) => {
    log = m.log;
    if (crash) process.exit(7); // test-only hook, see __crashFirstWorker in pool.ts
    let outcome: unknown;
    try {
      outcome =
        m.kind === "run"
          ? await runner.invoke(m.source, m.input, { deadlineMs: m.ms, imports })
          : await runner.validate(m.source);
    } catch {
      outcome = failed("host-error", "the worker failed");
    }
    port0.postMessage({ t: "done", outcome });
  },
);

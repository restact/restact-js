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
import type { LogEntry } from "../stubs.ts";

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

const runner = createRunner({ wasm: { modules } });
const sink = (e: LogEntry) => port0.postMessage({ t: "log", e });

port0.on(
  "message",
  async (m: {
    kind: string;
    source: string;
    input: Uint8Array;
    log: boolean;
    ms: number;
    http?: boolean;
    wasm?: {
      op: "compile" | "run";
      mods: Record<string, WebAssembly.Module>;
      bytes: Uint8Array;
      recompile?: boolean;
      call?: { expectedSha256: string; fuel: number; memoryBytes: number };
    };
  }) => {
    if (crash) process.exit(7); // test-only hook, see __crashFirstWorker in pool.ts
    let outcome: unknown;
    try {
      if (m.wasm) {
        // The main thread's compiled build only: the shim stays empty, and the pool's limits apply (ADR 0015 section 5).
        const w = m.wasm;
        const v = createRunner({
          wasm: { modules: w.mods },
          __wasmCaps: { component: 2 * 1024 * 1024, memory: 512 * 1024 * 1024 },
        }).wasmVerbs;
        outcome =
          w.op === "compile"
            ? await v.compile(w.bytes, { recompile: w.recompile === true })
            : await v.invoke(w.bytes, m.input as Uint8Array, {
                ...(w.call as NonNullable<typeof w.call>),
                deadlineMs: m.ms,
                imports,
                onLog: m.log ? sink : undefined,
              });
      } else
        outcome =
          m.kind === "run"
            ? await runner.invoke(m.source, m.input, {
                deadlineMs: m.ms,
                imports,
                onLog: m.log ? sink : undefined,
                http: m.http,
              })
            : await runner.validate(m.source);
    } catch {
      outcome = failed("host-error", "the worker failed");
    }
    port0.postMessage({ t: "done", outcome });
  },
);

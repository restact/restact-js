// A pool slot that is a process (ADR 0023 section 7): the in-process driver behind the line protocol of childwire.ts, started
// by childproc.ts on Deno and Bun. Imports go to the host as bridge requests and suspend the guest until the reply comes
// (JSPI), so one slot serves one job at a time. Nothing but frames goes to stdout; a diagnostic goes to stderr.
import process from "node:process";
import { Worker } from "node:worker_threads";
import { pluginFunctions } from "../load.ts";
import type { Imports, Runner } from "../runner.ts";
import { createRunner, failed, poolCap, warmUp } from "../runner.ts";
import type { WorkerJob } from "../scheduler.ts";
import type { LogEntry } from "../stubs.ts";
import { decode, encode, lineReader } from "./childwire.ts";
import { nodeSource } from "./source.ts";

type Config = { memoryCeiling: number; maxTicks?: number; ppid: number };
type Reply =
  | { k: "ok"; v: unknown }
  | { k: "refuse"; code: string; message: string }
  | { k: "unsupported" }
  | { k: "host" };

const cfg = JSON.parse(process.argv[2] ?? "{}") as Config;
const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";

// The host dying leaves this process a stranger's child: the watchdog ends it, even while a verb spins the main thread.
new Worker(new URL(`./watchdog${ext}`, import.meta.url), { workerData: { ppid: cfg.ppid } });

const send = (m: unknown): void => {
  process.stdout.write(`${encode(m)}\n`);
};

// Request ids count up for the process's life, as a thread worker's do.
let seq = 0;
const waiting = new Map<
  number,
  { iface: string; fn: string; ok(v: unknown): void; fail(e: unknown): void }
>();
const bridge =
  (iface: string, fn: string) =>
  (...args: unknown[]) =>
    new Promise<unknown>((ok, fail) => {
      const id = ++seq;
      waiting.set(id, { iface, fn, ok, fail });
      // The in-process driver appends the tree's time left to each compose call; the host's own clock supplies it.
      send({ t: "bridge", id, iface, fn, args: iface === "compose" ? args.slice(0, -1) : args });
    });

function answer(id: number, r: Reply): void {
  const w = waiting.get(id);
  if (!w) return;
  waiting.delete(id);
  // A plain object is a refusal the driver hands to the guest; an Error is a host failure.
  if (r.k === "ok") w.ok(r.v);
  else if (r.k === "refuse") w.fail({ code: r.code, message: r.message });
  // The name matches what the host records, so the outcome check keeps the minted error.
  else if (r.k === "unsupported")
    w.fail({ code: "unsupported-feature", message: `${w.iface}.${w.fn} is not supplied` });
  else w.fail(new Error("bridge failed"));
}

const imports = Object.fromEntries(
  Object.entries(pluginFunctions).map(([iface, fns]) => [
    iface,
    Object.fromEntries(fns.map((fn) => [fn, bridge(iface, fn)])),
  ]),
) as Imports;

// asyncImports: true makes a child whose engine lacks JSPI throw before ready, so the scheduler sees a failed start, never the
// synchronous build that cannot await a bridged import.
// poolCap is a symbol key, so it is outside createRunner's public option type; rawLog makes the stubs send each log line as
// raw text, and the host escapes it.
const runner = createRunner({
  wasm: nodeSource,
  maxTicks: cfg.maxTicks,
  asyncImports: true,
  [poolCap]: { rawLog: true, ownerRefills: true },
} as never) as Runner & { [warmUp]: () => Promise<void> };
const sink = (e: LogEntry) => send({ t: "log", e });

// One wasm runner per component cap, built on the first wasm job: the pool's limits apply to it (ADR 0015 section 5).
const wasmRunners = new Map<number, Runner>();
const wasmRunner = (cap: number): Runner => {
  let r = wasmRunners.get(cap);
  if (!r) {
    r = createRunner({
      wasm: nodeSource,
      asyncImports: true,
      [poolCap]: { component: cap, memory: cfg.memoryCeiling, rawLog: true },
    } as never);
    wasmRunners.set(cap, r);
  }
  return r;
};

async function run(m: WorkerJob): Promise<unknown> {
  try {
    if (m.wasm) {
      const w = m.wasm;
      const v = wasmRunner(w.cap).wasmVerbs;
      return w.op === "compile"
        ? await v.compile(w.bytes, { recompile: w.recompile === true })
        : await v.invoke(w.bytes, m.input as Uint8Array, {
            ...(w.call as NonNullable<typeof w.call>),
            deadlineMs: m.ms,
            imports,
            onLog: m.log ? sink : undefined,
            http: m.http === true,
          });
    }
    return m.kind === "run"
      ? await runner.invoke(m.source, m.input as Uint8Array, {
          deadlineMs: m.ms,
          imports,
          onLog: m.log ? sink : undefined,
          http: m.http,
          heapBytes: m.heapBytes,
        })
      : await runner.validate(m.source);
  } catch {
    return failed("host-error", "the worker failed");
  }
}

// Ready means the module graph is loaded and the runner's spare instance is built, so a process whose own setup fails is a
// failed start, not a failed call. A job waits for it.
const warm = runner[warmUp]().then(
  () => send({ t: "ready" }),
  () => process.exit(9),
);

// The host sends one job at a time, and a reply only while one runs.
let chain: Promise<void> = warm;
function onLine(line: string): void {
  let m: { t?: unknown; id?: unknown; r?: unknown };
  try {
    m = decode(line) as typeof m;
  } catch {
    process.exit(8); // the host's own stream is out of step: the pool replaces this process
  }
  if (m.t === "reply") answer(m.id as number, m.r as Reply);
  else if (m.t === "job")
    chain = chain.then(async () => {
      const outcome = await run(m as unknown as WorkerJob);
      // A call the runner ended at its deadline while an import was parked has a request the host has not answered, and a
      // message now would breach the protocol. The host's own timer ends this process at that deadline, so it stays silent.
      if (waiting.size > 0) return;
      // Always false: the replies are read as they arrive, so none is left unread when a job ends.
      send({ t: "done", outcome, stray: false });
      // Built after done is written. A failed refill is dropped and the next job builds its own.
      runner[warmUp]().catch(() => {});
    });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", lineReader(onLine));
// The host went away, or closed the pipe.
process.stdin.on("end", () => process.exit(0));

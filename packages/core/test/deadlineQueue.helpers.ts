// A runner with one slot and a FIFO queue, for the contention tests of the request deadline (#240). It stands for the
// Node pool at `maxWorkers: 1`: a job waits for the slot, and a queued job whose signal aborts leaves the queue and
// answers `timeout` without running. A parent that awaits a child is parked and holds no slot, as the pool parks it.
//
// A job's source is its program:
//   hold:<name>   takes the slot until the test opens gate <name>
//   quick         takes the slot for no time
//   call:<route>  runs at once, invokes <route> through the compose import and answers what the child answered
import { flush } from "./deadline.helpers.ts";
import { outErr, outOk, type StubCall, type StubOutcome, stubRunner } from "./helpers.ts";
import { gate } from "./wasm.helpers.ts";

type Job = { source: string; run: () => Promise<StubOutcome>; settle: (o: StubOutcome) => void };
type ComposeImport = (route: string, input: Uint8Array, call: { remainingMs: number }) => unknown;
const TIMEOUT: StubOutcome = outErr("timeout", "aborted in the queue", true);

export function fifoRunner() {
  const gates = new Map<string, ReturnType<typeof gate>>();
  const started: string[] = []; // sources in the order their jobs began to run
  const queue: Job[] = [];
  const childCodes: string[] = []; // the refusal code each compose call of a `call:` program got ("ok" when none)
  let busy = false;

  const pump = () => {
    if (busy) return;
    const next = queue.shift();
    if (!next) return;
    busy = true;
    started.push(next.source);
    void next.run().then((out) => {
      busy = false;
      next.settle(out);
      pump();
    });
  };

  const body = async (c: StubCall): Promise<StubOutcome> => {
    if (c.source.startsWith("hold:")) {
      const name = c.source.slice(5);
      if (!gates.has(name)) gates.set(name, gate());
      await gates.get(name)?.p;
      return outOk(name);
    }
    return outOk("quick");
  };

  const base = stubRunner();
  const s = Object.assign(base, {
    asyncImports: true,
    preempts: true,
    started,
    childCodes,
    // Lets the job holding the slot under <name> finish.
    open: async (name: string): Promise<void> => {
      if (!gates.has(name)) gates.set(name, gate());
      gates.get(name)?.open();
      await flush();
    },
    queued: () => queue.map((j) => j.source),
    invoke(source: string, input: Uint8Array, opts: StubCall["opts"] & { signal?: AbortSignal }) {
      const call: StubCall = { source, input, opts };
      base.calls.push(call);
      if (source.startsWith("call:")) {
        started.push(source);
        return runParent(call);
      }
      return new Promise<StubOutcome>((resolve) => {
        const sig = opts.signal;
        if (sig?.aborted) return resolve(TIMEOUT);
        const job: Job = { source, run: () => body(call), settle: resolve };
        queue.push(job);
        sig?.addEventListener(
          "abort",
          () => {
            const i = queue.indexOf(job);
            if (i < 0) return; // already running: the slot's job is not preempted here
            queue.splice(i, 1);
            resolve(TIMEOUT);
          },
          { once: true },
        );
        pump();
      });
    },
  });

  async function runParent(c: StubCall): Promise<StubOutcome> {
    const route = c.source.slice(5);
    const imports = c.opts.imports as { compose?: { invoke?: ComposeImport } } | undefined;
    const invoke = imports?.compose?.invoke;
    if (typeof invoke !== "function") return outErr("no-compose-import", "no compose import");
    try {
      const out = (await invoke.call(imports?.compose, route, new Uint8Array(), {
        remainingMs: c.opts.deadlineMs,
      })) as Uint8Array;
      childCodes.push("ok");
      return outOk(out);
    } catch (e) {
      const x = e as { code?: unknown; message?: unknown };
      const code = typeof x.code === "string" ? x.code : "host-error";
      childCodes.push(code);
      return outErr(code, typeof x.message === "string" ? x.message : "", true);
    }
  }
  return s;
}
export type FifoRunner = ReturnType<typeof fifoRunner>;

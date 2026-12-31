// The Dynamic Workers JS child (ADR 0026 sections 1, 2, 5, 6 and 7): runs one verb on a fresh instance of the JSPI build
// of the pinned runner, forwards its imports and logs to the executor, and polls the front for the deadline.
// Runtime-neutral: no node: import and no top-level cloudflare: import. The child ships as source strings through
// gen/workerd/js-child.js.
import { jspiRunner } from "../../gen/integrity.js";
import { checkMaxTicks, failed, isU8, runOnAsync, type Slot, TICK_CAP_ENV } from "../call.ts";
import { FRAME_HEAP_CAP, FRAME_VALIDATE, heapCapToSend } from "../frame.ts";
import type { Outcome } from "../runner.ts";
import { createWasiStubs, withHost } from "../stubs.ts";
import { coreGetter } from "./cores.ts";
import { forwardLogs } from "./logs.ts";
import { wirePlugin } from "./wire.ts";

export type ChildFwd = {
  call(iface: string, fn: string, args: unknown): Promise<unknown>;
  log(line: unknown): unknown;
  poll(seq: number): Promise<unknown>;
};
type Imports = Record<string, Record<string, unknown>>;
export type ChildDeps = {
  /** The JSPI glue's instantiate. */
  instantiate(
    get: (name: string) => WebAssembly.Module,
    imports: Imports,
  ): Promise<{ invoke(frame: Uint8Array): Promise<Uint8Array> }>;
  /** Compiled, integrity-checked core modules keyed by file name: the last part of each jspiRunner key. */
  modules: Record<string, WebAssembly.Module>;
};

// First poll after this many ticks; later ones after the k the front answers (ADR 0026 section 5).
const K0 = 256;

// An answer is go-on only when it says so in terms the child can read; anything else, from an untrusted front, stops the call.
function nextK(answer: unknown): number | undefined {
  if (typeof answer !== "object" || answer === null) return undefined;
  const { stop, k } = answer as { stop?: unknown; k?: unknown };
  if (stop !== false || typeof k !== "number" || !Number.isSafeInteger(k) || k < 1)
    return undefined;
  return k;
}

// The frame as the front sent it, with the heap cap encoded when one applies; undefined when the frame is unusable.
function withHeap(frame: unknown, heapBytes: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (!isU8(frame)) return undefined;
  const cap = heapCapToSend(heapBytes); // validated first so a bad heapBytes throws whatever the frame is
  const mode = frame[2];
  // The front sends a plain frame; one that already carries a cap is refused so heapBytes is the only source of it.
  if (mode !== undefined && mode !== FRAME_VALIDATE && mode & FRAME_HEAP_CAP) return undefined;
  if (cap === undefined) return new Uint8Array(frame);
  if (frame.length < 7 || frame[0] !== 0x52 || frame[1] !== 0x41 || mode === undefined)
    return undefined;
  if (mode === FRAME_VALIDATE) return new Uint8Array(frame);
  const out = new Uint8Array(frame.length + 4);
  out.set(frame.subarray(0, 2));
  out[2] = mode | FRAME_HEAP_CAP;
  new DataView(out.buffer).setUint32(3, cap, true);
  out.set(frame.subarray(3), 7);
  return out;
}

export function createChild({ instantiate, modules }: ChildDeps) {
  const getCoreModule = coreGetter(jspiRunner, modules, "js_runner_jspi");

  async function run(
    frame: Uint8Array,
    fwd: ChildFwd,
    opts: unknown,
  ): Promise<Outcome<Uint8Array>> {
    try {
      if (typeof opts !== "object" || opts === null)
        return failed("host-error", "bad call options");
      // Read once: a getter must not change between check and use.
      const { kind, maxTicks, heapBytes, log } = opts as Record<string, unknown>;
      if (kind !== "js") return failed("host-error", "this child runs js verbs only");
      try {
        checkMaxTicks(maxTicks);
      } catch {
        return failed("host-error", "maxTicks must be an integer of at least 1");
      }
      let bytes: Uint8Array<ArrayBuffer> | undefined;
      try {
        bytes = withHeap(frame, heapBytes);
      } catch {
        return failed("host-error", "heapBytes must be an integer of at least 1 MiB");
      }
      if (!bytes) return failed("host-error", "the frame could not be used");

      // The call is attached by runOnAsync; every import and the log sink reach it through the slot.
      const slot: Slot = {};
      let ticks = 0;
      let next = K0;
      let polls = 0;
      let stopped = false;
      // Only the guest's own call can be stopped; a clock read before it is attached is counted and answered.
      const stop = (): never => {
        stopped = true;
        if (slot.call) slot.call.fail("timeout", "deadline exceeded");
        throw new Error("stopped");
      };
      const stubs = createWasiStubs({
        // Every tick site counts; only the async clock below can suspend to poll.
        deadline: () => {
          if (stopped) stop();
          ticks++;
        },
        onLog: (e) => slot.call?.log(e),
        // The line goes raw and the host escapes it once (#359); log: false means no sink would receive it.
        raw: true,
        wanted: () => log !== false,
        env: maxTicks === undefined ? [] : [[TICK_CAP_ENV, String(maxTicks)]],
      });
      const clock = {
        ...stubs["wasi:clocks/monotonic-clock"],
        now: async () => {
          if (stopped) stop();
          ticks++;
          if (ticks >= next && slot.call) {
            let k: number | undefined;
            try {
              k = nextK(await fwd.poll(++polls));
            } catch {} // a rejected poll counts as stop; its text is dropped
            if (k === undefined) stop();
            next = ticks + (k as number);
          }
          return BigInt(Math.round(performance.now() * 1e6));
        },
      };
      const { plugin, forward } = wirePlugin(slot, fwd);
      const { end, captured: _captured, ...wasi } = stubs;
      let root: Awaited<ReturnType<ChildDeps["instantiate"]>>;
      try {
        root = await instantiate(getCoreModule, {
          ...withHost(wasi, plugin),
          "wasi:clocks/monotonic-clock": clock,
        } as Imports);
      } catch {
        return failed("host-error", "the runner could not be instantiated");
      }
      const logs = forwardLogs(fwd);
      const outcome = await runOnAsync(
        { inst: { invoke: (f: Uint8Array) => root.invoke(f), end }, slot },
        bytes,
        forward,
        Number.POSITIVE_INFINITY,
        logs.sink,
      );
      await logs.flush();
      return outcome;
    } catch {
      return failed("host-error", "the host failed during the call");
    }
  }
  return { run };
}

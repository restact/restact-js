// The Dynamic Workers JS child (ADR 0026 sections 1, 2, 5, 6 and 7): runs one verb on a fresh instance of the JSPI build
// of the pinned runner, forwards its imports and logs to the executor, and polls the front for the deadline.
// Runtime-neutral: no node: import and no top-level cloudflare: import. The child ships as source strings through
// gen/workerd/js-child.js.
import { jspiRunner } from "../../gen/integrity.js";
import { checkMaxTicks, failed, isU8, runOnAsync, type Slot, TICK_CAP_ENV } from "../call.ts";
import { FRAME_HEAP_CAP, FRAME_VALIDATE, heapCapToSend } from "../frame.ts";
import { pluginFunctions } from "../plugin.ts";
import type { AsyncImports, Outcome } from "../runner.ts";
import { createWasiStubs } from "../stubs.ts";

export type ChildFwd = {
  call(iface: string, fn: string, args: unknown): Promise<unknown>;
  log(line: unknown): void;
  poll(seq: number): Promise<unknown>;
};
type Imports = Record<string, Record<string, unknown>>;
export type ChildDeps = {
  /** The JSPI glue's instantiate. */
  instantiate(
    get: (name: string) => WebAssembly.Module,
    imports: Imports,
  ): Promise<{ invoke(frame: Uint8Array): Promise<Uint8Array> }>;
  /** Compiled, integrity-checked core modules keyed by the bare name the glue asks for. */
  modules: Record<string, WebAssembly.Module>;
};

// First poll after this many ticks; later ones after the k the front answers (ADR 0026 section 5).
const K0 = 256;
// How long the end of a call waits for its log lines to be received before it returns anyway.
const LOG_FLUSH_MS = 250;
const bare = (key: string) => key.slice(key.lastIndexOf("/") + 1);
// The names the glue may ask for, from the integrity map: a module the child was handed that is not listed is never used.
const KNOWN = new Set(Object.keys(jspiRunner).map(bare));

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
  // Never falls back to inline bytes: a name that is not both supplied and listed in the integrity map throws.
  const getCoreModule = (name: string): WebAssembly.Module => {
    const m = Object.hasOwn(modules, name) && KNOWN.has(name) ? modules[name] : undefined;
    if (!(m instanceof WebAssembly.Module)) throw new Error("core module not available");
    return m;
  };

  async function run(
    frame: Uint8Array,
    fwd: ChildFwd,
    opts: unknown,
  ): Promise<Outcome<Uint8Array>> {
    try {
      if (typeof opts !== "object" || opts === null)
        return failed("host-error", "bad call options");
      // Read once: a getter must not change between check and use.
      const { kind, maxTicks, heapBytes } = opts as Record<string, unknown>;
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
      const plugin: Imports = {};
      for (const [iface, fns] of Object.entries(pluginFunctions)) {
        plugin[`rest-act:plugin/${iface}`] = Object.fromEntries(
          fns.map((fn) => [
            fn,
            async (...args: unknown[]) => {
              if (!slot.call) throw new Error("no invocation is attached");
              return await slot.call.dispatchAsync(iface, fn, args);
            },
          ]),
        );
      }
      // The child holds no deadline of its own, so compose's trailing {remainingMs} is dropped here: the front computes
      // the child's remaining time from its own deadline when it serves compose.
      const forward: AsyncImports = {};
      for (const [iface, fns] of Object.entries(pluginFunctions)) {
        (forward as Imports)[iface] = Object.fromEntries(
          fns.map((fn) => [
            fn,
            (...a: unknown[]) => fwd.call(iface, fn, iface === "compose" ? a.slice(0, -1) : a),
          ]),
        );
      }
      const { end, captured: _captured, ...wasi } = stubs;
      let root: Awaited<ReturnType<ChildDeps["instantiate"]>>;
      try {
        root = await instantiate(getCoreModule, {
          ...wasi,
          "wasi:clocks/monotonic-clock": clock,
          ...plugin,
        } as Imports);
      } catch {
        return failed("host-error", "the runner could not be instantiated");
      }
      const logged: Promise<void>[] = [];
      const outcome = await runOnAsync(
        { inst: { invoke: (f: Uint8Array) => root.invoke(f), end }, slot },
        bytes,
        forward,
        Number.POSITIVE_INFINITY,
        (e) => {
          // Not returned: on workerd it is an RPC promise, and the sink's own result is never read. Kept here so the
          // lines can be waited for below; both handlers, as an RPC promise's then() throws without them.
          const r: unknown = fwd.log(e);
          if (r && typeof (r as PromiseLike<unknown>).then === "function")
            logged.push(
              new Promise<void>((res) => {
                (r as PromiseLike<unknown>).then(
                  () => res(),
                  () => res(),
                );
              }),
            );
        },
      );
      // A log call that is only sent is not yet received: without this the front can see the result first. The wait is
      // bounded by a timer that only limits how long the child waits for log acks; it decides no outcome, and guest code
      // cannot reach it. A log that never settles must not hold the call.
      if (logged.length > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.all(logged),
          new Promise<void>((res) => {
            timer = setTimeout(res, LOG_FLUSH_MS);
          }),
        ]);
        clearTimeout(timer);
      }
      return outcome;
    } catch {
      return failed("host-error", "the host failed during the call");
    }
  }
  return { run };
}

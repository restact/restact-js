// The Dynamic Workers wr child (ADR 0026 sections 1, 5 and 6; ADR 0015 section 4): runs one RUN or HTTP frame on a fresh
// instance of the JSPI build of the pinned wasm runner, and forwards its imports and logs to the executor. The runner
// reads no clock during a run, so there is no deadline poll: the front's fuel and cpuMs end a run. Runtime-neutral: no
// node: import and no top-level cloudflare: import. Ships as source strings through gen/workerd/wr-child.js.
import { wasmRunnerJspi } from "../../gen/integrity.js";
import { failed, isU8, runOnAsync, type Slot } from "../call.ts";
import { FRAME_HTTP, FRAME_RUN } from "../frame.ts";
import { createWasiStubs, withHost } from "../stubs.ts";
import { composeRefusal, WASM_CODES } from "../wasmCodes.ts";
import { FUEL_IMPORT } from "../wasmFrame.ts";
import { coreGetter } from "./cores.ts";
import { forwardLogs } from "./logs.ts";
import { wirePlugin } from "./wire.ts";

export type WrFwd = {
  call(iface: string, fn: string, args: unknown): Promise<unknown>;
  log(line: unknown): unknown;
};
type Imports = Record<string, Record<string, unknown>>;
export type WasmChildDeps = {
  /** The JSPI glue's instantiate. */
  instantiate(
    get: (name: string) => WebAssembly.Module,
    imports: Imports,
  ): Promise<{ invoke(frame: Uint8Array): Promise<Uint8Array> }>;
  /** Compiled, integrity-checked core modules keyed by file name: the last part of each wasmRunnerJspi key. */
  modules: Record<string, WebAssembly.Module>;
};

// A RUN or HTTP frame with no heap cap: a wasm verb's memory is in its header, and the cap bit is the js runner's.
function runFrame(frame: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (!isU8(frame) || frame.length < 7 || frame[0] !== 0x52 || frame[1] !== 0x41) return undefined;
  if (frame[2] !== FRAME_RUN && frame[2] !== FRAME_HTTP) return undefined;
  return new Uint8Array(frame);
}

export function createWasmChild({ instantiate, modules }: WasmChildDeps) {
  const getCoreModule = coreGetter(wasmRunnerJspi, modules, "wasm_runner_jspi");

  async function run(frame: Uint8Array, fwd: WrFwd, opts: unknown) {
    try {
      if (typeof opts !== "object" || opts === null)
        return failed("host-error", "bad call options");
      // Read once: a getter must not change between check and use.
      const { kind, log } = opts as Record<string, unknown>;
      if (kind !== "wr") return failed("host-error", "this child runs wasm verbs only");
      const bytes = runFrame(frame);
      if (!bytes) return failed("host-error", "the frame could not be used");

      // The call is attached by runOnAsync; every import and the log sink reach it through the slot.
      const slot: Slot = {};
      const stubs = createWasiStubs({
        onLog: (e) => slot.call?.log(e),
        raw: true,
        wanted: () => log !== false,
      });
      const { plugin, forward } = wirePlugin(slot, fwd);
      // compose goes through the call like any import, so its checks and the caller's authority apply; `lent` never
      // reaches the front (the core meters by the wall clock) and comes straight back as `back`.
      const fuel = {
        async compose(verb: string, input: Uint8Array, lent: bigint) {
          const invoke = (plugin["rest-act:plugin/compose"] as Record<string, unknown>).invoke as (
            v: string,
            i: Uint8Array,
          ) => Promise<{ tag: "ok"; val: Uint8Array }>;
          try {
            return { reply: await invoke(verb, input), back: lent };
          } catch (e) {
            return { reply: composeRefusal(e), back: lent };
          }
        },
        settle(_left: bigint): void {},
      };
      const { end, captured: _captured, ...wasi } = stubs;
      let root: Awaited<ReturnType<WasmChildDeps["instantiate"]>>;
      try {
        root = await instantiate(getCoreModule, {
          ...withHost(wasi, plugin),
          [FUEL_IMPORT]: fuel,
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
        WASM_CODES,
      );
      await logs.flush();
      return outcome;
    } catch {
      return failed("host-error", "the host failed during the call");
    }
  }
  return { run };
}

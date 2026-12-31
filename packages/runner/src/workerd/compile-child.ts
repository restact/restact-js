// The Dynamic Workers cc child (ADR 0026 sections 1 and 6; ADR 0015 section 5): runs one VALIDATE frame on a fresh instance
// of the pinned wasm compiler's sync build and returns the envelope bytes. The compiler imports WASI only, so it needs no
// JSPI build and never reaches the front; the front decodes the envelope and recomputes the artifact hash. Runtime-neutral:
// no node: import and no top-level cloudflare: import. Ships as source strings through gen/workerd/cc-child.js.
import { wasmCompiler } from "../../gen/integrity.js";
import { failed, isU8 } from "../call.ts";
import { FRAME_VALIDATE } from "../frame.ts";
import { createWasiStubs } from "../stubs.ts";
import { mapValidateTrap } from "../wasmCodes.ts";
import { coreGetter } from "./cores.ts";

type Imports = Record<string, Record<string, unknown>>;
export type CompileChildDeps = {
  /** The compiler glue's instantiate (the sync build). */
  instantiate(
    get: (name: string) => WebAssembly.Module,
    imports: Imports,
  ): Promise<{ invoke(frame: Uint8Array): Uint8Array }>;
  /** Compiled, integrity-checked core modules keyed by the bare name the glue asks for. */
  modules: Record<string, WebAssembly.Module>;
};

// A VALIDATE frame as encodeValidate builds it, and nothing else.
function validateFrame(frame: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (!isU8(frame) || frame.length < 7 || frame[0] !== 0x52 || frame[1] !== 0x41) return undefined;
  if (frame[2] !== FRAME_VALIDATE) return undefined;
  return new Uint8Array(frame);
}

export function createCompileChild({ instantiate, modules }: CompileChildDeps) {
  const getCoreModule = coreGetter(wasmCompiler, modules);

  async function run(frame: Uint8Array, _fwd: unknown, opts: unknown) {
    try {
      if (typeof opts !== "object" || opts === null)
        return failed("host-error", "bad call options");
      // Read once: a getter must not change between check and use.
      const { kind, recompile } = opts as Record<string, unknown>;
      if (kind !== "cc") return failed("host-error", "this child compiles wasm verbs only");
      const bytes = validateFrame(frame);
      if (!bytes) return failed("host-error", "the frame could not be used");

      // A fresh compiler instance per VALIDATE, never shared across callers (H4).
      const stubs = createWasiStubs({ capture: true });
      const { end: _end, captured, ...wasi } = stubs;
      try {
        const root = await instantiate(getCoreModule, wasi as Imports);
        // A copy: the envelope may be a view into the instance's memory.
        return { ok: true as const, value: root.invoke(bytes).slice() };
      } catch (e) {
        // The compiler's own refusal arrives as an err the glue throws with a payload.
        const p = (e as { payload?: { code?: unknown; message?: unknown } } | null)?.payload;
        if (typeof p?.code === "string" && typeof p.message === "string")
          return failed(p.code, p.message);
        return {
          ok: false as const,
          error: mapValidateTrap({ capture: captured(), recompile: recompile === true }),
        };
      }
    } catch {
      return failed("host-error", "the host failed during the call");
    }
  }
  return { run };
}

// The in-process driver's wasm-verb member (ADR 0015 section 2): VALIDATE through the pinned compiler build.
// No node: imports, so it loads on any runtime.
import { pin, wasmCompiler } from "../gen/integrity.js";
import { instantiate } from "../gen/wasm_compiler/wasm_compiler.js";
import { PayloadTooLargeError } from "./frame.ts";
import { compileModules, loadFailure, RunnerIntegrityError, type RunnerSource } from "./load.ts";
import type { Outcome, RunnerError } from "./runner.ts";
import { createWasiStubs } from "./stubs.ts";
import { decodeEnvelope, encodeValidate, VALIDATE_TRAP, WasmFrameError } from "./wasmFrame.ts";

export type Envelope = { artifactSha256: string; imports: string[]; artifact: Uint8Array };

const MiB = 1024 * 1024;
const fail = (code: string, message: string): { ok: false; error: RunnerError } => ({
  ok: false,
  error: { code, message, minted: true },
});

// H14: a trapped VALIDATE is classified by what the compiler wrote to stderr before it died.
export function mapValidateTrap(o: { capture: Uint8Array; recompile: boolean }): RunnerError {
  const text = new TextDecoder().decode(o.capture);
  const t =
    !o.recompile && VALIDATE_TRAP.markers.some((m) => text.includes(m))
      ? VALIDATE_TRAP.outOfMemory
      : VALIDATE_TRAP.other;
  return { code: t.code, message: t.message, minted: true };
}

export function createWasmVerbs(source: RunnerSource | undefined, isClosed: () => boolean) {
  const maxComponentBytes = 1 * MiB;
  let modules: Promise<Record<string, WebAssembly.Module>> | undefined;
  const load = () => {
    const p = compileModules(source, wasmCompiler);
    modules = p;
    // Tampered bytes never improve on retry and stay cached; any other failure is retried.
    p.catch((e) => {
      if (modules === p && !(e instanceof RunnerIntegrityError)) modules = undefined;
    });
    return p;
  };

  return {
    pin,
    maxComponentBytes,
    maxMemoryBytes: 32 * MiB,
    async compile(component: Uint8Array, o: { recompile: boolean }): Promise<Outcome<Envelope>> {
      if (isClosed()) return fail("unavailable", "the runner is closed");
      // The cap comes first: nothing over it is fetched or compiled (H12).
      let frame: Uint8Array;
      try {
        frame = encodeValidate(component, maxComponentBytes);
      } catch (e) {
        return e instanceof PayloadTooLargeError
          ? fail("payload-too-large", e.message)
          : fail("host-error", "the request could not be framed");
      }
      let mods: Record<string, WebAssembly.Module>;
      try {
        mods = await (modules ?? load());
      } catch (e) {
        const f = loadFailure(e);
        return fail(f.code, f.message);
      }
      // A fresh compiler instance per VALIDATE, never shared across callers (H4).
      const stubs = createWasiStubs({ capture: true });
      try {
        const root = await instantiate((name) => {
          const m = mods[`wasm_compiler/${name}`];
          if (!m) throw new Error(`missing core module ${name}`);
          return m;
        }, stubs as never); // jco's ImportObject keys carry @version suffixes it does not read
        const env = decodeEnvelope(root.invoke(frame));
        return {
          ok: true,
          value: { artifactSha256: env.hash, imports: env.imports, artifact: env.artifact.slice() },
        };
      } catch (e) {
        if (e instanceof WasmFrameError)
          return fail("internal", "the compiler returned a malformed envelope");
        // The compiler's own refusal arrives as an err the glue throws with a payload.
        const p = (e as { payload?: { code?: unknown; message?: unknown } } | null)?.payload;
        if (typeof p?.code === "string" && typeof p.message === "string")
          return fail(p.code, p.message);
        return {
          ok: false,
          error: mapValidateTrap({ capture: stubs.captured(), recompile: o.recompile }),
        };
      }
    },
  };
}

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
export type WasmVerbs = {
  readonly pin: string; // sha256 of the pair's SHA256SUMS
  readonly maxComponentBytes: number; // refused before VALIDATE
  readonly maxMemoryBytes: number; // the ceiling a verb's memory is clamped to
  compile(component: Uint8Array, opts: { recompile: boolean }): Promise<Outcome<Envelope>>;
};

const MiB = 1024 * 1024;
const fail = (code: string, message: string): { ok: false; error: RunnerError } => ({
  ok: false,
  error: { code, message, minted: true },
});

// H14: a trapped VALIDATE is classified by what the compiler wrote to stderr before it died.
export function mapValidateTrap(o: { capture: Uint8Array; recompile: boolean }): RunnerError {
  const text = new TextDecoder().decode(o.capture);
  const t = o.recompile
    ? VALIDATE_TRAP.recompile
    : VALIDATE_TRAP.markers.some((m) => text.includes(m))
      ? VALIDATE_TRAP.outOfMemory
      : VALIDATE_TRAP.other;
  return { code: t.code, message: t.message, minted: true };
}

type Stubs = ReturnType<typeof createWasiStubs>;

// `hook` sees each compile's stubs before the instance is built; tests use it to make the compiler's stderr
// receive a marker and trap. Nothing in the package passes one.
export function createWasmVerbs(
  source: RunnerSource | undefined,
  isClosed: () => boolean,
  hook?: (stubs: Stubs) => void,
): WasmVerbs {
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
  const closed = () => fail("unavailable", "the runner is closed");

  return {
    pin,
    maxComponentBytes,
    maxMemoryBytes: 32 * MiB,
    async compile(component, o) {
      if (isClosed()) return closed();
      // The cap comes first: nothing over it is fetched or compiled (H12).
      let frame: Uint8Array;
      try {
        frame = encodeValidate(component, maxComponentBytes);
      } catch (e) {
        return e instanceof PayloadTooLargeError
          ? fail("payload-too-large", e.message)
          : fail("host-error", "the request could not be framed");
      }
      // A Worker that bundles only the js runner's modules has no compiler: scripts keep working and a
      // deploy is refused as unavailable (ADR 0015 section 8).
      if (
        source &&
        "modules" in source &&
        !Object.keys(wasmCompiler).some((n) => Object.hasOwn(source.modules, n))
      ) {
        return fail("unavailable", "this host has no wasm compiler");
      }
      let mods: Record<string, WebAssembly.Module>;
      try {
        mods = await (modules ?? load());
      } catch (e) {
        const f = loadFailure(e);
        return fail(f.code, f.message);
      }
      if (isClosed()) return closed(); // a load finishing after close() is dropped
      // A fresh compiler instance per VALIDATE, never shared across callers (H4).
      const stubs = createWasiStubs({ capture: true });
      hook?.(stubs);
      try {
        const root = await instantiate((name) => {
          const m = mods[`wasm_compiler/${name}`];
          if (!m) throw new Error(`missing core module ${name}`);
          return m;
        }, stubs as never); // jco's ImportObject keys carry @version suffixes it does not read
        if (isClosed()) return closed();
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

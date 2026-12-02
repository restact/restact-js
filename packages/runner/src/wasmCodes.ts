// The wasm runtime's attested codes and the compiler's trap mapping, in a leaf so the Dynamic Workers children can ship
// them without wasm.ts, which imports both glues. No node: imports.
import type { RunnerError } from "./runner.ts";
import { VALIDATE_TRAP } from "./wasmFrame.ts";

// The runtime build mints these four (H7); a verb's own forgery of one is invalid-input, not minted.
export const WASM_CODES: ReadonlySet<string> = new Set([
  "cpu-budget",
  "memory-limit",
  "trap",
  "internal",
]);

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

// A compose failure as the fuel import's reply: only a refusal carrying its own payload is the verb's err; anything else
// is a host failure and rethrows so the run ends.
export function composeRefusal(e: unknown): { tag: "err"; val: { code: string; message: string } } {
  const p = Object.hasOwn(e ?? {}, "payload") ? (e as { payload: unknown }).payload : undefined;
  const { code, message } = (p ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code !== "string" || typeof message !== "string") throw e;
  return { tag: "err", val: { code, message } };
}

import type { WasmVerbDriver } from "../src/types.ts";

// Compile-time only (pnpm typecheck): a compile takes {recompile}. The directive sits on the property line, so
// only the excess `deadlineMs` key can satisfy it.
export function compileTakesOnlyRecompile(d: WasmVerbDriver): void {
  const component = new Uint8Array();
  void d.compile(component, { recompile: true });
  void d.compile(component, {
    recompile: true,
    // @ts-expect-error compile has no deadlineMs
    deadlineMs: 1 as never,
  });
}

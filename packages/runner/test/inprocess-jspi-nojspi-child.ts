// Runs createRunner in an engine with the JSPI constructors removed, so the no-JSPI selection is testable on a Node
// that has them. Argument: which to remove (suspending, promising or both). Prints one JSON line.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRunner } from "../src/index.ts";
import { ensureGen } from "./helpers.ts";

const W = WebAssembly as unknown as Record<string, unknown>;
const which = process.argv[2];
if (which === "suspending" || which === "both") delete W.Suspending;
if (which === "promising" || which === "both") delete W.promising;
const gen = ensureGen();
const wasm = { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };
const make = (o: Record<string, unknown>) =>
  createRunner({ wasm, ...o } as never) as unknown as Record<string, unknown>;

const tried = (o: Record<string, unknown>) => {
  try {
    const r = make(o);
    return { threw: false, asyncImports: r.asyncImports, preempts: r.preempts };
  } catch (e) {
    return { threw: true, message: String((e as Error).message) };
  }
};
console.log(
  JSON.stringify({
    removed: { suspending: typeof W.Suspending, promising: typeof W.promising },
    omitted: tried({}),
    forcedTrue: tried({ asyncImports: true }),
    forcedFalse: tried({ asyncImports: false }),
  }),
);

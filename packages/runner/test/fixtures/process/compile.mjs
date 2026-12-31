// Compiles the component on stdin with the runner a child compiles with (ADR 0024 slice 8, 8.F01), and prints one line.
import { readFileSync } from "node:fs";
import { createRunner, poolCap } from "../../../src/runner.ts";

// A pool's component cap, over the in-process runner's 1 MiB.
const gen = new URL("../../../gen/", import.meta.url);
const runner = createRunner({
  wasm: { bytes: async (name) => new Uint8Array(readFileSync(new URL(name, gen))) },
  asyncImports: false,
  [poolCap]: { component: 2 * 1024 * 1024 },
});
const r = await runner.wasmVerbs.compile(new Uint8Array(readFileSync(0)), {
  recompile: false,
});
const seen = r.ok ? { ok: true, bytes: r.value.artifact.length } : { ok: false, error: r.error };
process.stdout.write(`${JSON.stringify(seen)}\n`);

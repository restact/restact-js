// The wasmMaxMemoryBytes option (#193) on the in-process runner; the shared cases are in wasm-memory-option.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRunner } from "../src/index.ts";
import { ensureGen } from "./helpers.ts";
import type { WasmRunner } from "./wasm-contract.ts";
import { defineMemoryOption } from "./wasm-memory-option.ts";

const gen = ensureGen();
const wasm = { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };

defineMemoryOption(
  "runner",
  (o) => createRunner(Object.assign(o, { wasm }) as never) as unknown as WasmRunner,
  16 * 1024 * 1024,
);

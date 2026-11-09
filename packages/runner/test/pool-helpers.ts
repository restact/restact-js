// Types and the loader for the Node pool tests. The tests reach the real module through a cast so a
// missing export fails each test at runtime with a clear message, not `pnpm typecheck`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LogEntry, Outcome, RunnerSource } from "./contract.ts";
import { ensureGen } from "./helpers.ts";

// Same as Runner, except import functions may be async (the bridge awaits them on the main thread).
export type PoolImports = Record<string, Record<string, unknown> | undefined>;
export type Pool = {
  validate(source: string): Promise<Outcome<void>>;
  invoke(
    source: string,
    input: Uint8Array,
    opts: { deadlineMs: number; imports?: PoolImports },
  ): Promise<Outcome<Uint8Array>>;
  close(): Promise<void>;
};
export type PoolOpts = {
  size?: number;
  maxWorkers?: number;
  maxQueue?: number;
  onLog?: (e: LogEntry) => void;
  wasm?: RunnerSource;
};

export async function makePool(opts: PoolOpts = {}): Promise<Pool> {
  // A variable specifier keeps `pnpm typecheck` green while src/node does not exist yet.
  const path = "../src/node/index.ts";
  const ns = (await import(path)) as {
    createPool?: (o?: PoolOpts) => Pool;
  };
  assert.equal(typeof ns.createPool, "function", "src/node/index.ts must export createPool");
  const gen = ensureGen();
  const p = ns.createPool?.({
    wasm: { bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) },
    ...opts,
  });
  assert.ok(p);
  return p;
}

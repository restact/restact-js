import type { RunnerSource } from "../load.ts";
import { createRunner as createCoreRunner, type Runner } from "../runner.ts";
import type { LogEntry } from "../stubs.ts";
import { nodeSource } from "./source.ts";

export type { Pool, PoolImports, PoolOptions } from "./pool.ts";
export { createPool } from "./pool.ts";

// createRunner with fs-backed bytes as the default source, since the core's default fetch cannot read file: URLs on Node.
export const createRunner = (
  opts: { wasm?: RunnerSource; onLog?: (e: LogEntry) => void } = {},
): Runner => createCoreRunner({ ...opts, wasm: opts.wasm ?? nodeSource });

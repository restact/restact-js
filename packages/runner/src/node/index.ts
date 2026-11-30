import { createRunner as createCoreRunner, type Runner, type RunnerOptions } from "../runner.ts";
import { nodeSource } from "./source.ts";

export type { ExecutorCounts, ExecutorEvent, PoolEventKind } from "../events.ts";
export type { Pool, PoolImports, PoolOptions } from "./pool.ts";
export { createPool } from "./pool.ts";

// createRunner with fs-backed bytes as the default source, since the core's default fetch cannot read file: URLs on Node.
export const createRunner = (opts: RunnerOptions = {}): Runner =>
  createCoreRunner({ ...opts, wasm: opts.wasm ?? nodeSource });

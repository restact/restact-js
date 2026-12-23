import { createRunner as createCoreRunner, type Runner, type RunnerOptions } from "../runner.ts";
import { checkPackageFiles } from "./located.ts";
import { nodeSource } from "./source.ts";

export type { ExecutorCounts, ExecutorEvent, PoolEventKind } from "../events.ts";
export type { Pool, PoolImports, PoolOptions } from "./pool.ts";
export { createPool } from "./pool.ts";

// createRunner with fs-backed bytes as the default source, since the core's default fetch cannot read file: URLs on Node.
// It needs no worker, so only the wasm is checked, and only when the caller did not supply one.
export const createRunner = (opts: RunnerOptions = {}): Runner => {
  const wasm = opts.wasm;
  if (wasm === undefined) checkPackageFiles({ worker: false, wasm: true });
  return createCoreRunner({ ...opts, wasm: wasm ?? nodeSource });
};

// The ./process entry: the process pool, for Node on Linux. It adds one step before pool.ts, the check that the
// package's own files are beside its code, which has to come before anything is read from the host.
import type { ProcessPoolOptions } from "../../process/options.ts";
import { checkPackageFiles } from "../located.ts";
import { createProcessPool as create, type ProcessPool } from "./pool.ts";

export type { ExecutorCounts, ExecutorEvent, PoolEventKind } from "../../events.ts";
export type { OperatorLauncher, ProcessPoolOptions } from "../../process/options.ts";
export { ProcessPoolRefusedError, type Refusal, type RefusalCode } from "../../process/refusals.ts";
export type { ContainmentReport } from "../../process/report.ts";
export type { Precompile } from "../../process/shell.ts";
export type { LogEntry } from "../../stubs.ts";
export type { ProcessPool };

// The caller's object goes on untouched: a copy would turn an inherited opt-out into an own one.
export async function createProcessPool(options?: ProcessPoolOptions): Promise<ProcessPool> {
  checkPackageFiles({ worker: false, wasm: true, process: true });
  return create(options);
}

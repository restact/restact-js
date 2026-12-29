// The ./process entry: the process pool, for Node on Linux. It adds one step before pool.ts, the package check, which
// has to come before anything is read from the host.
import type { ProcessPoolOptions } from "../../process/options.ts";
import { checkProcessPackage } from "../package-check.ts";
import { createProcessPool as create } from "./pool.ts";
import type { ProcessPool } from "./types.ts";

export type { ExecutorCounts, ExecutorEvent, PoolEventKind } from "../../events.ts";
export type { OperatorLauncher, ProcessPoolOptions } from "../../process/options.ts";
export { ProcessPoolRefusedError, type Refusal, type RefusalCode } from "../../process/refusals.ts";
export type { ContainmentReport } from "../../process/report.ts";
export type { Precompile } from "../../process/shell.ts";
export type { LogEntry } from "../../stubs.ts";
export type { ProcessPool };

// The caller's object goes on untouched: a copy would turn an inherited opt-out into an own one.
export async function createProcessPool(options?: ProcessPoolOptions): Promise<ProcessPool> {
  checkProcessPackage();
  return create(options);
}

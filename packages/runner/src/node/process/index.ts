// The ./process entry: the process pool, for Node on Linux. It adds two checks before pool.ts, the runtime and then the
// package, which have to come before anything is read from the host.
import type { ProcessPoolOptions } from "../../process/options.ts";
import type { ContainmentReport } from "../../process/report.ts";
import { checkProcessPackage } from "../package-check.ts";
import { checkNodeRuntime } from "../runtime-check.ts";
import { startPool, createProcessPool as startProcessPool } from "./pool.ts";
import type { ProcessPool } from "./types.ts";

export type { ExecutorCounts, ExecutorEvent, PoolEventKind } from "../../events.ts";
export type { OperatorLauncher, ProcessPoolOptions } from "../../process/options.ts";
export { ProcessPoolRefusedError, type Refusal, type RefusalCode } from "../../process/refusals.ts";
export type { Precompile } from "../../process/shell.ts";
export type { LogEntry } from "../../stubs.ts";
export type { ContainmentReport, ProcessPool };

// The caller's object goes on untouched: a copy would turn an inherited opt-out into an own one. No await comes before
// the pool reads it, so a change the caller makes after the call does not reach the pool.
export async function createProcessPool(options?: ProcessPoolOptions): Promise<ProcessPool> {
  checkNodeRuntime();
  checkProcessPackage();
  return startProcessPool(options);
}

/** Run the startup proof without opening a pool. A later pool runs its own proof. */
export async function preflightProcessPool(
  options?: ProcessPoolOptions,
): Promise<ContainmentReport> {
  checkNodeRuntime();
  checkProcessPackage();
  return startPool(
    options === undefined ? {} : options,
    { extraReachTargets: [] },
    {},
    "preflight",
  );
}

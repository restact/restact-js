// The ./process entry: the process pool, for Node on Linux. It adds two checks before pool.ts, the runtime and then the
// package, which have to come before anything is read from the host.
import type { ProcessPoolOptions } from "../../process/options.ts";
import { refuse } from "../../process/refusals.ts";
import { checkProcessPackage } from "../package-check.ts";
import { createProcessPool as startProcessPool } from "./pool.ts";
import type { ProcessPool } from "./types.ts";

export type { ExecutorCounts, ExecutorEvent, PoolEventKind } from "../../events.ts";
export type { OperatorLauncher, ProcessPoolOptions } from "../../process/options.ts";
export { ProcessPoolRefusedError, type Refusal, type RefusalCode } from "../../process/refusals.ts";
export type { ContainmentReport } from "../../process/report.ts";
export type { Precompile } from "../../process/shell.ts";
export type { LogEntry } from "../../stubs.ts";
export type { ProcessPool };

// The global or the version: a host can delete the global where the runtime is still there, and replace `process`.
function otherRuntime(): string | undefined {
  const { process: host } = globalThis as { process?: { versions?: Record<string, unknown> } };
  return ["Bun", "Deno"].find(
    (name) => name in globalThis || host?.versions?.[name.toLowerCase()] !== undefined,
  );
}

// The caller's object goes on untouched: a copy would turn an inherited opt-out into an own one. No await comes before
// the pool reads it, so a change the caller makes after the call does not reach the pool.
export async function createProcessPool(options?: ProcessPoolOptions): Promise<ProcessPool> {
  // The containment proof was never run on Bun or Deno, so no option clears this.
  const runtime = otherRuntime();
  if (runtime !== undefined) throw refuse([{ code: "not-node", values: { runtime } }]);
  checkProcessPackage();
  return startProcessPool(options);
}

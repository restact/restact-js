// The ./process entry: the process pool, for Node on Linux. It adds two checks before pool.ts, the runtime and then the
// package, which have to come before anything is read from the host. pool.ts is loaded after them: Deno cannot load it.
import type { ProcessPoolOptions } from "../../process/options.ts";
import { refuse } from "../../process/refusals.ts";
import { checkProcessPackage } from "../package-check.ts";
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
  // The containment proof was never run on Bun or Deno, so no option clears this.
  const runtime = ["Bun", "Deno"].find((name) => name in globalThis);
  if (runtime !== undefined) throw refuse([{ code: "not-node", values: { runtime } }]);
  checkProcessPackage();
  const pool = await import("./pool.ts");
  return pool.createProcessPool(options);
}

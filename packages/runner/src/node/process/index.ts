// The ./process entry: the process pool, for Node on Linux. It adds one step before pool.ts, the check that the
// package's own files are beside its code and that the package is this one, which has to come before anything is read from
// the host.
import { fileURLToPath } from "node:url";
import { own } from "../../own.ts";
import type { ProcessPoolOptions } from "../../process/options.ts";
import { bundlerError, checkPackageFiles } from "../located.ts";
import { createProcessPool as create } from "./pool.ts";
import { readBounded } from "./readings.ts";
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
  checkPackageFiles({ worker: false, wasm: true, process: true });
  checkPackageName();
  return create(options);
}

// A child may read the whole package root, so an application's directory that holds copies of these files must not pass
// for it. The read is bounded, and every failure to read or parse refuses.
function checkPackageName(): void {
  const manifest = fileURLToPath(new URL("../../../package.json", import.meta.url));
  let name: unknown;
  try {
    name = own(JSON.parse(readBounded(manifest)) as object, "name");
  } catch {
    name = undefined;
  }
  if (name !== "@restact/runner")
    throw bundlerError(`${manifest} is not the package.json of @restact/runner`);
}

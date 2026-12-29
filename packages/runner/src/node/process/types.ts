// The pool's public type, apart from pool.ts so that the ./process declarations do not reach what only tests pass in.
import type { ExecutorCounts } from "../../events.ts";
import type { MAX_OUTPUT_BYTES } from "../../process/frames.ts";
import type { ContainmentReport } from "../../process/report.ts";
import type { Pool, PoolWasmVerbs } from "../pool.ts";

export type ProcessPool = Readonly<{
  containment: ContainmentReport;
  memoryLimitBytes: number;
  maxOutputBytes: typeof MAX_OUTPUT_BYTES;
  validate: Pool["validate"];
  invoke: Pool["invoke"];
  wasmVerbs: PoolWasmVerbs;
  readonly executors: ExecutorCounts;
  httpFrames: true;
  heapCap: true;
  asyncImports: true;
  preempts: true;
  composes: true;
  close(): Promise<void>;
}>;

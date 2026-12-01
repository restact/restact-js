// Types and the loader for the Node pool tests.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPool } from "../src/node/index.ts";
import type { LogEntry, Outcome, RunnerSource } from "./contract.ts";
import { ensureGen } from "./helpers.ts";

// Same as Runner, except import functions may be async (the bridge awaits them on the main thread).
export type PoolImports = Record<string, Record<string, unknown> | undefined>;
export type Pool = {
  validate(source: string): Promise<Outcome<void>>;
  invoke(
    source: string,
    input: Uint8Array,
    opts: {
      deadlineMs: number;
      imports?: PoolImports;
      onLog?: (e: LogEntry) => void;
      http?: boolean;
      correlationId?: string; // ADR 0023 section 5
    },
  ): Promise<Outcome<Uint8Array>>;
  readonly executors: { live: number; spare: number; lost: number; backingOff: number };
  readonly asyncImports: true; // #20: the pool awaits promise-returning imports
  readonly httpFrames: true;
  close(): Promise<void>;
};
// The operator event (ADR 0023 section 5), as the tests read it.
export type PoolEvent = {
  readonly kind: string;
  readonly slot: number | null;
  readonly correlationId: string | null;
  readonly classification: string;
  readonly security: boolean;
  readonly dropped: number;
  readonly fix?: string;
  readonly untrustedHead?: string;
};
export type PoolOpts = {
  size?: number;
  maxWorkers?: number;
  maxQueue?: number;
  maxQueuedBytes?: number; // ADR 0023 section 8
  onLog?: (e: LogEntry) => void;
  wasm?: RunnerSource;
  onEvent?: (e: PoolEvent) => void;
  // Internal seam, not in the public PoolOptions: the first worker exits on its first call.
  __crashFirstWorker?: boolean;
  // Internal seams: the first bridge reply reaches its worker late, and the first reply is delivered twice.
  __lateNotify?: boolean;
  __extraReply?: boolean;
  // Internal seam: the validate (compile) limit in ms, so a timeout test need not wait the real 10 s.
  __validateMs?: number;
};

export async function makePool(opts: PoolOpts = {}): Promise<Pool> {
  const gen = ensureGen();
  return createPool({
    wasm: { bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) },
    ...opts,
  });
}

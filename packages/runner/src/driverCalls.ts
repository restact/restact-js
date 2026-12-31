import type { Outcome } from "./runner.ts";
import type { LogEntry } from "./stubs.ts";

export type ValidateOpts = { signal?: AbortSignal; correlationId?: string; tree?: unknown };

export type Compiled = {
  artifactSha256: string;
  imports: string[];
  functions: string[];
  artifact: Uint8Array;
};
export type CallOpts = {
  deadlineMs: number;
  signal?: AbortSignal;
  imports?: unknown;
  onLog?: (e: LogEntry) => unknown;
  heapBytes?: number;
  correlationId?: string;
  tree?: unknown;
  http?: boolean;
};
type WasmCallOpts = CallOpts & { expectedSha256: string; fuel: number; memoryBytes: number };

export type DriverCalls = {
  validate(source: string, opts?: ValidateOpts): Promise<Outcome<void>>;
  invoke(source: string, input: Uint8Array, opts: CallOpts): Promise<Outcome<Uint8Array>>;
};

export type WasmCalls = {
  compile(
    component: Uint8Array,
    opts: ValidateOpts & { recompile: boolean },
  ): Promise<Outcome<Compiled>>;
  invoke(artifact: Uint8Array, input: Uint8Array, opts: WasmCallOpts): Promise<Outcome<Uint8Array>>;
};

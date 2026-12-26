// The forwarding pool the front calls (ADR 0042 section 10). Types only: the external driver and a local process pool
// both implement it, and nothing here runs.
import type { ExecutorEvent } from "../events.ts";
import type { Forwarder, Forwarding, UnavailableReason } from "../forwarding.ts";
import type { RunnerError } from "../runner.ts";
import type { Envelope } from "../wasm.ts";
import type { Tree } from "../workerd/slots.ts";
import type { Containment } from "./wire.ts";

export type { Forwarder, Forwarding, UnavailableReason };
export type PoolOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: RunnerError & { reason?: UnavailableReason } };
export type ForwardedCall = {
  signal: AbortSignal;
  heapBytes?: number;
  tree?: Tree;
  correlationId?: string;
  http?: boolean;
  forwarding: Forwarding;
};
export type ForwardingPool = {
  readonly containment: Containment;
  readonly memoryLimitBytes: number;
  readonly maxOutputBytes: number;
  // The pool's own checked values; the server's connection floor comes from them.
  readonly maxProcesses: number;
  readonly maxQueue: number;
  invoke(
    source: string,
    input: Uint8Array,
    o: ForwardedCall & { deadlineMs: number },
  ): Promise<PoolOutcome<Uint8Array>>;
  validate(source: string, o: ForwardedCall): Promise<PoolOutcome<void>>;
  readonly wasmVerbs: {
    readonly maxComponentBytes: number;
    readonly maxMemoryBytes: number;
    compile(
      component: Uint8Array,
      o: ForwardedCall & { recompile: boolean },
    ): Promise<PoolOutcome<Envelope>>;
    invoke(
      artifact: Uint8Array,
      input: Uint8Array,
      o: ForwardedCall & {
        deadlineMs: number;
        expectedSha256: string;
        fuel: number;
        memoryBytes: number;
      },
    ): Promise<PoolOutcome<Uint8Array>>;
  };
  close(): Promise<void>;
};
export type StartForwardingPool = (
  options: unknown,
  internal: {
    extraReachTargets: readonly string[];
    onEvent?: (e: ExecutorEvent) => unknown; // the server's sink for the pool's events
  },
) => Promise<ForwardingPool>;

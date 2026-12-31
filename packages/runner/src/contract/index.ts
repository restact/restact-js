// The driver contract suite (ADR 0023 sections 1 and 2). A host runs it against its own driver:
//
//   const report = await runContract(() => createPool(), { makeGated, queuedLimitMs: 45_000 });
//   for (const line of report.lines) console.log(line);
//   if (!report.ok) process.exit(1);
//
// `makeGated` is needed for the four cold checks; the package README shows one for `createPool`.
//
// Black-box and framework-free, so it imports nothing from node: and loads on any runtime that runs the driver. The
// types below are structural and import nothing, which keeps this entry from pulling the runner into a host that only
// wants the suite.
import { concurrencyOf, contractChecks, queuedLimitOf } from "./checks.ts";

export {
  type ContractFault,
  type FaultCheck,
  faultChecks,
  type MakeFaulty,
  notApplicable,
  runFaultChecks,
} from "./faults.ts";
export { contractChecks };

export type ContractError = { code: string; message: string; minted: boolean };
export type ContractOutcome<T> = { ok: true; value: T } | { ok: false; error: ContractError };
export type ContractLogEntry = {
  stream: "log" | "stderr";
  level?: string;
  line: string;
  truncated: boolean;
};
export type ContractCall = {
  deadlineMs: number;
  imports?: {
    compose?: {
      invoke?(
        verb: string,
        input: Uint8Array,
        call: { remainingMs: number; signal?: AbortSignal },
      ): Uint8Array | Promise<Uint8Array>;
    };
  };
  onLog?: (e: ContractLogEntry) => void;
  signal?: AbortSignal;
};
export type ContractWasmCall = ContractCall & {
  expectedSha256: string;
  fuel: number;
  memoryBytes: number;
};
export type ContractEnvelope = {
  artifactSha256: string;
  imports: string[];
  functions: string[];
  artifact: Uint8Array;
};
export type ContractWasm = {
  readonly maxMemoryBytes: number;
  compile(
    component: Uint8Array,
    opts: { recompile: boolean; signal?: AbortSignal },
  ): Promise<ContractOutcome<ContractEnvelope>>;
  invoke(
    artifact: Uint8Array,
    input: Uint8Array,
    opts: ContractWasmCall,
  ): Promise<ContractOutcome<Uint8Array>>;
};
export type ContractDriver = {
  readonly preempts?: boolean;
  readonly asyncImports?: boolean;
  validate(source: string, opts?: { signal?: AbortSignal }): Promise<ContractOutcome<void>>;
  invoke(
    source: string,
    input: Uint8Array,
    opts: ContractCall,
  ): Promise<ContractOutcome<Uint8Array>>;
  readonly wasmVerbs?: ContractWasm;
  close(): Promise<void>;
};
/** Called once per check, so every check meets a fresh driver. */
export type MakeDriver = () => ContractDriver | Promise<ContractDriver>;
export type ContractOptions = {
  /** How many calls the driver runs at once: an integer from 1 to 9. Default 2, the pools' size. */
  concurrency?: number;
  /** Run the two checks that wait out queuedLimitMs. Default true. */
  slow?: boolean;
  /**
   * How long the driver lets a validate or compile that waits for an executor go on before it ends as a timeout: an
   * integer from 5500 to 300000. Default 10000. createPool's is 45000.
   */
  queuedLimitMs?: number;
  /**
   * Builds a driver whose every runner and build fetch awaits gate, so a call can be aborted on a cold load. The four
   * cold signal checks need it and are skipped without it. The suite opens the gate when the check ends.
   */
  makeGated?: (gate: Promise<void>) => ContractDriver | Promise<ContractDriver>;
};
export type ContractCheck = {
  readonly id: string;
  readonly promises: readonly (1 | 2 | 3 | 4 | 5)[];
  readonly rule: string;
  readonly title: string;
  run(make: MakeDriver, opts?: ContractOptions): Promise<CheckResult>;
};
export type CheckResult = {
  readonly id: string;
  readonly status: "pass" | "fail" | "not-applicable" | "skipped";
  readonly message: string;
  readonly ms: number;
};
export type ContractReport = {
  /** No check failed or was skipped, and at least one passed. */
  readonly ok: boolean;
  readonly results: readonly CheckResult[];
  readonly lines: readonly string[];
};

/** Runs every check in list order, each against its own driver. Rejects only for a bad option. */
export async function runContract(
  make: MakeDriver,
  opts?: ContractOptions,
): Promise<ContractReport> {
  const c = concurrencyOf(opts?.concurrency);
  if (typeof c === "string") throw new RangeError(c);
  const q = queuedLimitOf(opts?.queuedLimitMs);
  if (typeof q === "string") throw new RangeError(q);
  const results: CheckResult[] = [];
  for (const check of contractChecks) results.push(await check.run(make, opts));
  return {
    ok:
      results.some((r) => r.status === "pass") &&
      results.every((r) => r.status === "pass" || r.status === "not-applicable"),
    results,
    lines: results.map((r) => r.message),
  };
}

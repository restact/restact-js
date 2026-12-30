// The call checks both pools share (ADR 0023 section 1): what a call is asked before anything is queued, loaded or
// spawned. A bad call resolves as an outcome and never throws. Pure, so it loads on every runtime.
import { heapCapToSend, MAX_INPUT_BYTES, MAX_SOURCE_BYTES } from "./frame.ts";
import { aborted, checkCallOptions, failed, frameFailure, isU8, type Outcome } from "./runner.ts";
import type { SchedulerImports, SchedulerJob, WasmJob } from "./scheduler.ts";
import { isAborted, notSignal } from "./signal.ts";
import type { LogEntry } from "./stubs.ts";
import { badTree, parseTree, readOptions, type Tree } from "./tree.ts";
import { checkRun, checkValidate } from "./wasmFrame.ts";

export const VALIDATE_MS = 10_000; // the run of a validate or a compile, from the moment it is on an executor that is up
export const VALIDATE_CEILING_MS = 45_000; // the same call from submit: the cold load, the queue, a start and the run
export const MAX_TIMER_MS = 2_147_483_647; // setTimeout treats a longer delay as 1 ms; a longer deadline ends here
const utf8 = new TextEncoder();
const CORRELATION = /^[\x21-\x7e]{1,128}$/;

// A bad id resolves host-error before anything runs, as a bad signal does.
const badCorrelation = (id: unknown) =>
  id === undefined || (typeof id === "string" && CORRELATION.test(id))
    ? undefined
    : failed("host-error", "correlationId must be 1 to 128 printable ASCII characters");

// What a check answers: the outcome that ends the call, or the values it read (each option is read once).
type Verdict<T> = { fail: Outcome<never>; v?: undefined } | { fail?: undefined; v: T };
const stop = (fail: Outcome<never>): { fail: Outcome<never> } => ({ fail });

// The caps every call meets before any load, queue or spawn. A UTF-16 unit is at least one UTF-8 byte, and at most three.
// n is the input's length, read once by the caller. The heap cap is checked after the size caps, as in process.
export function checkCaps(
  n: number | undefined,
  source: unknown,
  heapBytes: number | undefined,
): Verdict<{ heapBytes: number | undefined }> {
  if (n !== undefined && n > MAX_INPUT_BYTES)
    return stop(failed("payload-too-large", "input exceeds the input cap"));
  if (
    typeof source === "string" &&
    (source.length > MAX_SOURCE_BYTES ||
      (source.length * 3 > MAX_SOURCE_BYTES && utf8.encode(source).length > MAX_SOURCE_BYTES))
  )
    return stop(failed("payload-too-large", "script exceeds the source cap"));
  try {
    return { v: { heapBytes: heapCapToSend(heapBytes) } };
  } catch (e) {
    return stop(frameFailure(e));
  }
}

type CallOpts = Record<string, unknown> | undefined;
type ValidateOpts = { signal?: AbortSignal; correlationId?: string; tree?: unknown };

type ValidateCall = {
  signal: AbortSignal | undefined;
  correlationId: string | undefined;
  tree: Tree | undefined;
};

export function checkValidateCall(o: ValidateOpts | undefined): Verdict<ValidateCall> {
  const read = readOptions<ValidateOpts, keyof ValidateOpts>(
    o ?? {},
    "signal",
    "correlationId",
    "tree",
  );
  const { signal, correlationId } = read;
  const tree = parseTree(read.tree);
  if (notSignal(signal)) return stop(failed("host-error", "signal must be an AbortSignal"));
  const bad = badCorrelation(correlationId);
  if (bad) return stop(bad);
  if (tree === null) return stop(badTree());
  return { v: { signal, correlationId, tree } };
}

type InvokeCall = {
  ms: number;
  imports: SchedulerImports | undefined;
  onLog: ((e: LogEntry) => void) | undefined;
  http: boolean;
  signal: AbortSignal | undefined;
  correlationId: string | undefined;
  tree: Tree | undefined;
  heapBytes: number | undefined;
};

export function checkInvokeCall(input: unknown, o: CallOpts | undefined): Verdict<InvokeCall> {
  const read = readOptions(
    (o ?? {}) as Partial<Omit<InvokeCall, "ms" | "http" | "tree">> & {
      deadlineMs: number;
      http?: unknown;
      tree?: unknown;
    },
    "deadlineMs",
    "imports",
    "onLog",
    "http",
    "signal",
    "correlationId",
    "tree",
    "heapBytes",
  );
  // heapBytes is checked with the size caps, as in process.
  const { deadlineMs: ms, imports, onLog, signal, correlationId, heapBytes } = read;
  const http = read.http === true;
  const tree = parseTree(read.tree);
  const badCall = checkCallOptions(input as Uint8Array, ms, onLog, signal);
  if (badCall) return stop(badCall);
  const bad = badCorrelation(correlationId);
  if (bad) return stop(bad);
  if (tree === null) return stop(badTree());
  return { v: { ms, imports, onLog, http, signal, correlationId, tree, heapBytes } };
}

type CompileCall = ValidateCall & { recompile: boolean | undefined };

export function checkCompileCall(
  component: Uint8Array,
  o: unknown,
  maxComponentBytes: number,
): Verdict<CompileCall> {
  if (typeof o !== "object" || o === null)
    return stop(failed("host-error", "compile needs an options object"));
  const r = readOptions(
    o as ValidateOpts & { recompile?: boolean },
    "signal",
    "correlationId",
    "recompile",
    "tree",
  );
  const { signal, correlationId, recompile } = r;
  if (notSignal(signal)) return stop(failed("host-error", "signal must be an AbortSignal"));
  const bad = badCorrelation(correlationId);
  if (bad) return stop(bad);
  const tree = parseTree(r.tree);
  if (tree === null) return stop(badTree());
  if (isAborted(signal)) return stop(aborted()); // before any work, as in process (#240)
  // The cap comes first: nothing over it is fetched or compiled (H12).
  try {
    checkValidate(component, maxComponentBytes);
  } catch (e) {
    return stop(frameFailure(e));
  }
  return { v: { signal, correlationId, recompile, tree } };
}

type WasmInvokeCall = {
  ms: number;
  onLog: InvokeCall["onLog"];
  imports: SchedulerImports | undefined;
  expectedSha256: string;
  fuel: number;
  memoryBytes: number;
  http: boolean;
  signal: AbortSignal | undefined;
  correlationId: string | undefined;
  tree: Tree | undefined;
};

// Throws when o is not an object; the caller's catch turns that into host-error.
export function checkWasmInvokeCall(
  artifact: unknown,
  input: unknown,
  o: Record<string, unknown>,
): Verdict<WasmInvokeCall> {
  const {
    deadlineMs: ms,
    onLog,
    imports,
    expectedSha256,
    fuel,
    memoryBytes,
    http,
    signal,
    correlationId,
    tree: treeIn,
  } = readOptions(
    o as {
      deadlineMs: number;
      onLog?: InvokeCall["onLog"];
      imports?: SchedulerImports;
      expectedSha256: string;
      fuel: number;
      memoryBytes: number;
      http?: unknown;
      signal?: AbortSignal;
      correlationId?: string;
      tree?: unknown;
    },
    "deadlineMs",
    "onLog",
    "imports",
    "expectedSha256",
    "fuel",
    "memoryBytes",
    "http",
    "signal",
    "correlationId",
    "tree",
  );
  const tree = parseTree(treeIn);
  const badCall = checkCallOptions(input as Uint8Array, ms, onLog, signal);
  if (badCall) return stop(badCall);
  const bad = badCorrelation(correlationId);
  if (bad) return stop(bad);
  if (tree === null) return stop(badTree());
  if (isAborted(signal)) return stop(aborted()); // before any work, as in process (#240)
  if (!isU8(artifact)) return stop(failed("host-error", "the artifact must be a Uint8Array"));
  // The header is checked before anything loads: a refused one fetches no module (H11).
  try {
    checkRun({ hash: expectedSha256, fuel, memory: memoryBytes });
  } catch (e) {
    return stop(frameFailure(e));
  }
  return {
    v: {
      ms,
      onLog,
      imports,
      expectedSha256,
      fuel,
      memoryBytes,
      http: http === true,
      signal,
      correlationId,
      tree,
    },
  };
}

// Keep caller views out of the metadata captured during a cold load. Each pool reserves
// capacity before copying input and Wasm bytes, then attaches the copies at hand-over.
export type PoolJob = Omit<SchedulerJob, symbol | "input" | "reservation" | "bytes" | "wasm"> & {
  wasm?: Omit<WasmJob, "mods" | "bytes">;
};

export function validateJob(source: string, call: ValidateCall): PoolJob {
  // Give absent fields own values too, so inherited options cannot reach either pool.
  return {
    kind: "validate",
    source,
    ...call,
    deadlineMs: VALIDATE_CEILING_MS,
    runMs: VALIDATE_MS,
    imports: undefined,
    onLog: undefined,
    http: undefined,
    heapBytes: undefined,
    wasm: undefined,
  };
}

function runJob(source: string, call: InvokeCall | WasmInvokeCall): PoolJob {
  const { ms, imports, onLog, http, signal, correlationId, tree } = call;
  return {
    kind: "run",
    source,
    deadlineMs: ms,
    imports,
    onLog,
    http,
    signal,
    correlationId,
    tree,
    runMs: undefined,
    heapBytes: undefined,
    wasm: undefined,
  };
}

export function invokeJob(source: string, call: InvokeCall): PoolJob {
  return { ...runJob(source, call), heapBytes: call.heapBytes };
}

export function compileJob(call: CompileCall, cap: number, runMs: number): PoolJob {
  const { recompile, ...common } = call;
  return {
    ...validateJob("", common),
    runMs,
    http: false,
    wasm: { op: "compile", cap, recompile },
  };
}

export function wasmInvokeJob(call: WasmInvokeCall, cap: number): PoolJob {
  const { expectedSha256, fuel, memoryBytes } = call;
  return {
    ...runJob("", call),
    wasm: { op: "run", cap, call: { expectedSha256, fuel, memoryBytes } },
  };
}

// What a runner executor does with one job and with each frame it writes (ADR 0024 sections 2 and 3). The pool worker and
// the process child both call it, so a job runs the same way on either. No node: import, so it loads on any runtime.
import type { Expect } from "../dispatch.ts";
import type { Imports, Outcome, Runner } from "../runner.ts";
import { cutRaw, type LogEntry } from "../stubs.ts";
import type { WasmVerbs } from "../wasm.ts";
import { encodeCall, encodeDone, encodeLog, OVER_CAP_TEXT } from "./frames.ts";

// Data past the channel's caps is a limit the verb hit (section 3); a value that does not fit its wire type is the
// executor's own fault.
export function failureOutcome(why: "over-cap" | "type"): Outcome<never> {
  if (why === "over-cap") {
    return { ok: false, error: { code: "memory-limit", message: OVER_CAP_TEXT, minted: true } };
  }
  return {
    ok: false,
    error: { code: "host-error", message: "a value did not fit the channel's types", minted: true },
  };
}

// The done frame for an outcome. A result that cannot be framed is sent as its failure, which always fits.
export function doneFrameFor(outcome: Outcome<unknown>, expect: Expect): Uint8Array {
  const e = encodeDone(outcome, expect);
  if (e.ok) return e.bytes;
  const f = encodeDone(failureOutcome(e.why), "none");
  if (!f.ok) throw new Error("restact: internal error: a failure outcome does not fit a frame");
  return f.bytes;
}

// A call frame, or the outcome that ends the job when the call cannot be framed. The caller unwinds the guest and
// replaces the job's outcome with it before done.
export function callFrameFor(
  id: number,
  iface: string,
  fn: string,
  args: readonly unknown[],
): { ok: true; bytes: Uint8Array } | { ok: false; outcome: Outcome<never> } {
  const e = encodeCall(id, iface, fn, args);
  return e.ok ? { ok: true, bytes: e.bytes } : { ok: false, outcome: failureOutcome(e.why) };
}

// A raw log line, cut as the thread path cuts it so that a line as long as a component's memory still fits a frame.
export function logFrameFor(e: LogEntry): Uint8Array | undefined {
  const level = Object.hasOwn(e, "level") ? e.level : undefined;
  const f = encodeLog({ stream: e.stream, level, line: cutRaw(e.line).line });
  return f.ok ? f.bytes : undefined;
}

export type JobSpec = {
  kind: "run" | "validate";
  source: string;
  input?: Uint8Array;
  http?: boolean;
  heapBytes?: number;
  ms: number;
  wasm?: {
    op: "compile" | "run";
    bytes: Uint8Array;
    recompile?: boolean;
    call?: { expectedSha256: string; fuel: number; memoryBytes: number };
  };
};

// The shape of a job's result on the wire.
export function expectOf(job: JobSpec): Expect {
  if (job.wasm) return job.wasm.op === "compile" ? "envelope" : "bytes";
  return job.kind === "run" ? "bytes" : "none";
}

// Runs the job on the runner (a script) or on the verbs (a wasm job). The verbs are made only for a wasm job.
export async function dispatchJob(
  job: JobSpec,
  d: {
    runner: () => Runner;
    verbs: () => WasmVerbs;
    imports: Imports;
    onLog: ((e: LogEntry) => void) | undefined;
  },
): Promise<Outcome<unknown>> {
  const w = job.wasm;
  if (w) {
    const v = d.verbs();
    if (w.op === "compile") return await v.compile(w.bytes, { recompile: w.recompile === true });
    return await v.invoke(w.bytes, job.input as Uint8Array, {
      ...(w.call as NonNullable<typeof w.call>),
      deadlineMs: job.ms,
      imports: d.imports,
      onLog: d.onLog,
      http: job.http === true,
    });
  }
  const runner = d.runner();
  if (job.kind === "run") {
    return await runner.invoke(job.source, job.input as Uint8Array, {
      deadlineMs: job.ms,
      imports: d.imports,
      onLog: d.onLog,
      http: job.http,
      heapBytes: job.heapBytes,
    });
  }
  return await runner.validate(job.source);
}

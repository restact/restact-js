// Scrubbed end reasons and refusal causes for a hosted test run (ADR 0026 sections 9 and 10; #621, #622). Everything here
// is a fixed word or a bounded number, so a record can be printed without a tenant's text, a binding's name or an id.
// The executor classifies a child's rejection with classifyEnd; the front reads what comes back with the read* functions,
// because the executor's answer is hostile input. No node: and no cloudflare: import.

export type ChildKind = "js" | "wr" | "cc";

export const END_CATEGORIES = [
  "cpu-limit",
  "startup-limit",
  "memory-limit",
  "wall-time",
  "exception",
  "other",
] as const;
/**
 * The category of a child's end.
 *
 * @experimental Part of the `diagnostics` record, whose shape may change in any release.
 */
export type EndCategory = (typeof END_CATEGORIES)[number];

// One fixed sentence per category: the platform's own wording is never copied.
const END_DETAIL: Record<EndCategory, string> = {
  "cpu-limit": "the platform ended the child at its CPU limit",
  "startup-limit": "the platform ended the child at its startup limit",
  "memory-limit": "the platform ended the child at its memory limit",
  "wall-time": "the platform ended the child at a wall-time limit",
  exception: "the child's run rejected with an error the front does not recognise",
  other: "the child's run rejected with something that is not an error",
};

const ERROR_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
]);
const MAX_TEXT_CHARS = 10_000;
const MAX_WALL_MS = 3_600_000;

/**
 * Why a child's run rejected, with nothing of the error's own text.
 *
 * @experimental Part of the `diagnostics` record, whose shape may change in any release.
 */
export type ChildEnd = {
  readonly category: EndCategory;
  readonly detail: string;
  /** The error's name when it is one of the language's own, else absent. */
  readonly errorName?: string;
  /** The platform's flags on an RPC error, when it set them. */
  readonly overloaded?: boolean;
  readonly retryable?: boolean;
  /** The length of the error's message, so a text the vocabulary missed still shows that it existed. */
  readonly textChars: number;
};

/**
 * What the executor measured around one child run: its wall time, and whether this executor object first used the id.
 *
 * @experimental Part of the `diagnostics` record, whose shape may change in any release.
 */
export type ChildTiming = { readonly wallMs: number; readonly cold: boolean };

// In match order: a message that names two is the earlier one.
const REJECTION_CATEGORIES = [
  "memory-limit",
  "cpu-limit",
  "code-updated",
  "overloaded",
  "wall-time",
  "connection-lost",
  "reset",
  "exception",
  "other",
] as const;
type RejectionCategory = (typeof REJECTION_CATEGORIES)[number];

const REJECTION_FLAGS = ["remote", "retryable", "overloaded", "durableObjectReset"] as const;

// A match says what the text or a flag names, not what happened, so no sentence claims a cause.
const REJECTION_DETAIL: Record<RejectionCategory, string> = {
  "memory-limit": "the run call rejected with an error that names memory",
  "cpu-limit": "the run call rejected with an error that names CPU",
  "code-updated": "the run call rejected with an error that names a code update",
  overloaded: "the run call rejected with an error that names an overload",
  "wall-time": "the run call rejected with an error that names a time limit",
  "connection-lost": "the run call rejected with an error that names a connection or a disconnect",
  reset: "the run call rejected with an error that names a reset or a broken object",
  exception: "the run call rejected with an error the front does not recognise",
  other: "the run call rejected with something that is not an error",
};

/**
 * Why the front's run call to the executor rejected, with nothing of the error's own text.
 *
 * @experimental Part of the `diagnostics` record, whose shape may change in any release.
 */
export type RunRejection = {
  readonly category: RejectionCategory;
  readonly detail: string;
  /** The error's name when it is one of the language's own, else absent. */
  readonly errorName?: string;
  /** The platform's flags on an RPC error, when it set them. */
  readonly remote?: boolean;
  readonly retryable?: boolean;
  readonly overloaded?: boolean;
  readonly durableObjectReset?: boolean;
  /** The length of the error's message. */
  readonly textChars: number;
};

export const RUN_REFUSALS = [
  "released",
  "quarantine-cap",
  "backing-off",
  "bad-kind",
  "bad-cpu",
  "bad-token",
  "duplicate-token",
  "bad-frame",
  "frame-too-big",
  "queue-full",
  "byte-cap",
  "cancelled",
  "child-start-failed",
  "bundle-refused",
] as const;
/**
 * The executor's own reason for an unavailable run: nothing ran.
 *
 * @experimental Part of the `diagnostics` record, whose shape may change in any release.
 */
export type RunRefusal = (typeof RUN_REFUSALS)[number];

export const ADMIT_REASONS = ["queue-full", "aborted"] as const;
export type AdmitReason = (typeof ADMIT_REASONS)[number];

/**
 * Where a call ended, as a fixed word.
 *
 * @experimental Part of the `diagnostics` record, whose shape may change in any release.
 */
export type CallCause =
  | "answered"
  | "child-ended"
  | "run-rejected"
  | "executor-refused"
  | "all-backing-off"
  | "queued-backoff"
  | "admit-unavailable"
  | "admit-queue-full"
  | "admit-aborted"
  | "admit-wire-mismatch"
  | "admit-rpc-failed"
  | "admit-bad-answer"
  | "budget-spent"
  | "budget-unreachable"
  | "budget-wire-mismatch"
  | "budget-bad-need"
  | "budget-refused"
  | "front-ended";

/**
 * One call's end, for a test run's record (the driver's `diagnostics` option).
 *
 * @experimental The record's shape may change in any release.
 */
export type CallDiagnostic = {
  readonly kind: ChildKind;
  /** A validate or a compile. */
  readonly deploy: boolean;
  readonly correlationId: string | null;
  /** "ok", or the code the caller got. */
  readonly code: string;
  readonly cause: CallCause;
  /** The CPU limit sent to the child. */
  readonly cpuMs: number | null;
  /** From the call's start to a granted session. */
  readonly admitMs: number | null;
  /** From the session to a granted budget hold. */
  readonly holdMs: number | null;
  /** From the frame's send to the executor's answer. */
  readonly runMs: number | null;
  readonly totalMs: number;
  readonly child: ChildTiming | null;
  readonly end: ChildEnd | null;
  /** Set only for the cause "run-rejected". */
  readonly rejection: RunRejection | null;
  readonly refusal: RunRefusal | null;
};

const textOf = (e: unknown): string => {
  try {
    const m = (e as { message?: unknown } | null)?.message;
    return typeof m === "string" ? m : "";
  } catch {
    return "";
  }
};
const flag = (e: unknown, k: string): boolean | undefined => {
  try {
    const v = (e as Record<string, unknown> | null)?.[k];
    return typeof v === "boolean" ? v : undefined;
  } catch {
    return undefined;
  }
};

/** Classifies a child's rejection. The result carries the category, a fixed sentence and flags, never the error's text. */
export function classifyEnd(e: unknown): ChildEnd {
  const text = textOf(e).toLowerCase();
  let name: string | undefined;
  try {
    const n = (e as { name?: unknown } | null)?.name;
    if (typeof n === "string" && ERROR_NAMES.has(n)) name = n;
  } catch {
    // an error whose name throws has none
  }
  const isError = e instanceof Error;
  let category: EndCategory;
  // Before cpu-limit: the platform's documented startup text names a CPU limit too.
  if (/\bstartup\b/.test(text)) category = "startup-limit";
  else if (/\bcpu\b/.test(text)) category = "cpu-limit";
  else if (/\bmemory\b/.test(text)) category = "memory-limit";
  else if (/wall|timed out|time limit|timeout|hung|deadline/.test(text)) category = "wall-time";
  else category = isError ? "exception" : "other";
  const overloaded = flag(e, "overloaded");
  const retryable = flag(e, "retryable");
  return {
    category,
    detail: END_DETAIL[category],
    ...(name === undefined ? {} : { errorName: name }),
    ...(overloaded === undefined ? {} : { overloaded }),
    ...(retryable === undefined ? {} : { retryable }),
    textChars: Math.min(text.length, MAX_TEXT_CHARS),
  };
}

/** Classifies the run call's own rejection. It never throws, whatever was thrown, and copies none of its text. */
export function classifyRejection(e: unknown): RunRejection {
  const message = textOf(e);
  const text = message.toLowerCase();
  let name: string | undefined;
  try {
    const n = (e as { name?: unknown } | null)?.name;
    if (typeof n === "string" && ERROR_NAMES.has(n)) name = n;
  } catch {
    // an error whose name throws has none
  }
  let isError = false;
  try {
    isError = e instanceof Error;
  } catch {
    // a revoked Proxy throws here
  }
  const flags: Partial<Record<(typeof REJECTION_FLAGS)[number], boolean>> = {};
  for (const k of REJECTION_FLAGS) {
    const v = flag(e, k);
    if (v !== undefined) flags[k] = v;
  }
  let category: RejectionCategory;
  // Substrings, not words: the platform also writes exceededMemory and exceededCpu.
  if (text.includes("memory")) category = "memory-limit";
  else if (text.includes("cpu")) category = "cpu-limit";
  else if (text.includes("code was updated")) category = "code-updated";
  else if (flags.overloaded === true || text.includes("overloaded")) category = "overloaded";
  else if (/exceeded event execution time|timed out/.test(text)) category = "wall-time";
  else if (/connection|disconnected/.test(text)) category = "connection-lost";
  else if (/reset|broken/.test(text) || flags.durableObjectReset === true) category = "reset";
  else category = isError ? "exception" : "other";
  return Object.freeze({
    category,
    detail: REJECTION_DETAIL[category],
    ...(name === undefined ? {} : { errorName: name }),
    ...flags,
    textChars: Math.min(message.length, MAX_TEXT_CHARS),
  });
}

const isObj = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: object, k: string): unknown =>
  Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined;

/** Reads an executor's `end` field. Anything off the vocabulary is dropped, and the sentence is always the front's. */
export function readEnd(v: unknown): ChildEnd | undefined {
  if (!isObj(v)) return undefined;
  const category = own(v, "category");
  if (!(END_CATEGORIES as readonly unknown[]).includes(category)) return undefined;
  const cat = category as EndCategory;
  const name = own(v, "errorName");
  const overloaded = own(v, "overloaded");
  const retryable = own(v, "retryable");
  const chars = own(v, "textChars");
  return Object.freeze({
    category: cat,
    detail: END_DETAIL[cat],
    ...(typeof name === "string" && ERROR_NAMES.has(name) ? { errorName: name } : {}),
    ...(typeof overloaded === "boolean" ? { overloaded } : {}),
    ...(typeof retryable === "boolean" ? { retryable } : {}),
    textChars:
      typeof chars === "number" && Number.isInteger(chars) && chars >= 0
        ? Math.min(chars, MAX_TEXT_CHARS)
        : 0,
  });
}

export function readChild(v: unknown): ChildTiming | undefined {
  if (!isObj(v)) return undefined;
  const wallMs = own(v, "wallMs");
  const cold = own(v, "cold");
  if (typeof wallMs !== "number" || !Number.isFinite(wallMs) || typeof cold !== "boolean")
    return undefined;
  return Object.freeze({ wallMs: Math.round(Math.min(Math.max(wallMs, 0), MAX_WALL_MS)), cold });
}

/** The cause of a refused hold. A reason the front does not know is its own word, never "unreachable". */
export function budgetCause(reason: string): CallCause {
  switch (reason) {
    case "budget-spent":
    case "budget-unreachable":
    case "budget-wire-mismatch":
      return reason;
    case "bad-need":
      return "budget-bad-need";
    default:
      return "budget-refused";
  }
}

export function readRefusal(v: unknown): RunRefusal | undefined {
  return (RUN_REFUSALS as readonly unknown[]).includes(v) ? (v as RunRefusal) : undefined;
}

export function readAdmitReason(v: unknown): AdmitReason | undefined {
  return (ADMIT_REASONS as readonly unknown[]).includes(v) ? (v as AdmitReason) : undefined;
}

// One call's state and the checks every import makes (ADR 0023 section 1): a leaf, so the Dynamic Workers child
// can ship it without the runner's glue. runner.ts re-exports it. No node: imports.

import { PayloadTooLargeError } from "./frame.ts";
import { isObj, member } from "./own.ts";
import type { AsyncImports, Outcome, RunnerError } from "./runner.ts";
import { isAborted, notSignal } from "./signal.ts";
import type { LogEntry } from "./stubs.ts";

export type Failure = { code: string; message: string };

// An own `payload` makes jco lower it to `err` where the WIT function has a result; where it has none the
// error unwinds the wasm stack, out of reach of the verb's try/catch, and is recognised by class.
export class PluginAbort extends Error {
  readonly payload: Failure;
  constructor(code: string, message: string) {
    super(message);
    this.payload = { code, message };
  }
}

// A host failure ends the invocation for every import: with no `payload` jco does not lower it to `err` where the
// WIT function has a result, so the verb's catch never sees it. The failure itself is kept on the Call.
export class HostAbort extends Error {}

// Codes the runner raises itself; it turns a verb's forged tag of one into invalid-input.
export const RUNNER_CODES = new Set([
  "cpu-budget",
  "memory-limit",
  "internal",
  "invalid-verb-response",
]);

// Functions whose WIT type has a result. jco passes a returned `{tag:'ok'|'err'}` through as the result
// itself, so the driver wraps every return: an embedder value shaped like that is data, never a forged err.
export const RESULT_TYPED = new Set([
  "compose.invoke",
  "compose.invokeLimited",
  "event.publish",
  "llm.complete",
  "object.delete",
  "object.deleteAt",
  "object.set",
  "object.setAt",
  "object.setAtIf",
  "object.updateAt",
  "object.updateAtIf",
  "object.remove",
  "object.removeAt",
  "object.removeBytes",
  "object.removeBytesAt",
  "object.setBytes",
  "object.setBytesAt",
  "object.setSubject",
  "object.setSubjectAt",
  "request.header",
  "request.query",
  "request.queryAll",
  "response.setContentType",
  "response.setHeader",
  "response.setStatus",
]);

// This engine's own stack-overflow error, caught once: V8, JSC and SpiderMonkey word and type it differently,
// so a guest overflow is recognised by matching this, not by a message regex.
let overflow: unknown;
try {
  // Not a tail call: JSC runs proper tail calls in module code without growing the stack, so `() => f()` never ends.
  const f = (): number => 1 + f();
  f();
} catch (e) {
  overflow = e;
}
const noop = () => {};
export const isOverflow = (e: unknown) =>
  e instanceof Error &&
  overflow instanceof Error &&
  e.constructor === overflow.constructor &&
  e.message === overflow.message;

// The runner reports a source nested past its own stack limit as a syntax error with the engine's overflow text.
// validate runs no guest code, so a source cannot forge that message except by overflowing; it is the same
// memory-limit the in-process host overflow and the run path give.
export const validateOverflow = <T extends { ok: boolean }>(out: T): T => {
  const e = (out as { error?: { code?: unknown; message?: unknown } }).error;
  if (
    out.ok ||
    e?.code !== "syntax-error" ||
    typeof e.message !== "string" ||
    e.message.trimEnd() !== "Error: Maximum call stack size exceeded"
  )
    return out;
  return failed("memory-limit", "script stack limit exceeded") as unknown as T;
};

// #240: what an aborted call resolves to, in one place. The core's 504 mapping keys on `timeout` (core invoke.ts),
// so a different code here changes it too.
export const ABORTED = { code: "timeout", message: "deadline exceeded" } as const;
export const aborted = () => failed(ABORTED.code, ABORTED.message);

// What a composed frame gets when the frame that composed it has already ended (ADR 0023, #593).
export const PARENT_ENDED = "the frame that composed this call has ended and nothing ran";

// A Uint8Array from another realm fails `instanceof`, so match the tag.
export const isU8 = (x: unknown): x is Uint8Array =>
  ArrayBuffer.isView(x) && Object.prototype.toString.call(x) === "[object Uint8Array]";

// A refusal is a plain {code, message} object; an Error (or anything else) is a host failure.
export const isRefusal = (e: unknown): e is Failure => {
  const r = e as Partial<Failure> | null;
  return typeof r?.code === "string" && typeof r.message === "string" && !(e instanceof Error);
};

// The state of one invocation, shared with the instance's import and clock stubs through its slot.
export class Call {
  failure?: Failure; // host-detected: wins over whatever the verb returns or catches
  sink?: (e: LogEntry) => void; // this call's onLog; replaces the runner-level one
  private failedAt = 0;
  handed = new Set<string>(); // each (code, message) pair handed to the guest this call
  private imports: Record<string, Record<string, unknown> | undefined>;
  private deadlineAt: number;
  // #240: in process the run is synchronous, so a timer abort cannot land mid-run and `deadlineMs` ends a running
  // call; this catches an abort raised during the run itself (an import that aborts). On the async path an abort
  // can land while an import is pending; dispatchAsync checks it when the import settles.
  signal?: AbortSignal;
  private attested: ReadonlySet<string>; // codes the runner build mints itself; a verb's forgery of one is not
  constructor(
    imports: Record<string, Record<string, unknown> | undefined>,
    deadlineAt: number,
    attested: ReadonlySet<string> = RUNNER_CODES,
  ) {
    this.imports = imports;
    this.deadlineAt = deadlineAt;
    this.attested = attested;
  }

  check() {
    if (isAborted(this.signal)) this.fail(ABORTED.code, ABORTED.message);
    if (performance.now() > this.deadlineAt) this.fail("timeout", "deadline exceeded");
  }

  fail(code: string, message: string): never {
    if (!this.failure) {
      this.failure = { code, message };
      this.failedAt = performance.now();
    }
    throw new HostAbort(message);
  }

  private hand(code: string, message: string) {
    this.handed.add(JSON.stringify([code, message]));
    return new PluginAbort(code, message);
  }

  // The checks every dispatch makes before the embedder's function runs, sync or async.
  private enter(iface: string, fn: string, args: unknown[]) {
    // After a recorded failure nothing may reach the embedder, whatever the verb does next.
    if (this.failure) throw new HostAbort(this.failure.message);
    this.check();
    // Every driver's rule: the interface object and the function are own data properties.
    let target: unknown;
    let f: unknown;
    try {
      target = member(this.imports, iface);
      f = isObj(target) ? member(target, fn) : undefined;
    } catch (e) {
      // A guarding Proxy's trap threw: the same as its function throwing.
      this.check();
      return this.rejected(e, iface, fn);
    }
    if (typeof f !== "function")
      throw this.hand("unsupported-feature", `${iface}.${fn} is not supplied`);
    if (iface === "compose") {
      const remainingMs = this.deadlineAt - performance.now();
      if (remainingMs <= 0) this.fail("timeout", "deadline exceeded");
      args = [...args, { remainingMs }];
    }
    return { target, f: f as (...a: unknown[]) => unknown, args };
  }

  // What a throw from the embedder's function means to the guest; always throws.
  private rejected(e: unknown, iface: string, fn: string): never {
    if (e instanceof PluginAbort || e instanceof HostAbort) throw e;
    // A guest that recursed until a callback ran out of stack is the guest's overflow, not the host's bug.
    if (isOverflow(e)) return this.fail("memory-limit", "call stack exhausted");
    if (isRefusal(e)) throw this.hand(e.code, e.message);
    return this.fail("host-error", `${iface}.${fn} failed in the host`);
  }

  // The same mapping and wrapping for a result however it arrived.
  private settle(iface: string, fn: string, result: unknown): unknown {
    if (iface === "compose") {
      if (!isU8(result)) this.fail("host-error", `compose.${fn} did not return a Uint8Array`);
      result = new Uint8Array(result); // a local copy: the embedder's buffer may be foreign or reused
    }
    this.check();
    return RESULT_TYPED.has(`${iface}.${fn}`) ? { tag: "ok", val: result } : result;
  }

  dispatch(iface: string, fn: string, args: unknown[]): unknown {
    const { target, f, args: a } = this.enter(iface, fn, args);
    let result: unknown;
    try {
      result = f.apply(target, a);
    } catch (e) {
      if (this.failure) throw new HostAbort(this.failure.message);
      // An import that aborted the call's own signal ends it as a timeout, as on the async path.
      this.check();
      return this.rejected(e, iface, fn);
    }
    if (typeof (result as { then?: unknown } | null)?.then === "function") {
      Promise.resolve(result).catch(() => {}); // no unhandled rejection from a result we refuse
      this.fail(
        "host-error",
        `${iface}.${fn} returned a promise; in-process imports are synchronous`,
      );
    }
    return this.settle(iface, fn, result);
  }

  // What an import stub awaits when the adapter lets an import suspend. Same checks as dispatch(); the
  // embedder's function may return a promise. A failure recorded while it was pending wins over its result.
  dispatchAsync(iface: string, fn: string, args: unknown[]): Promise<unknown> {
    const p = this.runAsync(iface, fn, args);
    // The failure is on the call already; a stop nobody awaits (the guest unwound first) is not an unhandled rejection.
    p.catch(() => {});
    return p;
  }

  private async runAsync(iface: string, fn: string, args: unknown[]): Promise<unknown> {
    const { target, f, args: a } = this.enter(iface, fn, args);
    let result: unknown;
    try {
      result = await f.apply(target, a);
    } catch (e) {
      if (this.failure) throw new HostAbort(this.failure.message);
      // An abort or deadline that landed while the import was pending ends the call as a timeout, not as the
      // import's own refusal or failure.
      this.check();
      return this.rejected(e, iface, fn);
    }
    if (this.failure) throw new HostAbort(this.failure.message);
    return this.settle(iface, fn, result);
  }

  // One log line to this call's sink, else `fallback`. Refused once the call has failed, on both paths.
  log(e: LogEntry, fallback?: (e: LogEntry) => void) {
    if (this.failure) return;
    const sink = this.sink ?? fallback;
    if (!sink) return;
    // An embedder's sink bug is a recorded host failure, not an error to classify by its class.
    try {
      // An async sink's rejection must not go unhandled (Node exits on one by default).
      const r: unknown = sink(e);
      // Both handlers: an RPC promise (workerd's fwd.log) throws from then() when either is not a function.
      if (r && typeof (r as PromiseLike<unknown>).then === "function")
        (r as PromiseLike<unknown>).then(noop, noop);
    } catch (err) {
      if (isOverflow(err)) this.fail("memory-limit", "call stack exhausted");
      else this.fail("host-error", "onLog failed in the host");
    }
  }

  // Maps whatever the instance threw to the structured error.
  outcome(e: unknown): RunnerError {
    // A host failure that lands after the deadline is a timeout; one inside it stays itself.
    if (this.failure) {
      return this.failedAt > this.deadlineAt ? timedOut() : { ...this.failure, minted: true };
    }
    // An error the verb throws, or a failure the instance reports, after the deadline is a timeout.
    if (performance.now() > this.deadlineAt) {
      return timedOut();
    }
    if (e instanceof PluginAbort) return { ...e.payload, minted: true };
    // Host callbacks (imports, onLog) are caught at their boundary and recorded as failures, so a RangeError
    // reaching here came from wasm. Only this engine's stack-overflow error is the guest running out of
    // stack; any other (an allocation failure while lowering an import's result) is the host's.
    if (isOverflow(e)) {
      return { code: "memory-limit", message: "call stack exhausted", minted: true };
    }
    const p = e instanceof Error && "payload" in e ? (e.payload as Failure) : undefined;
    if (p && typeof p.code === "string") {
      // Minted only when this exact pair was handed to the guest; a made-up message is the verb's own.
      const handed = this.handed.has(JSON.stringify([p.code, p.message]));
      return { code: p.code, message: p.message, minted: handed || this.attested.has(p.code) };
    }
    if (e instanceof WebAssembly.RuntimeError) {
      return { code: "trap", message: e.message, minted: true };
    }
    return { code: "host-error", message: "the host failed during the call", minted: true };
  }
}

// The slot a call is attached to; the Dynamic Workers child wires its own imports through it.
export type Slot = { call?: Call };

export const failed = (code: string, message: string): { ok: false; error: RunnerError } => ({
  ok: false,
  error: { code, message, minted: true },
});

const timedOut = (): RunnerError => failed("timeout", "deadline exceeded").error;

// One argument check for invoke on the runner and the pool; null when the arguments are usable.
export const checkCallOptions = (
  input: unknown,
  deadlineMs: unknown,
  sink: unknown,
  signal: unknown,
) =>
  !isU8(input) ||
  typeof deadlineMs !== "number" ||
  !Number.isFinite(deadlineMs) ||
  deadlineMs < 0 ||
  (sink !== undefined && typeof sink !== "function") ||
  notSignal(signal)
    ? failed(
        "host-error",
        "invoke needs a Uint8Array input, a finite deadlineMs >= 0, a function onLog and an AbortSignal signal if any",
      )
    : null;

// What a framing throw means to the caller; shared by the js and wasm paths.
export const frameFailure = (e: unknown) =>
  e instanceof PayloadTooLargeError
    ? failed("payload-too-large", e.message)
    : failed("host-error", "the request could not be framed");

// The tick cap is the runner's own interrupt budget (restactd#899): the one variable the guest's environment
// holds. Unset leaves the environment empty and the runner at its default.
export const TICK_CAP_ENV = "RESTACT_JS_MAX_TICKS";

// A safe integer >= 1, so its decimal text is plain digits for the runner. Above the runner's own 4,000,000 is
// fine: it clamps and never raises. Fails at construction, never as a silently ignored safety bound.
export function checkMaxTicks(v: unknown): void {
  if (v !== undefined && !(typeof v === "number" && Number.isSafeInteger(v) && v >= 1))
    throw new RangeError("maxTicks must be an integer of at least 1");
}

export type InstanceLike<R> = { invoke(bytes: Uint8Array<ArrayBuffer>): R; end(): void };

// The async twin of runOn, for an instance whose imports may suspend (the JSPI glue awaits invoke). It attaches
// a Call whose dispatchAsync the import stubs await.
export const runOnAsync = async (
  { inst, slot }: { inst: InstanceLike<Uint8Array | Promise<Uint8Array>>; slot: Slot },
  bytes: Uint8Array<ArrayBuffer>,
  imports: AsyncImports | undefined,
  deadlineAt: number,
  sink: ((e: LogEntry) => void) | undefined,
  attested?: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Outcome<Uint8Array>> => {
  // Another call on this slot would send this guest's later imports through that call's authority.
  if (slot.call) return failed("host-error", "the instance already has a call attached");
  const call = new Call(imports ?? {}, deadlineAt, attested);
  call.sink = sink;
  call.signal = signal;
  slot.call = call;
  try {
    let result: Outcome<Uint8Array>;
    try {
      const value = await inst.invoke(bytes);
      if (!call.failure) call.check();
      result = { ok: true, value };
    } catch (e) {
      result = { ok: false, error: call.outcome(e) };
    }
    return endRun(call, inst, result);
  } finally {
    if (slot.call === call) slot.call = undefined;
  }
};

export const endRun = (
  call: Call,
  inst: { end(): void; ticks?(): number | undefined },
  result: Outcome<Uint8Array>,
): Outcome<Uint8Array> => {
  try {
    inst.end(); // flushes a trailing partial stderr line; a throwing onLog is recorded on the call
  } catch {}
  // A recorded failure wins, even one the verb swallowed or one end() just recorded.
  if (call.failure) return { ok: false, error: call.outcome(undefined) };
  if (result.ok && Object.hasOwn(inst, "ticks")) {
    try {
      const ticks = inst.ticks?.();
      if (ticks !== undefined) return { ...result, computeUnits: ticks };
    } catch {} // An unavailable diagnostic cannot turn a success into a failure.
  }
  return result;
};

// The in-process driver: a fresh component instance per call, plus one spare made ahead (ADR 0003), the
// per-call imports, the deadline and the `minted` bit. No node: imports, so it loads on any runtime.

import type { ImportObject } from "../gen/js_runner.js";
import {
  encodeFrame,
  FRAME_HTTP,
  FRAME_RUN,
  FRAME_VALIDATE,
  MAX_INPUT_BYTES,
  MAX_SOURCE_BYTES,
  PayloadTooLargeError,
} from "./frame.ts";
import {
  loadFailure,
  loadRunner,
  type PluginImports,
  pluginFunctions,
  type RunnerComponent,
  RunnerIntegrityError,
  type RunnerSource,
} from "./load.ts";
import { isAborted, notSignal } from "./signal.ts";
import type { LogEntry } from "./stubs.ts";
import { createWasmVerbs, type WasmVerbs } from "./wasm.ts";
import { checkMemoryOption } from "./wasmFrame.ts";

// retryAfterMs: set only on an `unavailable` the driver itself minted for a call it refused during a failed-start
// backoff: the time until the backoff ends. The core turns it into a Retry-After header; an executor's claim never carries it.
export type RunnerError = { code: string; message: string; minted: boolean; retryAfterMs?: number };
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: RunnerError };
export type PropertyValue = { tag: "text"; val: string } | { tag: "json"; val: string };

// Imports are synchronous in process. To refuse, throw a plain `{code, message}`; any other throw is host-error.
// Every embedder-suppliable function of the WIT interfaces, typed from the generated declarations (`host` is
// the runner's own). compose.invoke is the exception: it takes the tree's remaining time as a third argument.
type Plugin<K extends "event" | "identity" | "llm" | "object" | "request" | "response"> = Partial<
  ImportObject[`rest-act:plugin/${K}@0.1.0` & keyof ImportObject]
>;
export type Imports = {
  compose?: {
    // `remainingMs` is the tree's time left; the embedder runs the child under min(its own limit, this).
    invoke?(verb: string, input: Uint8Array, call: { remainingMs: number }): Uint8Array;
  };
  event?: Plugin<"event">;
  llm?: Plugin<"llm">;
  identity?: Plugin<"identity">;
  object?: Plugin<"object">;
  request?: Plugin<"request">;
  response?: Plugin<"response">;
};

// Imports for an adapter that lets an import suspend: each function may return a promise of what it would return.
type MaySuspend<T> = {
  [K in keyof T]?: NonNullable<T[K]> extends (...a: infer A) => infer R
    ? (...a: A) => R | Promise<R>
    : T[K];
};
export type AsyncImports = { [K in keyof Required<Imports>]?: MaySuspend<NonNullable<Imports[K]>> };

// `onLog` replaces the runner-level sink for this call only.
// `http` runs the verb in HTTP mode (frame 0x03), where it may read the request and shape the response.
export type CallOptions = {
  deadlineMs: number;
  imports?: Imports;
  onLog?: (e: LogEntry) => void;
  http?: boolean;
  // #240: the request deadline's signal. An aborted call is `timeout`.
  signal?: AbortSignal;
  // Names the call in a pool's events; accepted and ignored in process.
  correlationId?: string;
  // Lowers this call's QuickJS heap below the runner's 24 MiB (restactd ADR-0171): an integer of at least 1 MiB, else
  // the call is host-error. Omitted, or at or above 24 MiB, the call gets the 24 MiB heap.
  heapBytes?: number;
};

// Thrown by invokeSync until the modules have loaded: a synchronous caller cannot wait for them. The call
// starts the load, so a retry after the load lands succeeds.
export class RunnerNotReadyError extends Error {
  override name = "RunnerNotReadyError";
  constructor() {
    super(
      "the runner has not loaded its modules yet; the load has started, so retry, or await an invoke or validate",
    );
  }
}

export type Runner = {
  validate(
    source: string,
    opts?: { signal?: AbortSignal; correlationId?: string },
  ): Promise<Outcome<void>>;
  invoke(source: string, input: Uint8Array, opts: CallOptions): Promise<Outcome<Uint8Array>>;
  // In process only, for composition where the import must return bytes. Blocks the thread and cannot be
  // preempted; the deadline is checked at imports. Instantiates synchronously from the compiled modules.
  invokeSync(source: string, input: Uint8Array, opts: CallOptions): Outcome<Uint8Array>;
  readonly httpFrames: true; // the runner accepts frame mode 0x03
  readonly heapCap: true; // the runner honours CallOptions.heapBytes
  readonly asyncImports: false; // imports must return synchronously; the pool's may be async
  readonly preempts: false; // in process a native builtin call runs past the deadline (ADR 0010 section 7)
  readonly wasmVerbs: WasmVerbs;
  close(): Promise<void>;
};

type Failure = { code: string; message: string };

// An own `payload` makes jco lower it to `err` where the WIT function has a result; where it has none the
// error unwinds the wasm stack, out of reach of the verb's try/catch, and is recognised by class.
class PluginAbort extends Error {
  readonly payload: Failure;
  constructor(code: string, message: string) {
    super(message);
    this.payload = { code, message };
  }
}

// A host failure ends the invocation for every import: with no `payload` jco does not lower it to `err` where the
// WIT function has a result, so the verb's catch never sees it. The failure itself is kept on the Call.
class HostAbort extends Error {}

// Codes the runner raises itself; it turns a verb's forged tag of one into invalid-input.
export const RUNNER_CODES = new Set([
  "cpu-budget",
  "memory-limit",
  "internal",
  "invalid-verb-response",
]);

// Functions whose WIT type has a result. jco passes a returned `{tag:'ok'|'err'}` through as the result
// itself, so the driver wraps every return: an embedder value shaped like that is data, never a forged err.
const RESULT_TYPED = new Set([
  "compose.invoke",
  "event.publish",
  "llm.complete",
  "object.set",
  "object.setAt",
  "object.setAtIf",
  "object.remove",
  "object.removeAt",
  "object.setBytes",
  "object.setBytesAt",
  "object.setSubject",
  "object.setSubjectAt",
  "request.header",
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
const isOverflow = (e: unknown) =>
  e instanceof Error &&
  overflow instanceof Error &&
  e.constructor === overflow.constructor &&
  e.message === overflow.message;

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

// #240: what an aborted call resolves to, in one place. The core's 504 mapping keys on `timeout` (core invoke.ts),
// so a different code here changes it too.
export const ABORTED = { code: "timeout", message: "deadline exceeded" } as const;
export const aborted = () => failed(ABORTED.code, ABORTED.message);

// A Uint8Array from another realm fails `instanceof`, so match the tag.
export const isU8 = (x: unknown): x is Uint8Array =>
  ArrayBuffer.isView(x) && Object.prototype.toString.call(x) === "[object Uint8Array]";

// A refusal is a plain {code, message} object; an Error (or anything else) is a host failure.
export const isRefusal = (e: unknown): e is Failure => {
  const r = e as Partial<Failure> | null;
  return typeof r?.code === "string" && typeof r.message === "string" && !(e instanceof Error);
};

// The state of one invocation, shared with the instance's import and clock stubs through its slot.
class Call {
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
    const target = this.imports[iface];
    const f = target?.[fn];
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
      if (!isU8(result)) this.fail("host-error", "compose.invoke did not return a Uint8Array");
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
      if (r && typeof (r as PromiseLike<unknown>).then === "function")
        (r as PromiseLike<unknown>).then(undefined, () => {});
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
export type Spare = { inst: Awaited<ReturnType<RunnerComponent["instantiate"]>>; slot: Slot };

export const failed = (code: string, message: string): { ok: false; error: RunnerError } => ({
  ok: false,
  error: { code, message, minted: true },
});

// What a framing throw means to the caller; shared by the js and wasm paths.
export const frameFailure = (e: unknown) =>
  e instanceof PayloadTooLargeError
    ? failed("payload-too-large", e.message)
    : failed("host-error", "the request could not be framed");

const timedOut = (): RunnerError => failed("timeout", "deadline exceeded").error;

// Not exported from the package entries: only the pool's worker can raise the in-process component cap, which a
// caller's thread cannot preempt. A string key in the options would be reachable by any embedder.
export const poolCap = Symbol("poolCap");
// Internal, like poolCap: the pool worker's warm-up. It loads the modules and builds the one spare instance, with no parse.
export const warmUp = Symbol("warmUp");

// The tick cap is the runner's own interrupt budget (restactd#899): the one variable the guest's environment
// holds. Unset leaves the environment empty and the runner at its default.
export const TICK_CAP_ENV = "RESTACT_JS_MAX_TICKS";

export type RunnerOptions = {
  wasm?: RunnerSource;
  onLog?: (e: LogEntry) => void;
  // Lowers the runner's per-call tick cap (default and ceiling 4,000,000); a call that spends it ends in cpu-budget.
  maxTicks?: number;
  // The ceiling a wasm verb's memory clamps to, 65,536 to 536,870,912; default 16 MiB.
  wasmMaxMemoryBytes?: number;
};

// A safe integer >= 1, so its decimal text is plain digits for the runner. Above the runner's own 4,000,000 is
// fine: it clamps and never raises. Fails at construction, never as a silently ignored safety bound.
export function checkMaxTicks(v: unknown): void {
  if (v !== undefined && !(typeof v === "number" && Number.isSafeInteger(v) && v >= 1))
    throw new RangeError("maxTicks must be an integer of at least 1");
}

type InstanceLike<R> = { invoke(bytes: Uint8Array<ArrayBuffer>): R; end(): void };

// Runs one framed call on an instance; shared by the async path (the spare) and invokeSync (a fresh one).
const runOn = (
  { inst, slot }: Spare,
  bytes: Uint8Array<ArrayBuffer>,
  imports: Imports | undefined,
  deadlineAt: number,
  sink: ((e: LogEntry) => void) | undefined,
  attested?: ReadonlySet<string>,
  signal?: AbortSignal,
): Outcome<Uint8Array> => {
  const call = new Call(imports ?? {}, deadlineAt, attested);
  call.sink = sink;
  call.signal = signal;
  slot.call = call;
  try {
    let result: Outcome<Uint8Array>;
    try {
      const value = inst.invoke(bytes);
      if (!call.failure) call.check();
      result = { ok: true, value };
    } catch (e) {
      result = { ok: false, error: call.outcome(e) };
    }
    return endRun(call, inst, result);
  } finally {
    slot.call = undefined;
  }
};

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

const endRun = (
  call: Call,
  inst: { end(): void },
  result: Outcome<Uint8Array>,
): Outcome<Uint8Array> => {
  try {
    inst.end(); // flushes a trailing partial stderr line; a throwing onLog is recorded on the call
  } catch {}
  // A recorded failure wins, even one the verb swallowed or one end() just recorded.
  return call.failure ? { ok: false, error: call.outcome(undefined) } : result;
};

export function createRunner(opts: RunnerOptions = {}): Runner {
  // Read once: a getter must not change between the check and the use.
  const maxTicks = opts.maxTicks;
  checkMaxTicks(maxTicks);
  const memoryOption = checkMemoryOption(opts.wasmMaxMemoryBytes);
  const seam = (
    opts as { [poolCap]?: { component?: unknown; memory?: unknown; rawLog?: unknown } }
  )[poolCap];
  const raw = seam?.rawLog === true; // a pool worker's log lines go to the host as raw text
  // The memory ceiling is its own field, never inferred from the component cap.
  const field = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
  const cap = field(seam?.component);
  const ceiling = field(seam?.memory) ?? memoryOption;
  let component: Promise<RunnerComponent> | undefined;
  let closed = false;
  let permanent: unknown; // the cached integrity failure: invokeSync reports it instead of waiting
  let loaded: RunnerComponent | undefined; // set once the modules are compiled: invokeSync needs them

  // The spare is built before any call, so its imports read the call it is later given through the slot.
  const wire = () => {
    const slot: Slot = {};
    const plugin: PluginImports = {};
    for (const [iface, fns] of Object.entries(pluginFunctions)) {
      plugin[`rest-act:plugin/${iface}`] = Object.fromEntries(
        fns.map((fn) => [
          fn,
          (...args: unknown[]) => {
            // Fail closed: an import with no invocation attached must not look like success.
            if (!slot.call) throw new PluginAbort("unavailable", "no invocation is attached");
            return slot.call.dispatch(iface, fn, args);
          },
        ]),
      );
    }
    const onLog = (e: LogEntry) => {
      const call = slot.call;
      if (call) return call.log(e, opts.onLog);
      // No call attached: the runner-level sink only, and nothing to record a failure on.
      try {
        const r: unknown = opts.onLog?.(e);
        if (r && typeof (r as PromiseLike<unknown>).then === "function")
          (r as PromiseLike<unknown>).then(undefined, () => {});
      } catch {}
    };
    return {
      slot,
      plugin,
      env: maxTicks === undefined ? undefined : ([[TICK_CAP_ENV, String(maxTicks)]] as const),
      onLog,
      raw,
      wanted: () => !!(slot.call?.sink ?? opts.onLog),
      deadline: () => slot.call?.check(),
    };
  };
  const build = async (): Promise<Spare> => {
    component ??= loadRunner(opts.wasm);
    const comp = component;
    try {
      loaded = await comp;
    } catch (e) {
      // Tampered bytes never improve on retry, so that failure stays cached; any other is retried.
      if (component === comp && !(e instanceof RunnerIntegrityError)) component = undefined;
      else if (e instanceof RunnerIntegrityError) permanent = e;
      throw e;
    }
    if (closed) throw new Error("the runner is closed"); // a build finishing after close() is dropped
    const { slot, ...instOpts } = wire();
    return { inst: await loaded.instantiate(instOpts), slot };
  };
  let spare: Promise<Spare> | undefined;
  const make = () => {
    const p: Promise<Spare> = build().catch((e) => {
      if (spare === p) spare = undefined; // a spare that failed to build is dropped, not handed out
      throw e;
    });
    return p;
  };
  const take = () => {
    const s = spare ?? make();
    spare = make();
    spare.catch(() => {}); // surfaces when taken, not as an unhandled rejection
    return s;
  };

  const tryFrame = (frame: () => Uint8Array<ArrayBuffer>) => {
    try {
      return { bytes: frame() };
    } catch (e) {
      return frameFailure(e);
    }
  };

  const run = async (
    frame: () => Uint8Array<ArrayBuffer>,
    imports: Imports | undefined,
    deadlineAt: number,
    sink?: (e: LogEntry) => void,
    signal?: AbortSignal,
  ): Promise<Outcome<Uint8Array>> => {
    if (closed) return failed("unavailable", "the runner is closed");
    if (isAborted(signal)) return aborted();
    const framed = tryFrame(frame);
    if (!("bytes" in framed)) return framed;
    let spareInst: Spare;
    try {
      spareInst = await take();
    } catch (e) {
      if (closed) return failed("unavailable", "the runner is closed");
      const f = loadFailure(e);
      return failed(f.code, f.message);
    }
    if (closed) return failed("unavailable", "the runner is closed"); // closed while the build ran
    if (isAborted(signal)) return aborted(); // the cold load can outlast the deadline (#240)
    return runOn(spareInst, framed.bytes, imports, deadlineAt, sink, undefined, signal);
  };

  const utf8 = new TextEncoder();
  // Each UTF-16 unit is at least one UTF-8 byte, so a longer string is over the cap without encoding it.
  const encodeSource = (source: string) => {
    if (source.length > MAX_SOURCE_BYTES)
      throw new PayloadTooLargeError("script exceeds the source cap");
    return utf8.encode(source);
  };
  const badSource = failed("host-error", "the script source must be a string");
  const badSignal = failed("host-error", "signal must be an AbortSignal");
  const validate: Runner["validate"] = async (source, o) => {
    if (typeof source !== "string") return badSource;
    const signal = o?.signal;
    if (notSignal(signal)) return badSignal;
    const r = await run(
      () => encodeFrame(FRAME_VALIDATE, encodeSource(source)),
      undefined,
      Number.POSITIVE_INFINITY,
      undefined,
      signal,
    );
    return r.ok ? { ok: true, value: undefined } : r;
  };
  // Shared by invoke and invokeSync. Options are read once: a getter must not change between check and use.
  const prepare = (source: unknown, input: unknown, o: CallOptions | undefined) => {
    if (typeof source !== "string") return badSource;
    const deadlineMs = o?.deadlineMs;
    const imports = o?.imports;
    const sink = o?.onLog;
    const signal = o?.signal;
    const mode = o?.http === true ? FRAME_HTTP : FRAME_RUN;
    const heapBytes = o?.heapBytes;
    const bad = checkCallOptions(input, deadlineMs, sink, signal);
    if (bad) return bad;
    return {
      frame: () => {
        // byteLength works across realms; checked first so an oversized input is never copied.
        if ((input as Uint8Array).byteLength > MAX_INPUT_BYTES)
          throw new PayloadTooLargeError("input exceeds the input cap");
        return encodeFrame(
          mode,
          encodeSource(source),
          new Uint8Array(input as Uint8Array),
          heapBytes,
        );
      },
      imports,
      sink,
      signal,
      deadlineAt: performance.now() + (deadlineMs as number),
    };
  };
  // The warm-up is the pool worker's hook; it stays off the public Runner type.
  const runner: Runner & { [warmUp]: () => Promise<void> } = {
    validate,
    invoke: async (source, input, o) => {
      try {
        const p = prepare(source, input, o);
        if (!("frame" in p)) return p;
        return await run(p.frame, p.imports, p.deadlineAt, p.sink, p.signal);
      } catch {
        return failed("host-error", "the host failed during the call");
      }
    },
    invokeSync: (source, input, o) => {
      try {
        const p = prepare(source, input, o);
        if (!("frame" in p)) return p;
        if (closed) return failed("unavailable", "the runner is closed");
        if (isAborted(p.signal)) return aborted();
        if (!loaded) {
          if (permanent) {
            const f = loadFailure(permanent);
            return failed(f.code, f.message);
          }
          spare ??= make(); // starts the load once; the instance becomes the next spare
          spare.catch(() => {});
          throw new RunnerNotReadyError();
        }
        const framed = tryFrame(p.frame);
        if (!("bytes" in framed)) return framed;
        const { slot, ...instOpts } = wire();
        let spareInst: Spare;
        try {
          spareInst = { inst: loaded.instantiateSync(instOpts), slot };
        } catch (e) {
          if (isOverflow(e)) return failed("memory-limit", "call stack exhausted");
          const f = loadFailure(e);
          return failed(f.code, f.message);
        }
        return runOn(spareInst, framed.bytes, p.imports, p.deadlineAt, p.sink, undefined, p.signal);
      } catch (e) {
        if (e instanceof RunnerNotReadyError) throw e;
        // The overflow can land again while mapping the first one to an outcome.
        if (isOverflow(e)) return failed("memory-limit", "call stack exhausted");
        return failed("host-error", "the host failed during the call");
      }
    },
    [warmUp]: async () => {
      if (closed) throw new Error("the runner is closed");
      spare ??= make();
      await spare;
    },
    wasmVerbs: createWasmVerbs(opts.wasm, () => closed, undefined, { wire, runOn }, cap, ceiling),
    httpFrames: true,
    heapCap: true,
    asyncImports: false,
    preempts: false,
    close: async () => {
      closed = true;
      spare = undefined;
    },
  };
  return runner;
}

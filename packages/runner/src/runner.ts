// The in-process driver: a fresh component instance per call, plus one spare made ahead (ADR 0003), the
// per-call imports, the deadline and the `minted` bit. No node: imports, so it loads on any runtime.

import type { ImportObject } from "../gen/js_runner.js";
import {
  encodeFrame,
  FRAME_RUN,
  FRAME_VALIDATE,
  MAX_INPUT_BYTES,
  MAX_SOURCE_BYTES,
  PayloadTooLargeError,
} from "./frame.ts";
import {
  loadRunner,
  type PluginImports,
  pluginFunctions,
  type RunnerComponent,
  RunnerIntegrityError,
  type RunnerSource,
} from "./load.ts";
import type { LogEntry } from "./stubs.ts";

export type RunnerError = { code: string; message: string; minted: boolean };
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: RunnerError };
export type PropertyValue = { tag: "text"; val: string } | { tag: "json"; val: string };

// Imports are synchronous in process. To refuse, throw a plain `{code, message}`; any other throw is host-error.
// Every embedder-suppliable function of the WIT interfaces, typed from the generated declarations (`host` is
// the runner's own). compose.invoke is the exception: it takes the tree's remaining time as a third argument.
type Plugin<K extends "event" | "identity" | "llm" | "object"> = Partial<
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
};

export type Runner = {
  validate(source: string): Promise<Outcome<void>>;
  invoke(
    source: string,
    input: Uint8Array,
    opts: { deadlineMs: number; imports?: Imports },
  ): Promise<Outcome<Uint8Array>>;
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

// Codes the runner raises itself; it turns a verb's forged tag of one into invalid-input.
const RUNNER_CODES = new Set(["cpu-budget", "memory-limit", "script-runtime", "script-frame"]);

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

// A Uint8Array from another realm fails `instanceof`, so match the tag.
const isU8 = (x: unknown): x is Uint8Array =>
  ArrayBuffer.isView(x) && Object.prototype.toString.call(x) === "[object Uint8Array]";

// The state of one invocation, shared with the instance's import and clock stubs through its slot.
class Call {
  failure?: Failure; // host-detected: wins over whatever the verb returns or catches
  private failedAt = 0;
  handed = new Set<string>(); // each (code, message) pair handed to the guest this call
  private imports: Record<string, Record<string, unknown> | undefined>;
  private deadlineAt: number;
  constructor(imports: Record<string, Record<string, unknown> | undefined>, deadlineAt: number) {
    this.imports = imports;
    this.deadlineAt = deadlineAt;
  }

  check() {
    if (performance.now() > this.deadlineAt) this.fail("timeout", "deadline exceeded");
  }

  fail(code: string, message: string): never {
    if (!this.failure) {
      this.failure = { code, message };
      this.failedAt = performance.now();
    }
    throw this.hand(code, message);
  }

  private hand(code: string, message: string) {
    this.handed.add(JSON.stringify([code, message]));
    return new PluginAbort(code, message);
  }

  dispatch(iface: string, fn: string, args: unknown[]): unknown {
    // After a recorded failure nothing may reach the embedder, whatever the verb does next.
    if (this.failure) throw this.hand(this.failure.code, this.failure.message);
    this.check();
    const target = this.imports[iface];
    const f = target?.[fn];
    if (typeof f !== "function")
      throw this.hand("unsupported-feature", `${iface}.${fn} is not supplied`);
    let result: unknown;
    try {
      if (iface === "compose") {
        const remainingMs = this.deadlineAt - performance.now();
        if (remainingMs <= 0) this.fail("timeout", "deadline exceeded");
        args = [...args, { remainingMs }];
      }
      result = f.apply(target, args);
    } catch (e) {
      if (e instanceof PluginAbort) throw e;
      // A guest that recursed until a callback ran out of stack is the guest's overflow, not the host's bug.
      if (isOverflow(e)) return this.fail("memory-limit", "call stack exhausted");
      const r = e as Partial<Failure> | null;
      if (typeof r?.code === "string" && typeof r.message === "string" && !(e instanceof Error)) {
        throw this.hand(r.code, r.message);
      }
      return this.fail("host-error", `${iface}.${fn} failed in the host`);
    }
    if (typeof (result as { then?: unknown } | null)?.then === "function") {
      Promise.resolve(result).catch(() => {}); // no unhandled rejection from a result we refuse
      this.fail(
        "host-error",
        `${iface}.${fn} returned a promise; in-process imports are synchronous`,
      );
    }
    if (iface === "compose") {
      if (!isU8(result)) this.fail("host-error", "compose.invoke did not return a Uint8Array");
      result = new Uint8Array(result); // a local copy: the embedder's buffer may be foreign or reused
    }
    this.check();
    return RESULT_TYPED.has(`${iface}.${fn}`) ? { tag: "ok", val: result } : result;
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
      return { code: p.code, message: p.message, minted: handed || RUNNER_CODES.has(p.code) };
    }
    if (e instanceof WebAssembly.RuntimeError) {
      return { code: "trap", message: e.message, minted: true };
    }
    return { code: "host-error", message: "the host failed during the call", minted: true };
  }
}

type Slot = { call?: Call };
type Spare = { inst: Awaited<ReturnType<RunnerComponent["instantiate"]>>; slot: Slot };

const failed = (code: string, message: string): { ok: false; error: RunnerError } => ({
  ok: false,
  error: { code, message, minted: true },
});

const timedOut = (): RunnerError => failed("timeout", "deadline exceeded").error;

export function createRunner(
  opts: { wasm?: RunnerSource; onLog?: (e: LogEntry) => void } = {},
): Runner {
  let component: Promise<RunnerComponent> | undefined;
  let closed = false;

  // The spare is built before any call, so its imports read the call it is later given through the slot.
  const build = async (): Promise<Spare> => {
    component ??= loadRunner(opts.wasm);
    const comp = component;
    try {
      await comp;
    } catch (e) {
      // Tampered bytes never improve on retry, so that failure stays cached; any other is retried.
      if (component === comp && !(e instanceof RunnerIntegrityError)) component = undefined;
      throw e;
    }
    if (closed) throw new Error("the runner is closed"); // a build finishing after close() is dropped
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
    const { onLog } = opts;
    const inst = await (await comp).instantiate({
      // An embedder's onLog bug is a recorded host failure, not an error to classify by its class.
      onLog:
        onLog &&
        ((e) => {
          try {
            // An async onLog's rejection must not go unhandled (Node exits on one by default).
            const r: unknown = onLog(e);
            if (r && typeof (r as PromiseLike<unknown>).then === "function")
              (r as PromiseLike<unknown>).then(undefined, () => {});
          } catch (err) {
            if (isOverflow(err)) slot.call?.fail("memory-limit", "call stack exhausted");
            else slot.call?.fail("host-error", "onLog failed in the host");
          }
        }),
      deadline: () => slot.call?.check(),
      plugin,
    });
    return { inst, slot };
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

  const run = async (
    frame: () => Uint8Array<ArrayBuffer>,
    imports: Imports | undefined,
    deadlineAt: number,
  ): Promise<Outcome<Uint8Array>> => {
    if (closed) return failed("unavailable", "the runner is closed");
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = frame();
    } catch (e) {
      if (e instanceof PayloadTooLargeError) return failed("payload-too-large", e.message);
      return failed("host-error", "the request could not be framed");
    }
    let spareInst: Spare;
    try {
      spareInst = await take();
    } catch (e) {
      if (closed) return failed("unavailable", "the runner is closed");
      // Only the class name, never the text: a source's error must not inject into the response.
      const name: unknown = e instanceof Error ? e.name : undefined;
      const n = typeof name === "string" && /^\w{1,64}$/.test(name) ? name : "Error";
      // Tampered bytes never improve on retry, so that is permanent (host-error), not a 503.
      return e instanceof RunnerIntegrityError
        ? failed("host-error", `the runner failed its integrity check (${n})`)
        : failed("unavailable", `the runner could not be built (${n})`);
    }
    if (closed) return failed("unavailable", "the runner is closed"); // closed while the build ran
    const { inst, slot } = spareInst;
    const call = new Call(imports ?? {}, deadlineAt);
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
      try {
        inst.end(); // flushes a trailing partial stderr line; a throwing onLog is recorded on the call
      } catch {}
      // A recorded failure wins, even one the verb swallowed or one end() just recorded.
      return call.failure ? { ok: false, error: call.outcome(undefined) } : result;
    } finally {
      slot.call = undefined;
    }
  };

  const utf8 = new TextEncoder();
  // Each UTF-16 unit is at least one UTF-8 byte, so a longer string is over the cap without encoding it.
  const encodeSource = (source: string) => {
    if (source.length > MAX_SOURCE_BYTES)
      throw new PayloadTooLargeError("script exceeds the source cap");
    return utf8.encode(source);
  };
  const badSource = failed("host-error", "the script source must be a string");
  const validate: Runner["validate"] = async (source) => {
    if (typeof source !== "string") return badSource;
    const r = await run(
      () => encodeFrame(FRAME_VALIDATE, encodeSource(source)),
      undefined,
      Number.POSITIVE_INFINITY,
    );
    return r.ok ? { ok: true, value: undefined } : r;
  };
  return {
    validate,
    invoke: async (source, input, o) => {
      try {
        if (typeof source !== "string") return badSource;
        const deadlineMs = o?.deadlineMs; // read once: a getter must not change between check and use
        const imports = o?.imports;
        if (
          !isU8(input) ||
          typeof deadlineMs !== "number" ||
          !Number.isFinite(deadlineMs) ||
          deadlineMs < 0
        ) {
          return failed(
            "host-error",
            "invoke needs a Uint8Array input and a finite deadlineMs >= 0",
          );
        }
        return await run(
          () => {
            // byteLength works across realms; checked first so an oversized input is never copied.
            if (input.byteLength > MAX_INPUT_BYTES)
              throw new PayloadTooLargeError("input exceeds the input cap");
            return encodeFrame(FRAME_RUN, encodeSource(source), new Uint8Array(input));
          },
          imports,
          performance.now() + deadlineMs,
        );
      } catch {
        return failed("host-error", "the host failed during the call");
      }
    },
    close: async () => {
      closed = true;
      spare = undefined;
    },
  };
}

// The in-process driver: a fresh component instance per call, plus one spare made ahead (ADR 0003), the
// per-call imports, the deadline and the `minted` bit. No node: imports, so it loads on any runtime.

import type { Root } from "../gen/js_runner.js";
import { encodeFrame, FRAME_RUN, FRAME_VALIDATE, PayloadTooLargeError } from "./frame.ts";
import {
  loadRunner,
  type PluginImports,
  pluginFunctions,
  type RunnerComponent,
  type RunnerSource,
} from "./load.ts";
import type { LogEntry } from "./stubs.ts";

export type RunnerError = { code: string; message: string; minted: boolean };
export type Outcome<T> = { ok: true; value: T } | { ok: false; error: RunnerError };
export type PropertyValue = { tag: "text"; val: string } | { tag: "json"; val: string };

// Imports are synchronous in process. To refuse, throw a plain `{code, message}`; any other throw is host-error.
export type Imports = {
  compose?: {
    // `remainingMs` is the tree's time left; the embedder runs the child under min(its own limit, this).
    invoke?(verb: string, input: Uint8Array, call: { remainingMs: number }): Uint8Array;
  };
  event?: { publish?(topic: string, name: string, data: string): void };
  llm?: { complete?(req: { connector: string; messages: unknown[] }): unknown };
  identity?: { subject?(): string | undefined; isAnonymous?(): boolean };
  object?: {
    get?(name: string): PropertyValue | undefined;
    set?(name: string, value: PropertyValue): void;
    setAt?(path: string, name: string, value: PropertyValue): void;
  };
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

// The state of one invocation, shared with the instance's import and clock stubs through its slot.
class Call {
  failure?: Failure; // host-detected: wins over whatever the verb returns or catches
  handed = new Map<string, string>(); // codes handed to the guest this call, with the message
  private imports: Record<string, Record<string, unknown> | undefined>;
  private deadlineAt: number;
  constructor(imports: Record<string, Record<string, unknown> | undefined>, deadlineAt: number) {
    this.imports = imports;
    this.deadlineAt = deadlineAt;
  }

  check() {
    if (performance.now() > this.deadlineAt) this.fail("timeout", "deadline exceeded");
  }

  private fail(code: string, message: string): never {
    this.failure ??= { code, message };
    throw this.hand(code, message);
  }

  private hand(code: string, message: string) {
    this.handed.set(code, message);
    return new PluginAbort(code, message);
  }

  dispatch(iface: string, fn: string, args: unknown[]): unknown {
    this.check();
    const target = this.imports[iface];
    const f = target?.[fn];
    if (typeof f !== "function")
      throw this.hand("unsupported-feature", `${iface}.${fn} is not supplied`);
    let result: unknown;
    try {
      if (iface === "compose")
        args = [...args, { remainingMs: this.deadlineAt - performance.now() }];
      result = f.apply(target, args);
    } catch (e) {
      if (e instanceof PluginAbort) throw e;
      const r = e as Partial<Failure> | null;
      if (typeof r?.code === "string" && typeof r.message === "string" && !(e instanceof Error)) {
        throw this.hand(r.code, r.message);
      }
      return this.fail("host-error", `${iface}.${fn} failed in the host`);
    }
    if (
      result instanceof Promise ||
      typeof (result as { then?: unknown } | null)?.then === "function"
    ) {
      Promise.resolve(result).catch(() => {}); // no unhandled rejection from a result we refuse
      this.fail(
        "host-error",
        `${iface}.${fn} returned a promise; in-process imports are synchronous`,
      );
    }
    this.check();
    return result;
  }

  // Maps whatever the instance threw to the structured error.
  outcome(e: unknown): RunnerError {
    if (this.failure) return { ...this.failure, minted: true };
    if (e instanceof PluginAbort) return { ...e.payload, minted: true };
    if (e instanceof RangeError) {
      return { code: "memory-limit", message: "call stack exhausted", minted: true };
    }
    const p = e instanceof Error && "payload" in e ? (e.payload as Failure) : undefined;
    if (p && typeof p.code === "string") {
      const recorded = this.handed.get(p.code);
      if (recorded !== undefined) return { code: p.code, message: recorded, minted: true };
      return { code: p.code, message: p.message, minted: RUNNER_CODES.has(p.code) };
    }
    return { code: "trap", message: e instanceof Error ? e.message : "trap", minted: true };
  }
}

type Slot = { call?: Call };
type Spare = { inst: Root; slot: Slot };

const failed = (code: string, message: string): { ok: false; error: RunnerError } => ({
  ok: false,
  error: { code, message, minted: true },
});

export function createRunner(
  opts: { wasm?: RunnerSource; onLog?: (e: LogEntry) => void } = {},
): Runner {
  let component: Promise<RunnerComponent> | undefined;
  let closed = false;

  // The spare is built before any call, so its imports read the call it is later given through the slot.
  const make = async (): Promise<Spare> => {
    component ??= loadRunner(opts.wasm);
    const slot: Slot = {};
    const plugin: PluginImports = {};
    for (const [iface, fns] of Object.entries(pluginFunctions)) {
      plugin[`rest-act:plugin/${iface}`] = Object.fromEntries(
        fns.map((fn) => [fn, (...args: unknown[]) => slot.call?.dispatch(iface, fn, args)]),
      );
    }
    const inst = await (await component).instantiate({
      onLog: opts.onLog,
      deadline: () => slot.call?.check(),
      plugin,
    });
    return { inst, slot };
  };
  let spare: Promise<Spare> | undefined;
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
      throw e;
    }
    const { inst, slot } = await take();
    const call = new Call(imports ?? {}, deadlineAt);
    slot.call = call;
    try {
      const value = inst.invoke(bytes);
      call.check();
      return { ok: true, value };
    } catch (e) {
      return { ok: false, error: call.outcome(e) };
    } finally {
      slot.call = undefined;
    }
  };

  const utf8 = new TextEncoder();
  const validate: Runner["validate"] = async (source) => {
    const r = await run(
      () => encodeFrame(FRAME_VALIDATE, utf8.encode(source)),
      undefined,
      Number.POSITIVE_INFINITY,
    );
    return r.ok ? { ok: true, value: undefined } : r;
  };
  return {
    validate,
    invoke: async (source, input, o) => {
      const r = await run(
        () => encodeFrame(FRAME_RUN, utf8.encode(source), input),
        o.imports,
        performance.now() + o.deadlineMs,
      );
      // The runner reports a parse failure on the run path as script-error; validate says syntax-error,
      // and a source that parses keeps its script-error.
      if (!r.ok && r.error.code === "script-error") {
        const v = await validate(source);
        if (!v.ok && v.error.code === "syntax-error") return v;
      }
      return r;
    },
    close: async () => {
      closed = true;
      spare = undefined;
    },
  };
}

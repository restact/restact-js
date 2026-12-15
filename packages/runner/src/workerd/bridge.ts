// The per-frame bridge of the workerd front (ADR 0026 and #314). One instance goes
// to the executor's session.run as its RpcTarget. The executor's messages and its RunResult are hostile input, so every
// message goes through dispatch.ts, as a thread's does in the scheduler, and the outcome is re-derived here.
// Pure and runtime-neutral: no node: import, and the RpcTarget base class is injected so this module loads off
// cloudflare:workers.
import { aborted, failed, isRefusal, isU8 } from "../call.ts";
import { type Breach, createDispatch, type Reply, WORKER_FAILED } from "../dispatch.ts";
import type { Outcome } from "../runner.ts";
import type { LogEntry } from "../stubs.ts";
import { decodeEnvelope } from "../wasmFrame.ts";
import { sha256Hex } from "./digest.ts";
import { createPollK } from "./pollk.ts";

export type FrameKind = "js" | "wr" | "cc";

export type BridgeEvent = {
  kind: "protocol-breach";
  slot: null;
  correlationId: string | null;
  classification: string;
  security: true;
};

export type BridgeOptions = {
  RpcTarget: new () => object;
  kind: FrameKind;
  // A js validate frame: it succeeds with no value.
  validate?: boolean;
  imports?: Record<string, Record<string, unknown> | undefined>;
  onLog?: (e: LogEntry) => unknown;
  deadlineAt: number;
  now: () => number;
  emit: (e: BridgeEvent) => void;
  correlationId?: string;
  // Runs once, when the frame settles by any route: the front clears its timer and signal listener here.
  onSettle?: () => void;
  // Called with true just before a compose import runs and with false when it returns, whether or not the frame has
  // settled: the front holds a composed frame's outcome until its own import is done.
  onCompose?: (open: boolean) => void;
};

export type FrameBridge = {
  target: object;
  outcome: Promise<Outcome<unknown>>;
  markSent(): void;
  // The front's timer or the call's signal fired.
  expire(): void;
  // The executor's RunResult arrived.
  finish(result: unknown): Promise<void>;
  // The front's own refusal before anything was sent: unavailable with the front's text, never an executor's.
  // `retryAfterMs` is the front's own figure (a spent or unreachable budget), never the executor's.
  refuse(message: string, retryAfterMs?: number): Promise<void>;
};

const HOST: Reply = { k: "host" };
const STOP = { stop: true } as const;
// The core sends Retry-After: 1 for an unavailable with no delay of its own, so the executor never picks one.
const UNAVAILABLE = "the executor was unavailable and nothing ran";
const LOG_FAILED = "onLog failed in the host";

const isObj = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);
// An own data property only: the executor's value prototype is never read.
const own = (o: object, k: string): unknown =>
  Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined;

export function createFrameBridge(o: BridgeOptions): FrameBridge {
  const d = createDispatch();
  // Every kind expects bytes: a js validate drops them, and a cc compile's envelope is decoded below.
  d.begin("bytes");
  let settled = false;
  let ran = false;
  let logFailed = false;
  let nextId = 1;
  let lastPoll = 0;
  let sentAt = o.now();
  let pollK: ReturnType<typeof createPollK> | undefined;
  let pending: ((r: Reply) => void) | undefined;
  let resolveOutcome!: (v: Outcome<unknown>) => void;
  const outcome = new Promise<Outcome<unknown>>((r) => {
    resolveOutcome = r;
  });

  // Runs once. A pending import is answered at once so the child unwinds now; the core's closure runs on and its
  // result is dropped (ADR 0023 section 5).
  const settle = (out: Outcome<unknown>) => {
    if (settled) return;
    settled = true;
    const p = pending;
    pending = undefined;
    p?.(HOST);
    try {
      o.onSettle?.();
    } catch {
      // the front's cleanup must not stop the frame from settling
    }
    resolveOutcome(out);
  };
  const hostFailed = () => failed("host-error", WORKER_FAILED);
  const breach = (why: Breach) => {
    if (settled) return;
    try {
      o.emit({
        kind: "protocol-breach",
        slot: null,
        correlationId: o.correlationId ?? null,
        classification: why,
        security: true,
      });
    } catch {
      // an event sink that throws must not keep the frame open
    }
    settle(hostFailed());
  };

  // Which messages a kind may send: js takes call, log and poll; wr call and log (the wasm runner reads no clock);
  // cc nothing.
  const allowed = (op: "call" | "log" | "poll") =>
    o.kind === "js" || (o.kind === "wr" && op !== "poll");

  // Own-property lookup: a function only on a prototype is unsupported. scheduler.ts reads target[fn] and so serves it;
  // the front takes the stricter rule so an imports object cannot expose inherited members to a child.
  const serve = async (iface: string, fn: string, args: unknown[]): Promise<Reply> => {
    const left = o.deadlineAt - o.now();
    if (left <= 0) {
      settle(aborted());
      return HOST;
    }
    if (logFailed) return HOST;
    try {
      const target = o.imports && own(o.imports, iface);
      const f = isObj(target) ? own(target, fn) : undefined;
      if (typeof f !== "function") return { k: "unsupported" };
      // compose gets the tree's time left; dispatch.ts allows the child no extra argument.
      const comp = iface === "compose";
      if (comp) o.onCompose?.(true);
      let v: unknown;
      try {
        v = await f.apply(target, comp ? [...args, { remainingMs: left }] : args);
      } finally {
        if (comp) o.onCompose?.(false);
      }
      // Only the view's own bytes cross, never its parent buffer. Anything else is copied so a function, a getter or a
      // shared reference never reaches the child; a value that cannot be cloned is answered host.
      return { k: "ok", v: isU8(v) ? new Uint8Array(v) : structuredClone(v) };
    } catch (e) {
      try {
        return isRefusal(e) ? { k: "refuse", code: e.code, message: e.message } : HOST; // never the host's own text
      } catch {
        return HOST;
      }
    }
  };

  const call = (iface: unknown, fn: unknown, args: unknown): Promise<Reply> => {
    if (settled) return Promise.resolve(HOST);
    if (!allowed("call")) {
      breach("malformed");
      return Promise.resolve(HOST);
    }
    // The child supplies the name and arguments only; the type and id are the bridge's own.
    const v = d.accept({ t: "bridge", id: nextId, iface, fn, args }, true);
    if (v.k === "breach") {
      breach(v.why);
      return Promise.resolve(HOST);
    }
    if (v.k !== "bridge") {
      breach("malformed");
      return Promise.resolve(HOST);
    }
    nextId++;
    ran = true;
    return new Promise<Reply>((resolve) => {
      pending = resolve;
      void serve(v.iface, v.fn, v.args).then((r) => {
        // Settled meanwhile: the pending import was already answered host, and this result is dropped.
        if (pending !== resolve) return;
        pending = undefined;
        d.replied(r, v.iface, v.fn);
        resolve(r);
      });
    });
  };

  const log = (line: unknown): void => {
    if (settled) return;
    if (!allowed("log")) {
      breach("malformed");
      return;
    }
    const v = d.accept({ t: "log", e: line }, true);
    if (v.k !== "log") {
      breach(v.k === "breach" ? v.why : "malformed");
      return;
    }
    ran = true;
    if (logFailed) return;
    try {
      const r: unknown = o.onLog?.(v.entry);
      // An async sink's rejection must not crash the host.
      if (r && typeof (r as PromiseLike<unknown>).then === "function")
        (r as PromiseLike<unknown>).then(undefined, () => {});
    } catch {
      logFailed = true; // fail closed, as the scheduler does
    }
  };

  const poll = (seq: unknown): { stop: true } | { stop: false; k: number } => {
    if (settled) return STOP;
    if (!allowed("poll")) {
      breach("malformed");
      return STOP;
    }
    if (pending) {
      breach("message-while-outstanding");
      return STOP;
    }
    if (seq !== lastPoll + 1) {
      breach("malformed");
      return STOP;
    }
    const t = o.now();
    if (t >= o.deadlineAt) {
      settle(aborted());
      return STOP;
    }
    lastPoll = seq as number;
    ran = true;
    pollK ??= createPollK({ sentAt, deadlineAt: o.deadlineAt });
    const a = pollK.answer(t);
    if (a.stop) settle(aborted());
    return a;
  };

  const sealed = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      breach("malformed");
      return fallback;
    }
  };

  // The class is built here so the frame's state stays in this closure: RPC reaches the three prototype methods only.
  class FrameTarget extends o.RpcTarget {
    call(iface: string, fn: string, args: unknown): Promise<Reply> {
      return sealed(() => call(iface, fn, args), Promise.resolve(HOST)).catch(() => HOST);
    }
    log(line: unknown): void {
      sealed(() => log(line), undefined);
    }
    poll(seq: unknown): { stop: true } | { stop: false; k: number } {
      return sealed(() => poll(seq), STOP);
    }
  }

  const derive = async (result: unknown): Promise<Outcome<unknown> | Breach> => {
    if (!isObj(result)) return "bad-outcome";
    const kind = own(result, "kind");
    if (kind === "error") {
      const code = own(result, "code");
      if (code === "unavailable")
        // A frame that sent anything may have written, so it is not a retryable unavailable.
        return ran ? hostFailed() : failed("unavailable", UNAVAILABLE);
      // The executor's text never reaches the caller.
      return code === "host-error" ? hostFailed() : "bad-outcome";
    }
    if (kind !== "result") return "bad-outcome";
    const v = d.accept({ t: "done", outcome: own(result, "value"), stray: false }, true);
    if (v.k === "breach") return v.why;
    if (v.k !== "done") return "bad-outcome";
    if (logFailed) return failed("host-error", LOG_FAILED);
    const out = v.outcome;
    if (!out.ok) return out;
    if (o.kind === "js") return o.validate ? { ok: true, value: undefined } : out;
    if (o.kind === "wr") return out;
    // cc: the front decodes and hashes the envelope; the core's checks take the four fields.
    const env = decodeEnvelope(out.value);
    if ((await sha256Hex(env.artifact)) !== env.hash) return "bad-outcome";
    return {
      ok: true,
      value: {
        artifactSha256: env.hash,
        imports: env.imports,
        functions: env.functions,
        artifact: new Uint8Array(env.artifact),
      },
    };
  };

  return {
    target: new FrameTarget(),
    outcome,
    markSent() {
      sentAt = o.now();
    },
    expire() {
      settle(aborted());
    },
    async refuse(message, retryAfterMs) {
      const out = failed("unavailable", message);
      settle(
        retryAfterMs === undefined ? out : { ok: false, error: { ...out.error, retryAfterMs } },
      );
    },
    async finish(result) {
      if (settled) return;
      let r: Outcome<unknown> | Breach;
      try {
        r = await derive(result);
      } catch {
        r = "bad-outcome";
      }
      // The frame settled while the envelope was hashed: the result is dropped.
      if (settled) return;
      if (typeof r === "string") breach(r);
      else settle(r);
    },
  };
}

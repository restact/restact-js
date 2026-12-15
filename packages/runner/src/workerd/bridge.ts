// The per-frame bridge of the workerd front (ADR 0026 and #314). One instance goes
// to the executor's session.run as its RpcTarget. The executor's messages and its RunResult are hostile input, so the
// frame host (../frameHost.ts) checks every message through dispatch.ts and re-derives the outcome; this wrapper keeps
// what is RPC-specific. Pure and runtime-neutral: no node: import, and the RpcTarget base class is injected so this
// module loads off cloudflare:workers.
import { failed } from "../call.ts";
import { type Breach, type Reply, WORKER_FAILED } from "../dispatch.ts";
import { createFrameHost, type FrameKind, type HostBreachEvent } from "../frameHost.ts";
import type { Outcome } from "../runner.ts";
import type { LogEntry } from "../stubs.ts";
import { createPollK } from "./pollk.ts";

export type { FrameKind };
export type BridgeEvent = HostBreachEvent;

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

const isObj = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);
// An own data property only: the executor's value prototype is never read.
const own = (o: object, k: string): unknown =>
  Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined;

export function createFrameBridge(o: BridgeOptions): FrameBridge {
  // Every kind expects bytes: a js validate drops them, and a cc compile's envelope is decoded by the host.
  const host = createFrameHost({ ...o, expect: "bytes" });
  let nextId = 1;
  let lastPoll = 0;
  let sentAt = o.now();
  let pollK: ReturnType<typeof createPollK> | undefined;

  const call = (iface: unknown, fn: unknown, args: unknown): Promise<Reply> =>
    // A breach settles the frame, so the id need not stay unspent on a refusal.
    host.call(nextId++, iface, fn, args);

  const poll = (seq: unknown): { stop: true } | { stop: false; k: number } => {
    if (host.settled) return STOP;
    if (!host.allowed("poll")) {
      host.breach("malformed");
      return STOP;
    }
    if (host.pending) {
      host.breach("message-while-outstanding");
      return STOP;
    }
    if (seq !== lastPoll + 1) {
      host.breach("malformed");
      return STOP;
    }
    const t = o.now();
    if (t >= o.deadlineAt) {
      host.expire();
      return STOP;
    }
    lastPoll = seq as number;
    host.markRan();
    pollK ??= createPollK({ sentAt, deadlineAt: o.deadlineAt });
    const a = pollK.answer(t);
    if (a.stop) host.expire();
    return a;
  };

  const sealed = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      host.breach("malformed");
      return fallback;
    }
  };

  // The class is built here so the frame's state stays in this closure: RPC reaches the three prototype methods only.
  class FrameTarget extends o.RpcTarget {
    call(iface: string, fn: string, args: unknown): Promise<Reply> {
      return sealed(() => call(iface, fn, args), Promise.resolve(HOST)).catch(() => HOST);
    }
    log(line: unknown): void {
      sealed(() => host.log(line), undefined);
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
        return host.ran ? failed("host-error", WORKER_FAILED) : failed("unavailable", UNAVAILABLE);
      // The executor's text never reaches the caller.
      return code === "host-error" ? failed("host-error", WORKER_FAILED) : "bad-outcome";
    }
    if (kind !== "result") return "bad-outcome";
    return host.deriveDone(own(result, "value"));
  };

  return {
    target: new FrameTarget(),
    outcome: host.outcome,
    markSent() {
      sentAt = o.now();
    },
    expire() {
      host.expire();
    },
    async refuse(message, retryAfterMs) {
      const out = failed("unavailable", message);
      host.settle(
        retryAfterMs === undefined ? out : { ok: false, error: { ...out.error, retryAfterMs } },
      );
    },
    async finish(result) {
      if (host.settled) return;
      let r: Outcome<unknown> | Breach;
      try {
        r = await derive(result);
      } catch {
        r = "bad-outcome";
      }
      // The frame settled while the envelope was hashed: finishWith drops the result.
      host.finishWith(r);
    },
  };
}

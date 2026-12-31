// One call over the external wire (ADR 0042 section 3). The front opens one WebSocket, reads the hello, compares it
// with the facts it pinned, sends the job, then serves the server's frames through its own frame host until the call
// settles. Every path that settles a call closes its socket. The server is hostile input throughout: its text reaches
// an event only as `untrustedHead`, escaped. No node: or cloudflare: import.
import { aborted, failed } from "../call.ts";
import { type Expect, type Reply, WORKER_FAILED } from "../dispatch.ts";
import type { PendingEvent } from "../events.ts";
import { createFrameHost, type FrameHost, type FrameKind } from "../frameHost.ts";
import { encodeResult, MAX_LIST_ITEMS } from "../process/frames.ts";
import type { Outcome } from "../runner.ts";
import type { LogEntry } from "../stubs.ts";
import type { Tree } from "../workerd/slots.ts";
import { type CallClock, upgrade as openUpgrade, type Upgrade, wireSocket } from "./carrier.ts";
import { shown } from "./shown.ts";
import { createStreamReader } from "./stream.ts";
import {
  ANSWER_TOO_LARGE_FIX,
  BACKING_OFF,
  BAD_HELLO,
  BAD_JOB_FIX,
  CONNECT_FAILED,
  OPERATOR_FIX,
  REFUSED_TEXT,
  SERVER_CHANGED,
  SERVER_CHANGED_FIX,
  SERVER_FULL,
} from "./texts.ts";
import {
  differingFields,
  type ExecutorHello,
  type ExternalJob,
  encodeExternalJob,
  type FromServer,
  MAX_JOB_MS,
  type PinnedFacts,
  type RefusedReason,
  selectFromServer,
} from "./wire.ts";

// A server whose clock is a millisecond ahead of the front's still gets the front's own timeout.
export const TIMEOUT_GRACE_MS = 1;
const HELLO_BOUND_MS = 5_000;

export type ConnectBackoff = {
  admit(): { k: "blocked"; retryAfterMs: number } | { k: "go"; token: number };
  failed(token: number): number; // the retryAfterMs the failed call reports
  connected(token: number): void;
};
export type ConnEvent =
  | { k: "frame"; frame: FromServer }
  | { k: "breach"; why: string }
  | { k: "end" };
export type Connection = {
  next(): Promise<ConnEvent>;
  send(bytes: Uint8Array): boolean;
  close(): void;
};
export type HelloRead =
  | { k: "hello"; hello: ExecutorHello; conn: Connection }
  | { k: "wire"; wire: number }
  | { k: "server-full" }
  | {
      k: "connect-failed";
      classification: "unreachable" | "upgrade" | "hello";
      why: "rejected" | "bound" | "status" | "no-socket" | "extension" | undefined;
      status: number | undefined;
      message: string | undefined;
      reference: string | undefined;
    }
  | { k: "bad-hello"; why: "malformed" | "over its cap" | "another frame first" }
  | { k: "refused"; reason: RefusedReason }
  | { k: "deadline" };

// Every field is set, as in every connect-failed result, so none is read from Object.prototype.
const NO_HELLO: HelloRead = {
  k: "connect-failed",
  classification: "hello",
  why: undefined,
  status: undefined,
  message: undefined,
  reference: undefined,
};

type HandshakeOptions = { deadlineAt: number; signal?: AbortSignal; clock: CallClock };

// Runs synchronously in the turn the hello frame arrives, so a close queued right behind the hello cannot stop the job
// from leaving.
type HelloHook = (hello: ExecutorHello, conn: Connection) => void;

function openHello(
  open: Upgrade,
  given: HandshakeOptions,
  onHello: HelloHook | undefined,
): Promise<HelloRead> {
  // An absent signal, and an absent field of the upgrade's answer below, must not be read from Object.prototype.
  const o: HandshakeOptions = Object.assign(Object.create(null), given);
  const { clock } = o;
  return openUpgrade(open, o).then((answer): Promise<HelloRead> | HelloRead => {
    const up: typeof answer = Object.assign(Object.create(null), answer);
    if (up.k === "deadline") return { k: "deadline" };
    if (up.k === "server-full") return { k: "server-full" };
    if (up.k === "failed") {
      return {
        k: "connect-failed",
        classification: up.why === "rejected" || up.why === "bound" ? "unreachable" : "upgrade",
        why: up.why,
        status: up.status,
        message: up.message,
        reference: up.reference,
      };
    }
    return new Promise<HelloRead>((resolve) => {
      const left = o.deadlineAt - clock.now();
      const bound = Math.min(HELLO_BOUND_MS, left);
      const queue: ConnEvent[] = [];
      let waiter: ((e: ConnEvent) => void) | undefined;
      let ended = false;
      let decided = false;
      let dead = false;
      let timer: unknown;
      const reader = createStreamReader("front-hello");

      const push = (e: ConnEvent): void => {
        if (e.k === "end") ended = true;
        const w = waiter;
        if (w) {
          waiter = undefined;
          w(e);
        } else queue.push(e);
      };
      const carrier = wireSocket(up.socket, (e) => {
        if (dead) return;
        if (e.k === "end") {
          if (!decided) finish(NO_HELLO);
          else push({ k: "end" });
          return;
        }
        if (e.k === "breach") {
          if (!decided) finish({ k: "bad-hello", why: "malformed" });
          else {
            dead = true;
            push({ k: "breach", why: e.why });
          }
          return;
        }
        reader.push(e.bytes);
        for (;;) {
          const r = reader.next();
          if (r.k === "more") return;
          if (r.k === "breach") {
            if (!decided) {
              finish({
                k: "bad-hello",
                why:
                  r.why === "over-cap"
                    ? "over its cap"
                    : r.why === "bad-frame-type"
                      ? "another frame first"
                      : "malformed",
              });
            } else push({ k: "breach", why: r.why });
            dead = true;
            return;
          }
          const fr = selectFromServer(r.frame);
          if (decided) {
            push({ k: "frame", frame: fr });
            // Nothing after the call's last frame is read, decoded or queued.
            if (fr.k === "refused" || (fr.k === "message" && fr.m.t === "done")) dead = true;
            if (dead) return;
            continue;
          }
          if (fr.k === "hello") {
            reader.setPhase("front-call");
            decided = true;
            clear();
            try {
              onHello?.(fr.hello, conn);
            } catch {
              // a hook that throws leaves the hello to its caller
            }
            resolve({ k: "hello", hello: fr.hello, conn });
          } else if (fr.k === "wire") finish({ k: "wire", wire: fr.wire });
          else if (fr.k === "refused") finish({ k: "refused", reason: fr.reason });
          else if (fr.k === "breach")
            finish({
              k: "bad-hello",
              why:
                fr.why === "over-cap"
                  ? "over its cap"
                  : fr.why === "bad-frame-type"
                    ? "another frame first"
                    : "malformed",
            });
          else finish({ k: "bad-hello", why: "another frame first" });
          return;
        }
      });
      const conn: Connection = {
        next() {
          const q = queue.shift();
          if (q) return Promise.resolve(q);
          if (ended) return Promise.resolve({ k: "end" });
          return new Promise<ConnEvent>((r) => {
            waiter = r;
          });
        },
        send: (bytes) => carrier.send(bytes),
        close() {
          carrier.close();
          // A reader waiting on this connection learns it is over.
          ended = true;
          const w = waiter;
          waiter = undefined;
          w?.({ k: "end" });
        },
      };
      const onAbort = (): void => finish({ k: "deadline" });
      const clear = (): void => {
        clock.clearTimeout(timer);
        o.signal?.removeEventListener("abort", onAbort);
      };
      // Every result but the hello leaves nothing open.
      const finish = (r: HelloRead): void => {
        if (decided) return;
        decided = true;
        dead = true;
        clear();
        carrier.close();
        resolve(r);
      };
      if (bound <= 0 || o.signal?.aborted) {
        finish({ k: "deadline" });
        return;
      }
      timer = clock.setTimeout(() => finish(bound === left ? { k: "deadline" } : NO_HELLO), bound);
      o.signal?.addEventListener("abort", onAbort, { once: true });
    });
  });
}

export function openAndReadHello(open: Upgrade, o: HandshakeOptions): Promise<HelloRead> {
  return openHello(open, o, undefined);
}

export type CallOp =
  | { k: "invoke"; source: string; input: Uint8Array }
  | { k: "validate"; source: string }
  | { k: "compile"; component: Uint8Array; recompile: boolean }
  | {
      k: "wasm-invoke";
      artifact: Uint8Array;
      expectedSha256: string;
      fuel: number;
      memoryBytes: number;
      input: Uint8Array;
    };
export type CallSpec = {
  op: CallOp;
  limitMs: number;
  http: boolean;
  heapBytes?: number;
  tree?: Tree;
  correlationId?: string;
  imports?: Record<string, Record<string, unknown> | undefined>;
  onLog?: (e: LogEntry) => unknown;
  signal?: AbortSignal;
};
export type CallContext = {
  open: Upgrade;
  clock: CallClock;
  pinned: PinnedFacts;
  emit: (e: PendingEvent) => void;
  backoff: ConnectBackoff;
};

const unavailable = (message: string, retryAfterMs?: number): Outcome<unknown> => {
  const out = failed("unavailable", message);
  if (retryAfterMs !== undefined) out.error.retryAfterMs = retryAfterMs;
  return out;
};
const hostFailed = (): Outcome<unknown> => failed("host-error", WORKER_FAILED);

const kindOf = (op: CallOp): { kind: FrameKind; expect: Expect; validate: boolean } => {
  switch (op.k) {
    case "invoke":
      return { kind: "js", expect: "bytes", validate: false };
    case "validate":
      return { kind: "js", expect: "none", validate: true };
    case "compile":
      return { kind: "cc", expect: "envelope", validate: false };
    case "wasm-invoke":
      return { kind: "wr", expect: "bytes", validate: false };
  }
};

// The value of one differing field, as the hello carried it.
const helloValue = (h: ExecutorHello, name: string): string => {
  const dot = name.indexOf(".");
  const v =
    dot < 0
      ? (h as unknown as Record<string, unknown>)[name]
      : (h.containment as unknown as Record<string, unknown>)[name.slice(dot + 1)];
  return String(v);
};

export async function runCall(given: CallSpec, ctx: CallContext): Promise<Outcome<unknown>> {
  const ref: { cleanup: (() => void) | undefined } = { cleanup: undefined };
  try {
    // The driver leaves absent fields off. With no prototype, the reads below find nothing on Object.prototype.
    const spec: CallSpec = Object.assign(Object.create(null), given);
    return await run(spec, ctx, ref);
  } catch {
    ref.cleanup?.();
    return hostFailed();
  }
}

async function run(
  spec: CallSpec,
  ctx: CallContext,
  ref: { cleanup: (() => void) | undefined },
): Promise<Outcome<unknown>> {
  const { clock, backoff } = ctx;
  const admitted = backoff.admit();
  if (admitted.k === "blocked") return unavailable(BACKING_OFF, admitted.retryAfterMs);
  const token = admitted.token;
  const deadlineAt = clock.now() + spec.limitMs;
  const ctl = new AbortController();
  const correlationId = spec.correlationId ?? null;
  const event = (
    kind: PendingEvent["kind"],
    classification: string,
    extra: { fix?: string; untrustedHead?: string } = {},
  ): void => {
    const e: PendingEvent = {
      kind,
      slot: null,
      correlationId,
      classification,
      security: false,
      ...extra,
    };
    try {
      ctx.emit(e);
    } catch {
      // an event sink that throws touches no call
    }
  };

  let host: FrameHost | undefined;
  // Resolves when the latest compose import returns.
  let composed: Promise<void> | undefined;
  let returned = (): void => {};
  let conn: Connection | undefined;
  let timer: unknown;
  const expire = (): void => {
    ctl.abort();
    host?.expire();
  };
  const arm = (): void => {
    const left = deadlineAt - clock.now();
    timer = clock.setTimeout(
      () => {
        if (clock.now() >= deadlineAt) expire();
        else arm();
      },
      Math.max(0, Math.min(left, MAX_JOB_MS)),
    );
  };
  const cleanup = (): void => {
    clock.clearTimeout(timer);
    spec.signal?.removeEventListener("abort", expire);
    conn?.close();
  };
  ref.cleanup = cleanup;
  arm();
  spec.signal?.addEventListener("abort", expire, { once: true });
  if (spec.signal?.aborted) expire();

  let changed: readonly string[] | undefined;
  let noTime = false;
  let notSent = false;
  const hook: HelloHook = (hello, c) => {
    conn = c;
    const now = clock.now();
    if (ctl.signal.aborted || deadlineAt - now <= 0) {
      noTime = true;
      return;
    }
    const diff = differingFields(ctx.pinned, hello);
    if (diff.length > 0) {
      changed = diff;
      return;
    }
    const k = kindOf(spec.op);
    const h = createFrameHost({
      kind: k.kind,
      validate: k.validate,
      expect: k.expect,
      ...(spec.imports === undefined ? {} : { imports: spec.imports }),
      ...(spec.onLog === undefined ? {} : { onLog: spec.onLog }),
      deadlineAt,
      now: clock.now,
      emit: (e) => ctx.emit(e),
      ...(spec.correlationId === undefined ? {} : { correlationId: spec.correlationId }),
      onSettle: cleanup,
      onCompose: (open) => {
        if (!open) returned();
        else
          composed = new Promise<void>((resolve) => {
            returned = resolve;
          });
      },
    });
    host = h;
    const sent = sendJob(spec, deadlineAt, now, c);
    if (sent === "over") h.settle(hostFailed());
    else if (sent === "failed") {
      notSent = true;
      h.settle(hostFailed());
    }
  };

  let read: HelloRead;
  try {
    read = await openHello(ctx.open, { deadlineAt, signal: ctl.signal, clock }, hook);
  } catch {
    cleanup();
    return hostFailed();
  }
  const early = (out: Outcome<unknown>): Outcome<unknown> => {
    cleanup();
    return out;
  };
  switch (read.k) {
    case "deadline":
      return early(failed("timeout", "deadline exceeded"));
    case "server-full":
      event("start-failed", "server-full");
      return early(unavailable(SERVER_FULL));
    case "connect-failed": {
      const retry = backoff.failed(token);
      const parts: string[] = [];
      if (read.status !== undefined) parts.push(`status=${String(read.status)}`);
      if (read.message) parts.push(`message=${read.message}`);
      if (read.reference) parts.push(`reference=${read.reference}`);
      event(
        "start-failed",
        read.classification,
        parts.length ? { untrustedHead: shown(parts.join(" ")) } : {},
      );
      return early(unavailable(CONNECT_FAILED, retry));
    }
    case "bad-hello":
      event("start-failed", "hello");
      return early(unavailable(BAD_HELLO));
    case "refused":
      return early(refusedOutcome(read.reason, event));
    case "wire":
      backoff.connected(token);
      event("start-failed", "server-changed", {
        fix: `differing fields: wire; ${SERVER_CHANGED_FIX}`,
        untrustedHead: shown(`wire=${String(read.wire)}`),
      });
      return early(unavailable(SERVER_CHANGED));
    case "hello":
      break;
  }
  backoff.connected(token);
  if (changed) {
    event("start-failed", "server-changed", {
      fix: `differing fields: ${changed.join(", ")}; ${SERVER_CHANGED_FIX}`,
      untrustedHead: shown(changed.map((n) => `${n}=${helloValue(read.hello, n)}`).join(" ")),
    });
    return early(unavailable(SERVER_CHANGED));
  }
  if (noTime) return early(failed("timeout", "deadline exceeded"));
  const h = host;
  const c = read.conn;
  if (h === undefined) return early(hostFailed());
  if (notSent) {
    // Nothing left the front: the connect is what failed.
    event("start-failed", "hello");
    return unavailable(CONNECT_FAILED, backoff.failed(token));
  }
  void pump(h, c, deadlineAt, clock, event);
  if (spec.tree?.nested !== true) return h.outcome;
  // A composed frame answers its caller only once its own compose import has returned, so the caller stays suspended
  // while anything the frame started could still run.
  return h.outcome.then(async (out) => {
    await composed;
    return out;
  });
}

function sendJob(
  spec: CallSpec,
  deadlineAt: number,
  now: number,
  conn: Connection,
): "sent" | "failed" | "over" {
  const ms = Math.min(deadlineAt - now, MAX_JOB_MS);
  const o = spec.op;
  const op: ExternalJob["op"] =
    o.k === "invoke"
      ? { k: "invoke", source: o.source, input: o.input, ms }
      : o.k === "validate"
        ? { k: "validate", source: o.source }
        : o.k === "compile"
          ? { k: "compile", component: o.component, recompile: o.recompile }
          : {
              k: "wasm-invoke",
              artifact: o.artifact,
              expectedSha256: o.expectedSha256,
              fuel: o.fuel,
              memoryBytes: o.memoryBytes,
              input: o.input,
              ms,
            };
  const job: ExternalJob = { http: spec.http, log: spec.onLog !== undefined, op };
  if (spec.heapBytes !== undefined) job.heapBytes = spec.heapBytes;
  if (spec.tree !== undefined) job.tree = spec.tree;
  if (spec.correlationId !== undefined) job.correlationId = spec.correlationId;
  const enc = encodeExternalJob(job);
  if (!enc.ok) return "over";
  return conn.send(enc.bytes) ? "sent" : "failed";
}

type Emit = (
  kind: PendingEvent["kind"],
  classification: string,
  extra?: { fix?: string; untrustedHead?: string },
) => void;

function refusedOutcome(reason: RefusedReason, event: Emit): Outcome<unknown> {
  event(
    "start-failed",
    `refused-${reason}`,
    reason === "operator"
      ? { fix: OPERATOR_FIX }
      : reason === "bad-job"
        ? { fix: BAD_JOB_FIX }
        : {},
  );
  return unavailable(REFUSED_TEXT[reason]);
}

// Pulls the connection until the call settles. Calls are served without awaiting them, so a close that follows is seen
// while a closure still runs.
async function pump(
  host: FrameHost,
  conn: Connection,
  deadlineAt: number,
  clock: CallClock,
  event: Emit,
): Promise<void> {
  try {
    while (!host.settled) {
      const ev = await conn.next();
      if (host.settled) return;
      if (ev.k === "breach") {
        host.breach(ev.why);
        return;
      }
      if (ev.k === "end") {
        event("executor-lost", host.served ? "import-served" : "no-import-served");
        host.settle(hostFailed());
        return;
      }
      const fr = ev.frame;
      if (fr.k === "breach") {
        host.breach(fr.why);
        return;
      }
      if (fr.k === "refused") {
        if (host.ran) host.breach("refused-late");
        else host.settle(refusedOutcome(fr.reason, event));
        return;
      }
      if (fr.k !== "message") {
        host.breach("bad-frame-type");
        return;
      }
      const m = fr.m;
      if (m.t === "bridge") {
        serve(host, conn, event, m.id, m.iface, m.fn, m.args);
      } else if (m.t === "log") {
        host.log(m.e);
      } else {
        const r = await host.deriveDone(m.outcome);
        if (typeof r !== "string" && !r.ok) {
          const code = r.error.code;
          if (code === "unavailable") {
            host.finishWith(hostFailed());
            return;
          }
          if (code === "timeout" && clock.now() >= deadlineAt - TIMEOUT_GRACE_MS) {
            host.finishWith(aborted());
            return;
          }
        }
        host.finishWith(r);
        return;
      }
    }
  } catch {
    host.settle(hostFailed());
  }
}

function serve(
  host: FrameHost,
  conn: Connection,
  event: Emit,
  id: number,
  iface: string,
  fn: string,
  args: unknown,
): void {
  host.call(id, iface, fn, args).then(
    (reply: Reply) => {
      // Settled meanwhile: the socket is closed and nothing more is sent.
      if (host.settled) return;
      // The server reads at most this many list items and takes more as a protocol breach.
      const enc = encodeResult(id, reply, iface, fn, { maxItems: MAX_LIST_ITEMS });
      if (enc.fellBack === null) {
        conn.send(enc.bytes);
        return;
      }
      // Dispatch let only the WIT's own names through, so the classification is never the server's text.
      if (enc.fellBack === "over-cap")
        event("answer-too-large", `${iface}.${fn}`, { fix: ANSWER_TOO_LARGE_FIX });
      // A reply that does not fit is the front's failure, not the server's.
      host.settle(hostFailed());
    },
    () => host.settle(hostFailed()),
  );
}

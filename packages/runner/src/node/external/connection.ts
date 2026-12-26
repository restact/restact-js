// One connection of the executor server, from its 101 to its end (ADR 0042 sections 2, 3, 8 and 9), as a machine over a
// socket, a pool and a clock. The client is hostile: it can send anything, stop sending, or stop reading. No method
// throws, since an exception in a socket handler ends the process and every call in it. No node: and no ws import.
import type { Reply } from "../../dispatch.ts";
import type { PendingEvent } from "../../events.ts";
import type { CallClock } from "../../external/carrier.ts";
import type { ForwardedCall, ForwardingPool, PoolOutcome } from "../../external/pool.ts";
import {
  createStreamReader,
  cutMessages,
  MAX_MESSAGE_BYTES,
  type Phase,
} from "../../external/stream.ts";
import {
  CAP,
  type ExternalJob,
  encodeRefused,
  MAX_JOB_MS,
  selectFromFront,
} from "../../external/wire.ts";
import type { Forwarder, LogLine } from "../../forwarding.ts";
import { encodeCall, encodeLog } from "../../process/frames.ts";
import { doneFrameFor } from "../../process/job.ts";
import type { Received, Unsent } from "./budget.ts";

export const JOB_WAIT_MS = 5_000; // the hello to the whole job
export const MARGIN_MS = 250; // the pool's deadline past the front's, so the front's timer is the one that fires
export const LIMIT_GRACE_MS = 5_000; // the pool's deadline to the connection's end

export type ServerSocket = {
  send(part: Uint8Array, sent: () => void): void; // one binary message; sent() once it has left the process
  close(code: number): void; // the closing handshake, after what was sent
  terminate(): void; // ends the socket now
};
export type ConnectionDeps = Readonly<{
  socket: ServerSocket;
  pool: ForwardingPool;
  hello: Uint8Array; // the encoded frame
  received: Received;
  unsent: Unsent;
  clock: CallClock;
  emit(e: PendingEvent): void;
}>;
export type ServerConnection = {
  message(data: Uint8Array, isBinary: boolean): void;
  failed(code: string | undefined): void; // the socket's error event, with its code
  closed(): void; // the socket's close event
};

type Expect = "bytes" | "none" | "envelope";
type State =
  | { k: "job" } // the hello is sent and the job is not whole
  | { k: "idle" } // the pool has the job
  | { k: "result"; id: number; iface: string; fn: string; resolve: (r: Reply) => void } // one call is outstanding
  | { k: "over" };
const PHASE: Readonly<Record<Exclude<State["k"], "over">, Phase>> = {
  job: "server-job",
  idle: "server-idle",
  result: "server-result",
};

const HOST: Reply = Object.freeze({ k: "host" });
const POOL_FAILED: PoolOutcome<never> = {
  ok: false,
  error: { code: "host-error", message: "the executor server's pool call failed", minted: true },
};

export function openConnection(d: ConnectionDeps): ServerConnection {
  const reader = createStreamReader("server-job");
  const ledger = d.unsent.entry();
  const key = {}; // this connection's line in the received ledger
  const abort = new AbortController();
  let state: State = { k: "job" };
  let timer: { handle: unknown } | undefined; // the job wait, then the job's limit
  let correlationId: string | null = null;
  let calls = 0;
  let spoke = false; // a call or log frame has gone out, so a child had the job

  const over = (): boolean => state.k === "over";
  // The state and the tags the reader accepts change together.
  const go = (next: Exclude<State, { k: "over" }>): void => {
    state = next;
    reader.setPhase(PHASE[next.k]);
  };

  const disarm = (): void => {
    if (timer) d.clock.clearTimeout(timer.handle);
    timer = undefined;
  };
  const arm = (ms: number, fire: () => void): void => {
    disarm();
    timer = { handle: d.clock.setTimeout(fire, ms) };
  };

  const report = (e: PendingEvent): void => {
    try {
      d.emit(e);
    } catch {
      // a sink that throws ends nothing else
    }
  };
  const event = (kind: PendingEvent["kind"], classification: string): PendingEvent => ({
    kind,
    slot: null,
    correlationId,
    classification,
    security: kind === "protocol-breach",
  });
  const lost = () => event("executor-lost", "buffer-full");

  // "terminate", or the code of a closing handshake.
  const shut = (how: number | "terminate"): void => {
    try {
      if (how === "terminate") d.socket.terminate();
      else d.socket.close(how);
    } catch {
      // the socket's close event follows or the socket is already gone
    }
  };

  // The one place a connection ends. Without `how` the socket is already closed. Only the first call does anything.
  const end = (how?: number | "terminate", e?: PendingEvent): void => {
    const was = state;
    if (was.k === "over") return;
    state = { k: "over" }; // first: an abort listener may call back in
    disarm();
    reader.close();
    d.received.drop(key);
    abort.abort(); // before the answer below, so the pool sees an ended call and not a verb to go on with
    if (was.k === "result") was.resolve(HOST);
    if (how !== undefined) shut(how);
    if (e) report(e);
  };
  const breach = (why: string): void => end("terminate", event("protocol-breach", why));

  // The one place that sends. False when the connection ended instead.
  const send = (frame: Uint8Array): boolean => {
    const parts = cutMessages(frame);
    if (!ledger.add(frame.length, parts.length)) {
      end("terminate", lost());
      return false;
    }
    try {
      for (const part of parts) d.socket.send(part, () => ledger.sent(part.length));
    } catch {
      end("terminate");
      return false;
    }
    return true;
  };

  // done or refused. Its bytes stay in the ledger until read or until the socket closes, and may be evicted.
  const last = (frame: Uint8Array): void => {
    if (!send(frame)) return;
    ledger.finished(() => {
      shut("terminate");
      report(lost());
    });
    end(1000);
  };

  // False when this connection's bytes passed the server's budget, which ends it.
  const fits = (): boolean => {
    if (d.received.set(key, reader.allocated)) return true;
    if (state.k === "job") last(encodeRefused("queue-full"));
    else end(1013, lost());
    return false;
  };

  const forward: Forwarder = (iface, fn, args) =>
    new Promise<Reply>((resolve) => {
      if (state.k !== "idle") return resolve(HOST);
      const call = encodeCall(calls + 1, iface, fn, args);
      if (!call.ok) return resolve(HOST);
      // Recorded before it is sent, so a send that ends the connection answers it.
      go({ k: "result", id: ++calls, iface, fn, resolve });
      spoke = true;
      send(call.bytes);
    });

  const rawLog = (line: LogLine): void => {
    if (over()) return;
    // The front refuses a longer log frame, and LogLine promises no length.
    const log = encodeLog(line, { maxFrameBytes: CAP.log });
    // The pool fails the call closed when its sink throws.
    if (!log.ok) throw new Error("restact: a log line does not fit its frame");
    spoke = true;
    send(log.bytes);
  };

  const settle = (outcome: PoolOutcome<unknown>, expect: Expect): void => {
    if (over()) return;
    // The front reads a done with a call outstanding as a breach, and this is only a slow import.
    if (state.k === "result") {
      end("terminate");
      return;
    }
    try {
      const error = outcome.ok ? undefined : outcome.error;
      const reason =
        !spoke && error?.code === "unavailable" && Object.hasOwn(error, "reason")
          ? error.reason
          : undefined;
      last(reason === undefined ? doneFrameFor(outcome, expect) : encodeRefused(reason));
    } catch {
      end("terminate");
    }
  };

  // Nothing made here may close over the job: its source, input and artifact are the pool's once it has them.
  const launch = (job: ExternalJob): void => {
    const expect = expectOf(job.op.k);
    const call: ForwardedCall = {
      signal: abort.signal,
      http: job.http,
      forwarding: { forward, rawLog, log: job.log },
    };
    if (job.heapBytes !== undefined) call.heapBytes = job.heapBytes;
    if (job.tree !== undefined) call.tree = job.tree;
    if (job.correlationId !== undefined) call.correlationId = job.correlationId;
    let deadlineMs = 0;
    // validate and compile have no limit of their own: the pool bounds them, and they call no import.
    if (job.op.k === "invoke" || job.op.k === "wasm-invoke") {
      deadlineMs = Math.min(job.op.ms + MARGIN_MS, MAX_JOB_MS);
      arm(Math.min(deadlineMs + LIMIT_GRACE_MS, MAX_JOB_MS), () => end("terminate"));
    }
    let outcome: Promise<PoolOutcome<unknown>>;
    try {
      outcome = Promise.resolve(callPool(d.pool, job.op, call, deadlineMs));
    } catch (e) {
      outcome = Promise.reject(e);
    }
    outcome.then(
      (o) => settle(o, expect),
      () => settle(POOL_FAILED, expect),
    );
  };

  // Reads every frame that is whole. Returns the job if one arrived.
  const read = (): ExternalJob | undefined => {
    let job: ExternalJob | undefined;
    while (!over()) {
      const r = reader.next();
      if (r.k === "more") return job;
      if (r.k === "breach") {
        breach(r.why);
      } else if (state.k === "result") {
        const { id, iface, fn, resolve } = state;
        const f = selectFromFront(r.frame, { k: "result", id, iface, fn });
        if (f.k === "result") {
          go({ k: "idle" });
          resolve(f.reply);
        } else breach(f.k === "breach" ? f.why : "bad-frame-type");
      } else {
        // The reader gives no frame while idle, so this is the job.
        const f = selectFromFront(r.frame, { k: "job" });
        if (f.k === "job") {
          job = f.job;
          disarm();
          correlationId = job.correlationId ?? null;
          go({ k: "idle" });
        } else if (f.k === "bad-job") last(encodeRefused("bad-job"));
        else breach(f.k === "breach" ? f.why : "bad-frame-type");
      }
    }
    return undefined;
  };

  // Armed before the hello is sent, so a failed send leaves no timer.
  arm(JOB_WAIT_MS, () => end("terminate", event("start-failed", "job-wait")));
  send(d.hello);

  return {
    message(data, isBinary) {
      if (over()) return;
      try {
        if (!isBinary) return breach("text-message");
        if (data.length > MAX_MESSAGE_BYTES) return breach("message-too-large");
        reader.push(data);
        if (!fits()) return;
        const job = read();
        if (over() || !fits()) return;
        // Called only once the bytes behind the job are read, so none of them can answer a call it makes.
        if (job) launch(job);
      } catch {
        end("terminate");
      }
    },
    failed(code) {
      // ws names its own refusals WS_ERR_; any other code is a lost socket.
      if (code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") breach("message-too-large");
      else if (typeof code === "string" && code.startsWith("WS_ERR_")) breach("bad-message");
      else end("terminate");
    },
    closed() {
      end();
      ledger.drop();
    },
  };
}

const expectOf = (op: ExternalJob["op"]["k"]): Expect =>
  op === "validate" ? "none" : op === "compile" ? "envelope" : "bytes";

function callPool(
  pool: ForwardingPool,
  op: ExternalJob["op"],
  call: ForwardedCall,
  deadlineMs: number,
): Promise<PoolOutcome<unknown>> {
  switch (op.k) {
    case "invoke":
      return pool.invoke(op.source, op.input, { ...call, deadlineMs });
    case "validate":
      return pool.validate(op.source, call);
    case "compile":
      return pool.wasmVerbs.compile(op.component, { ...call, recompile: op.recompile });
    case "wasm-invoke": {
      const { expectedSha256, fuel, memoryBytes } = op;
      const o = { ...call, deadlineMs, expectedSha256, fuel, memoryBytes };
      return pool.wasmVerbs.invoke(op.artifact, op.input, o);
    }
  }
}

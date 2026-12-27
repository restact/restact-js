// Fakes for the external front's tests (ADR 0042 slices X2b and X2c): a WebSocket as workerd hands it over, a service
// binding that records every fetch, and a scripted executor server that answers in the pool interface's types.
import type { Expect, Reply } from "../src/dispatch.ts";
import type { Upgrade } from "../src/external/carrier.ts";
import type { Forwarding, ForwardingPool, PoolOutcome } from "../src/external/pool.ts";
import { createStreamReader } from "../src/external/stream.ts";
import {
  type ExecutorHello,
  type ExternalJob,
  encodeRefused,
  encodeServerHello,
  type RefusedReason,
  selectFromFront,
} from "../src/external/wire.ts";
import {
  build,
  type Encoded,
  encodeCall,
  encodeDone,
  encodeLog,
  type LogLine,
} from "../src/process/frames.ts";
import type { RawFrame } from "../src/process/reader.ts";
import { type FakeClock, flush } from "./scheduler-helpers.ts";

type Listener = (ev: { data?: unknown }) => void;

export class FakeSocket {
  binaryType = "blob";
  acceptCalls = 0;
  accepted = false;
  sent: Uint8Array[] = [];
  closes: { code?: number; reason?: string }[] = [];
  sendThrows = false;
  acceptThrows = false;
  // Hooks for a scripted server: the front's send and close, seen as the server would see them.
  onSend?: (data: Uint8Array) => void;
  onClose?: () => void;
  #listeners = new Map<string, Listener[]>();
  #closed = false;
  accept(): void {
    if (this.acceptThrows) throw new Error("accept failed");
    this.acceptCalls++;
    this.accepted = true;
  }
  send(data: Uint8Array): void {
    if (this.#closed) throw new Error("send after close");
    if (this.sendThrows) throw new Error("send failed");
    this.sent.push(data);
    this.onSend?.(data);
  }
  close(code?: number, reason?: string): void {
    // workerd refuses close() on a socket that was never accepted, so a front must accept before it closes.
    if (!this.accepted)
      throw new Error("You must call one of accept() or addEventListener() before close()");
    this.#closed = true;
    this.closes.push({ code, reason });
    this.onClose?.();
  }
  addEventListener(type: string, fn: Listener): void {
    const l = this.#listeners.get(type) ?? [];
    l.push(fn);
    this.#listeners.set(type, l);
  }
  // Events arrive on a later turn, as they do in workerd, never inside the call that caused them.
  deliver(type: string, ev: { data?: unknown } = {}): Promise<void> {
    for (const fn of this.#listeners.get(type) ?? []) queueMicrotask(() => fn(ev));
    return flush();
  }
  message(bytes: Uint8Array | string): Promise<void> {
    const data = typeof bytes === "string" ? bytes : bytes.slice().buffer;
    return this.deliver("message", { data });
  }
  remoteClose(): Promise<void> {
    return this.deliver("close", {});
  }
}

export type FetchCall = { url: string; init: Record<string, unknown> };
export type FakeBinding = { fetch: (url: string, init: never) => unknown; calls: FetchCall[] };

// answer runs once per fetch and may throw, return a value or return a promise.
export function fakeBinding(answer: (init: { signal: AbortSignal }) => unknown): FakeBinding {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetch(url: string, init: never) {
      calls.push({ url, init });
      return answer(init);
    },
  };
}

export const upgraded = (socket: unknown, headers: Record<string, string> = {}) => ({
  status: 101,
  webSocket: socket,
  headers: new Headers(headers),
});

export const statusOnly = (status: number) => ({ status, headers: new Headers() });

// A fetch that never answers, and rejects only when its signal aborts, as a real fetch does.
export const hangs = (init: { signal: AbortSignal }) =>
  new Promise((_, reject) =>
    init.signal.addEventListener("abort", () => reject(new Error("The operation was aborted."))),
  );

// A fetch that never answers and ignores its signal, to show the bound does not depend on the binding obeying it.
export const hangsDeaf = () => new Promise(() => {});

// ---- the scripted executor server (ADR 0042 X2c) ----

export const HELLO: ExecutorHello = {
  wire: 1,
  runnerVersion: "0.0.0",
  auth: "none",
  transport: "unix",
  pin: "p".repeat(64),
  integrityDigest: "d".repeat(64),
  memoryLimitBytes: 1_073_741_824,
  maxMemoryBytes: 536_870_912,
  maxComponentBytes: 2_097_152,
  maxOutputBytes: 67_108_850,
  containment: {
    preset: "bubblewrap",
    presetVersion: "0.11.0",
    reach: "test",
    uncontained: false,
    notContained: [],
  },
};

const okBytes = (e: Encoded): Uint8Array => {
  if (!e.ok) throw new Error("the scripted server could not encode: " + e.why);
  return e.bytes;
};

export { okBytes };

// A hello that names wire 2 and nothing else, as a server with another layout would send it.
export const wire2Hello = (): Uint8Array => okBytes(build(0x41, 0, [[{ k: "u32" }, 2]]));

// The ForwardingPool methods a script may supply, flattened; each defaults to an ok outcome.
export type ScriptPool = {
  invoke?: ForwardingPool["invoke"];
  validate?: ForwardingPool["validate"];
  compile?: ForwardingPool["wasmVerbs"]["compile"];
  wasmInvoke?: ForwardingPool["wasmVerbs"]["invoke"];
};

export type ServerConn = {
  readonly socket: FakeSocket;
  // Every job frame the front sent, decoded by the server's own reader.
  readonly jobs: ExternalJob[];
  // Frames after the job that the server's reader could not match to a call it made.
  readonly strayFrames: number;
  readonly resultFrames: number;
  // Aborted when either side closes, as the pool's signal is.
  readonly signal: AbortSignal;
  readonly frontClosed: boolean;
  readonly serverClosed: boolean;
  readonly forwarding: Forwarding;
  // One call frame, then the front's result frame, as the pool's forwarder does (ids 1, 2, 3).
  call(iface: string, fn: string, args: readonly unknown[]): Promise<Reply>;
  sendFrame(bytes: Uint8Array): Promise<void>;
  sendCall(id: number, iface: string, fn: string, args: readonly unknown[]): Promise<void>;
  sendLog(line: string, stream?: LogLine["stream"]): Promise<void>;
  sendDone(
    outcome: PoolOutcome<unknown> | { ok: true; value: unknown },
    expect: Expect,
  ): Promise<void>;
  sendRefused(reason: RefusedReason): Promise<void>;
  sendRaw(data: unknown): Promise<void>;
  close(): Promise<void>;
  // The job answered through the script's pool, then the close with code 1000.
  readonly answered: Promise<void>;
};

export type ServerScript = {
  // "ok" answers 101 with a socket; a number answers that status; "reject" rejects as a stale socket file does.
  upgrade?: "ok" | "never" | "reject" | "no-socket" | "extension" | number;
  // "none" sends no hello; bytes are sent as given; a function replaces the hello's send.
  hello?: "default" | "none" | ExecutorHello | Uint8Array;
  // Delay the hello until the clock reaches this instant.
  helloAtMs?: number;
  // Runs in the hello's turn, right after the hello was queued.
  onHello?: (conn: ServerConn) => void | Promise<void>;
  // Replaces the pool's answer to the job: the script does everything itself.
  onJob?: (conn: ServerConn, job: ExternalJob) => void | Promise<void>;
  pool?: ScriptPool;
};

// What a pool call that waits for its signal rejects with; the scripted server treats only this as expected.
export class PoolAborted extends Error {}

const macro = () => new Promise<void>((r) => setImmediate(r));
const BYTES_OK = new Uint8Array([1, 2, 3]);

export function scriptedServer(script: ServerScript, clock: FakeClock) {
  let openCount = 0;
  const conns: ServerConn[] = [];
  const upgrades: { signal: AbortSignal; headers: unknown }[] = [];

  function makeConn(socket: FakeSocket): ServerConn {
    const ctl = new AbortController();
    const jobs: ExternalJob[] = [];
    let strays = 0;
    let results = 0;
    let frontClosed = false;
    let serverClosed = false;
    let callId = 0;
    let pending: { id: number; iface: string; fn: string; resolve: (r: Reply) => void } | undefined;
    const reader = createStreamReader("server-job");
    let gotJob = false;
    let answeredResolve!: () => void;
    const answered = new Promise<void>((r) => {
      answeredResolve = r;
    });

    const frameOf = (f: RawFrame): void => {
      if (!gotJob) {
        const j = selectFromFront(f, { k: "job" });
        if (j.k !== "job") {
          // A job the server cannot accept is answered as the real server does; the test sees no job.
          if (j.k === "bad-job") void conn.sendRefused("bad-job");
          return;
        }
        gotJob = true;
        jobs.push(j.job);
        reader.setPhase("server-result");
        void answer(j.job);
        return;
      }
      results++;
      const p = pending;
      if (!p) {
        strays++;
        return;
      }
      const r = selectFromFront(f, { k: "result", id: p.id, iface: p.iface, fn: p.fn });
      pending = undefined;
      p.resolve(r.k === "result" ? r.reply : { k: "host" });
    };
    socket.onSend = (data) => {
      reader.push(data);
      for (let guard = 0; guard < 64; guard++) {
        const r = reader.next();
        if (r.k === "frame") frameOf(r.frame);
        else break;
      }
    };
    socket.onClose = () => {
      frontClosed = true;
      openCount--;
      ctl.abort();
    };

    const conn: ServerConn = {
      socket,
      jobs,
      get strayFrames() {
        return strays;
      },
      get resultFrames() {
        return results;
      },
      signal: ctl.signal,
      get frontClosed() {
        return frontClosed;
      },
      get serverClosed() {
        return serverClosed;
      },
      forwarding: {
        forward: (iface, fn, args) => conn.call(iface, fn, args),
        rawLog: (line) => void conn.sendLog(line.line, line.stream),
        log: true,
      },
      call(iface, fn, args) {
        const id = ++callId;
        return new Promise<Reply>((resolve) => {
          pending = { id, iface, fn, resolve };
          void conn.sendCall(id, iface, fn, args);
        });
      },
      sendFrame: (bytes) => socket.message(bytes),
      sendCall: (id, iface, fn, args) => socket.message(okBytes(encodeCall(id, iface, fn, args))),
      sendLog: (line, stream = "log") => socket.message(okBytes(encodeLog({ stream, line }))),
      sendDone: (outcome, expect) => socket.message(okBytes(encodeDone(outcome as never, expect))),
      sendRefused: (reason) => socket.message(encodeRefused(reason)),
      sendRaw: (data) => socket.deliver("message", { data }),
      async close() {
        if (serverClosed) return;
        serverClosed = true;
        ctl.abort();
        await socket.remoteClose();
      },
      answered,
    };

    async function answer(job: ExternalJob): Promise<void> {
      try {
        if (script.onJob) {
          await script.onJob(conn, job);
          return;
        }
        const o = { signal: ctl.signal, forwarding: conn.forwarding } as const;
        const op = job.op;
        const p = script.pool ?? {};
        let outcome: PoolOutcome<unknown>;
        let expect: Expect = "bytes";
        const common = {
          ...o,
          ...(job.heapBytes === undefined ? {} : { heapBytes: job.heapBytes }),
          ...(job.tree === undefined ? {} : { tree: job.tree }),
          ...(job.correlationId === undefined ? {} : { correlationId: job.correlationId }),
          http: job.http,
        };
        if (op.k === "invoke") {
          outcome = p.invoke
            ? await p.invoke(op.source, op.input, { ...common, deadlineMs: op.ms + 250 })
            : { ok: true, value: BYTES_OK };
        } else if (op.k === "validate") {
          expect = "none";
          outcome = p.validate
            ? await p.validate(op.source, common)
            : { ok: true, value: undefined };
        } else if (op.k === "compile") {
          expect = "envelope";
          if (!p.compile) throw new Error("the script gave no compile");
          outcome = await p.compile(op.component, { ...common, recompile: op.recompile });
        } else {
          outcome = p.wasmInvoke
            ? await p.wasmInvoke(op.artifact, op.input, {
                ...common,
                deadlineMs: op.ms + 250,
                expectedSha256: op.expectedSha256,
                fuel: op.fuel,
                memoryBytes: op.memoryBytes,
              })
            : { ok: true, value: BYTES_OK };
        }
        if (!outcome.ok && "reason" in outcome.error && outcome.error.reason !== undefined)
          await conn.sendRefused(outcome.error.reason);
        else await conn.sendDone(outcome, expect);
        await conn.close();
      } catch (e) {
        // The pool call is aborted when the front closes; that rejection is the expected end of a silent verb. Anything
        // else, including an error after the server's own close, still surfaces as an unhandled rejection.
        if (!(e instanceof PoolAborted)) throw e;
      } finally {
        answeredResolve();
      }
    }
    conns.push(conn);
    return conn;
  }

  const upgrade: Upgrade = (init) => {
    upgrades.push({ signal: init.signal, headers: init.headers });
    const how = script.upgrade ?? "ok";
    if (how === "reject") return Promise.reject(new Error("Network connection lost."));
    if (how === "never")
      return new Promise((_, reject) =>
        init.signal.addEventListener("abort", () =>
          reject(new Error("The operation was aborted.")),
        ),
      );
    if (typeof how === "number") return Promise.resolve(statusOnly(how));
    if (how === "no-socket") return Promise.resolve({ status: 101, headers: new Headers() });
    const socket = new FakeSocket();
    openCount++;
    const conn = makeConn(socket);
    if (how === "extension")
      return Promise.resolve(
        upgraded(socket, { "Sec-WebSocket-Extensions": "permessage-deflate" }),
      );
    void (async () => {
      // After the front has wired its listeners, as a server's first frame arrives after the upgrade.
      await macro();
      if (script.helloAtMs !== undefined) {
        const at = script.helloAtMs;
        await new Promise<void>((r) => clock.setTimeout(r, Math.max(0, at - clock.now())));
      }
      const h = script.hello ?? "default";
      if (h !== "none") {
        if (h instanceof Uint8Array) void socket.message(h);
        else void socket.message(okBytes(encodeServerHello(h === "default" ? HELLO : h)));
      }
      await script.onHello?.(conn);
    })();
    return Promise.resolve(upgraded(socket));
  };

  return {
    upgrade,
    conns,
    upgrades,
    get openCount() {
      return openCount;
    },
    // Every job the server decoded, in connection order.
    get jobs() {
      return conns.flatMap((c) => c.jobs);
    },
    // Resolves after the close events the server is owed have run.
    async settled(): Promise<void> {
      await flush();
      await flush();
    },
  };
}

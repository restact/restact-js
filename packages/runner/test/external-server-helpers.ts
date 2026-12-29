// Fakes for the executor server's tests (ADR 0042 slice X4b): the socket one connection writes to, a forwarding pool
// whose calls the test settles, and the front's side of the frames.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { TestContext } from "node:test";
import type { PendingEvent } from "../src/events.ts";
import type { UpgradeInit } from "../src/external/carrier.ts";
import type { ForwardedCall, ForwardingPool, PoolOutcome } from "../src/external/pool.ts";
import { createStreamReader } from "../src/external/stream.ts";
import {
  type ExternalJob,
  encodeExternalJob,
  encodeServerHello,
  type FromServer,
  type JobOp,
  selectFromServer,
} from "../src/external/wire.ts";
import type { ServerSocket } from "../src/node/external/connection.ts";
import type { Listen } from "../src/node/external/options.ts";
import { loadWs, type WsServerClass } from "../src/node/external/ws.ts";
import { HELLO } from "./external-helpers.ts";
import { cat } from "./process-helpers.ts";
import { FakeClock } from "./scheduler-helpers.ts";

// The socket of one connection. A real socket reports a message as sent later, so the callback never runs inside send().
export class FakeEnd implements ServerSocket {
  sent: Uint8Array[] = [];
  closes: number[] = [];
  terminated = 0;
  // While true, sent() callbacks wait for release(): a client that does not read.
  hold = false;
  sendThrows = false;
  closeThrows = false;
  terminateThrows = false;
  held: (() => void)[] = [];
  send(part: Uint8Array, sent: () => void): void {
    if (this.sendThrows) throw new Error("send failed");
    this.sent.push(part.slice());
    if (this.hold) this.held.push(sent);
    else queueMicrotask(sent);
  }
  close(code: number): void {
    this.closes.push(code);
    if (this.closeThrows) throw new Error("close failed");
  }
  terminate(): void {
    this.terminated++;
    if (this.terminateThrows) throw new Error("terminate failed");
  }
  release(): void {
    for (const sent of this.held.splice(0)) sent();
  }
}

// Keeps every delay armed, so a test can name the timers and not only see them fire.
export class RecordingClock extends FakeClock {
  readonly armed: number[] = [];
  constructor() {
    super();
    const arm = this.setTimeout;
    this.setTimeout = (fn: () => void, ms = 0) => {
      this.armed.push(ms);
      return arm(fn, ms);
    };
  }
}

export type PoolCall = {
  kind: "invoke" | "validate" | "compile" | "wasm-invoke";
  source?: string;
  input?: Uint8Array;
  component?: Uint8Array;
  artifact?: Uint8Array;
  o: ForwardedCall & Record<string, unknown>;
  queued: boolean;
  done: boolean;
  resolve(outcome: PoolOutcome<unknown>): void;
  reject(e: unknown): void;
};
export type FakePool = ForwardingPool & { calls: PoolCall[] };

const closedOutcome: PoolOutcome<never> = {
  ok: false,
  error: { code: "unavailable", message: "closed", minted: true, reason: "closed" },
};

export function fakePool(over: Partial<ForwardingPool> = {}): FakePool {
  const calls: PoolCall[] = [];
  const running: Promise<unknown>[] = [];
  let closed = false;
  const take = <T>(call: Omit<PoolCall, "queued" | "done" | "resolve" | "reject">) => {
    let res!: (v: PoolOutcome<unknown>) => void;
    let rej!: (e: unknown) => void;
    const p = new Promise<PoolOutcome<unknown>>((a, b) => {
      res = a;
      rej = b;
    });
    const c: PoolCall = {
      ...call,
      queued: false,
      done: false,
      resolve(o) {
        c.done = true;
        res(o);
      },
      reject(e) {
        c.done = true;
        rej(e);
      },
    };
    calls.push(c);
    running.push(p.catch(() => {}));
    if (closed) c.resolve(closedOutcome);
    return p as Promise<PoolOutcome<T>>;
  };
  return {
    calls,
    containment: {
      preset: "bubblewrap",
      presetVersion: "0.11.0",
      reach: "test",
      uncontained: false,
      notContained: [],
    },
    memoryLimitBytes: 1_073_741_824,
    maxOutputBytes: 67_108_850,
    maxProcesses: 4,
    maxQueue: 64,
    invoke: (source, input, o) => take({ kind: "invoke", source, input, o }),
    validate: (source, o) => take({ kind: "validate", source, o }),
    wasmVerbs: {
      maxComponentBytes: 2_097_152,
      maxMemoryBytes: 536_870_912,
      compile: (component, o) => take({ kind: "compile", component, o }),
      invoke: (artifact, input, o) => take({ kind: "wasm-invoke", artifact, input, o }),
    },
    async close() {
      closed = true;
      for (const c of calls) if (c.queued && !c.done) c.resolve(closedOutcome);
      await Promise.all(running);
    },
    ...over,
  };
}

export function jobFrame(op: JobOp, shared: Partial<Omit<ExternalJob, "op">> = {}): Uint8Array {
  const e = encodeExternalJob({ http: false, log: true, ...shared, op });
  assert.ok(e.ok, "the job must encode");
  return e.bytes;
}

// The server's bytes as the front reads them: the hello first, then its frames. Anything left over fails.
export function framesOf(sent: readonly Uint8Array[]): FromServer[] {
  const reader = createStreamReader("front-hello");
  if (sent.length > 0) reader.push(cat(...sent));
  const out: FromServer[] = [];
  for (let r = reader.next(); r.k !== "more"; r = reader.next()) {
    assert.ok(r.k === "frame", "the front reads a breach in the server's bytes: " + r.k);
    const f = selectFromServer(r.frame);
    assert.notEqual(f.k, "breach", "the front refuses a frame the server sent");
    out.push(f);
    if (f.k === "hello") reader.setPhase("front-call");
  }
  assert.equal(reader.allocated <= 9, true, "a partial frame was left behind");
  return out;
}

// Below: live sockets for the upgrade path (ADR 0042 sections 2, 7 and 9). The connections and the listener are imported
// inside rig(), so the pure tests that use this file do not load them.

export const HELLO_FRAME: Uint8Array = (() => {
  const e = encodeServerHello(HELLO);
  assert.ok(e.ok, "the hello must encode");
  return e.bytes;
})();

// Waits for a condition. It looks again on every notify() and on a short tick, since some state has no event.
const listeners = new Set<() => void>();
const notify = (): void => {
  for (const f of [...listeners]) f();
};
export function until(what: string, pred: () => boolean, ms = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (!pred()) return;
      stop();
      resolve();
    };
    const tick = setInterval(check, 5);
    const limit = setTimeout(() => {
      stop();
      reject(new Error("timed out after " + ms + " ms waiting for " + what));
    }, ms);
    const stop = () => {
      clearInterval(tick);
      clearTimeout(limit);
      listeners.delete(check);
    };
    listeners.add(check);
    check();
  });
}
export const within = <T>(what: string, p: Promise<T>, ms = 5_000): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const limit = setTimeout(
      () => reject(new Error("timed out after " + ms + " ms waiting for " + what)),
      ms,
    );
    p.then(resolve, reject).finally(() => clearTimeout(limit));
  });

export type At = { path: string } | { host: string; port: number };

export type RigOptions = Partial<{
  loopback: boolean;
  maxConnections: number;
  maxBufferedBytes: number;
  acceptCap: number;
  pool: Partial<ForwardingPool>;
  WebSocketServer: (real: WsServerClass) => WsServerClass;
  open: boolean; // false leaves the connections unopened
}>;

export async function rig(t: TestContext, over: RigOptions = {}) {
  const { createConnections } = await import("../src/node/external/connections.ts");
  const { listenAt } = await import("../src/node/external/listen.ts");
  const { expectedHost } = await import("../src/node/external/upgrade.ts");
  const loaded = await loadWs(new URL("../src/node/external/ws.ts", import.meta.url));
  assert.ok(loaded.ok, "ws loads");
  const Real = loaded.ws.WebSocketServer as WsServerClass;

  // offers holds each upgrade request's headers as they reached the server.
  const seen = { handleUpgrade: 0, onUpgrade: 0, offers: [] as IncomingMessage["headers"][] };
  const Base = over.WebSocketServer ? over.WebSocketServer(Real) : Real;
  // Counts what reaches ws, so a test can tell a refusal that never got there.
  // A class, since the server builds it with new.
  class Spy {
    #inner: InstanceType<WsServerClass>;
    constructor(o: ConstructorParameters<WsServerClass>[0]) {
      this.#inner = new Base(o);
    }
    handleUpgrade(...a: Parameters<InstanceType<WsServerClass>["handleUpgrade"]>): void {
      seen.handleUpgrade++;
      this.#inner.handleUpgrade(...a);
    }
  }

  const pool = fakePool(over.pool);
  const events: PendingEvent[] = [];
  const real = {
    now: () => performance.now(),
    setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
    clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  const conns = createConnections({
    WebSocketServer: Spy,
    pool,
    hello: HELLO_FRAME,
    maxConnections: over.maxConnections ?? 8,
    maxBufferedBytes: over.maxBufferedBytes ?? 268_435_456,
    clock: real,
    emit: (e) => {
      events.push(e);
      notify();
    },
  });

  let dir: string | undefined;
  let at: Listen;
  if (over.loopback) at = { k: "loopback", host: "127.0.0.1", port: 0 };
  else {
    const xdg = process.env.XDG_RUNTIME_DIR;
    assert.ok(xdg, "XDG_RUNTIME_DIR is unset; sockets never go under /tmp");
    dir = mkdtempSync(join(xdg, "restact-x4-"));
    chmodSync(dir, 0o700);
    at = { k: "unix", path: join(dir, "x.sock") };
  }
  const listener = await listenAt(
    at,
    over.acceptCap ?? 64,
    (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      seen.onUpgrade++;
      seen.offers.push({ ...req.headers });
      conns.onUpgrade(req, socket, head);
      notify();
    },
  );
  const address = listener.address();
  const host = expectedHost(at, address);
  if (over.open !== false) conns.open(host);
  const target: At =
    typeof address === "string" ? { path: address } : { host: address.host, port: address.port };

  const clients: { destroy(): void }[] = [];
  t.after(async () => {
    for (const c of clients) c.destroy();
    conns.shut();
    for (const c of pool.calls) if (!c.done) c.resolve(closedOutcome);
    try {
      await within("the connections to drain", conns.drained(), 8_000);
      await within("the listener to close", listener.close(), 8_000);
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });
  const track = <T extends { destroy(): void }>(c: T): T => {
    clients.push(c);
    return c;
  };
  return {
    at: target,
    host,
    conns,
    pool,
    events,
    seen,
    raw: (o?: RawOptions) => track(rawClient(target, o)),
    ws: (headers?: Record<string, string>) => track(wsClient(target, { Host: host, ...headers })),
    // The i-th call that reached the pool.
    async call(i = 0): Promise<PoolCall> {
      await until("pool call " + i, () => pool.calls.length > i);
      return pool.calls[i] as PoolCall;
    },
  };
}
export type Rig = Awaited<ReturnType<typeof rig>>;

// The request of an upgrade. A header given here replaces the default of the same name.
export function upgradeText(
  headers: Record<string, string> = {},
  requestLine = "GET /restact-executor HTTP/1.1",
): string {
  const all: Record<string, string> = {
    Host: "restact-executor",
    Upgrade: "websocket",
    Connection: "Upgrade",
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version": "13",
    ...headers,
  };
  const lines = Object.entries(all).map(([k, v]) => k + ": " + v);
  return [requestLine, ...lines, "", ""].join("\r\n");
}

// One client frame, final and masked, as RFC 6455 section 5.2 lays it out. `declared` announces more payload than is sent.
export function maskedFrame(
  opcode: number,
  bytes: Uint8Array,
  declared = bytes.length,
): Uint8Array {
  const mask = [1, 2, 3, 4];
  const len =
    declared < 126
      ? [0x80 | declared]
      : declared < 65_536
        ? [0x80 | 126, declared >> 8, declared & 255]
        : [0x80 | 127, 0, 0, 0, 0, ...[24, 16, 8, 0].map((s) => (declared >>> s) & 255)];
  const head = [0x80 | opcode, ...len, ...mask];
  const out = new Uint8Array(head.length + bytes.length);
  out.set(head);
  bytes.forEach((b, i) => {
    out[head.length + i] = b ^ (mask[i % 4] as number);
  });
  return out;
}

// Reads the server's messages as they arrive, one front reader per connection.
function frameReader() {
  const reader = createStreamReader("front-hello");
  const frames: FromServer[] = [];
  const push = (message: Uint8Array): void => {
    reader.push(message);
    for (let r = reader.next(); r.k !== "more"; r = reader.next()) {
      assert.ok(r.k === "frame", "the front reads a breach in the server's bytes: " + r.k);
      const f = selectFromServer(r.frame);
      frames.push(f);
      if (f.k === "hello") reader.setPhase("front-call");
    }
  };
  return { frames, push };
}
export const doneOf = (f: FromServer | undefined) => {
  assert.ok(f && f.k === "message" && f.m.t === "done", "no done frame: " + JSON.stringify(f?.k));
  return f.m.outcome as { ok: boolean; value?: unknown; error?: { code: string } };
};

export type RawOptions = Partial<{ answerClose: boolean }>;

// A client on a bare socket: it writes what it is given and keeps the answer. It never closes its own half by itself.
export function rawClient(at: At, o: RawOptions = {}) {
  const socket: Socket = connect({ ...at, allowHalfOpen: true });
  const chunks: Buffer[] = [];
  const reader = frameReader();
  const state = {
    received: Buffer.alloc(0) as Buffer,
    head: undefined as string | undefined,
    ended: false,
    closed: false,
    closeCode: undefined as number | undefined,
  };
  let rest = Buffer.alloc(0);
  let parts: Buffer[] = [];
  // The server's frames are unmasked. A partial one waits for more bytes.
  const parse = (): void => {
    for (;;) {
      if (rest.length < 2) return;
      let n = (rest[1] as number) & 127;
      let from = 2;
      if (n === 126) {
        if (rest.length < 4) return;
        n = rest.readUInt16BE(2);
        from = 4;
      } else if (n === 127) {
        if (rest.length < 10) return;
        n = Number(rest.readBigUInt64BE(2));
        from = 10;
      }
      if (rest.length < from + n) return;
      const opcode = (rest[0] as number) & 15;
      const fin = ((rest[0] as number) & 128) !== 0;
      const payload = rest.subarray(from, from + n);
      rest = rest.subarray(from + n);
      if (opcode === 8) {
        state.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        if (o.answerClose !== false) socket.end(maskedFrame(8, payload.subarray(0, 2)));
      } else if (opcode === 2 || opcode === 0) {
        parts.push(payload);
        if (fin) {
          reader.push(Buffer.concat(parts));
          parts = [];
        }
      }
    }
  };
  socket.on("data", (d: Buffer) => {
    if (state.head === undefined) {
      chunks.push(d);
      const all = Buffer.concat(chunks);
      state.received = all;
      const at = all.indexOf("\r\n\r\n");
      if (at >= 0) {
        state.head = all.subarray(0, at + 4).toString("latin1");
        if (state.head.startsWith("HTTP/1.1 101")) {
          rest = Buffer.from(all.subarray(at + 4));
          parse();
        }
      }
    } else if (state.head.startsWith("HTTP/1.1 101")) {
      rest = Buffer.concat([rest, d]);
      parse();
    } else state.received = Buffer.concat([state.received, d]);
    notify();
  });
  socket.on("end", () => {
    state.ended = true;
    notify();
  });
  // A reset or a broken pipe is one of the ways the server ends a connection.
  socket.on("error", () => {});
  socket.on("close", () => {
    state.closed = true;
    notify();
  });
  return {
    socket,
    state,
    frames: reader.frames,
    write(bytes: string | Uint8Array) {
      socket.write(bytes);
    },
    destroy: () => void socket.destroy(),
    // The server's side of the connection is over.
    gone: (ms = 5_000) =>
      until("the server to end the connection", () => state.ended || state.closed, ms),
    answered: (ms = 5_000) => until("the answer's head", () => state.head !== undefined, ms),
    frame: (i: number, ms = 5_000) =>
      until("server frame " + i, () => reader.frames.length > i, ms),
  };
}
export type RawClient = ReturnType<typeof rawClient>;

type WsLib = {
  on(event: string, fn: (...a: never[]) => void): void;
  send(data: Uint8Array): void;
  close(code?: number): void;
  terminate(): void;
};

// A client over the ws package, resolved as the server resolves it.
export function wsClient(at: At, headers: Record<string, string> = {}) {
  const WebSocket = createRequire(import.meta.url)("ws") as new (url: string, o: object) => WsLib;
  const url =
    "path" in at
      ? "ws+unix:" + at.path + ":/restact-executor"
      : "ws://" +
        (at.host.includes(":") ? "[" + at.host + "]" : at.host) +
        ":" +
        at.port +
        "/restact-executor";
  const ws = new WebSocket(url, { headers });
  const reader = frameReader();
  const messages: Uint8Array[] = [];
  const state = {
    upgrade: undefined as IncomingMessage | undefined,
    closeCode: undefined as number | undefined,
    error: undefined as Error | undefined,
  };
  ws.on("upgrade", ((res: IncomingMessage) => {
    state.upgrade = res;
  }) as never);
  ws.on("message", ((data: Buffer) => {
    messages.push(new Uint8Array(data));
    reader.push(data);
    notify();
  }) as never);
  ws.on("error", ((e: Error) => {
    state.error = e;
    notify();
  }) as never);
  ws.on("close", ((code: number) => {
    state.closeCode = code;
    notify();
  }) as never);
  return {
    ws,
    state,
    messages,
    frames: reader.frames,
    send: (b: Uint8Array) => ws.send(b),
    close: () => ws.close(1000),
    destroy: () => ws.terminate(),
    frame: (i: number, ms = 5_000) =>
      until("server frame " + i, () => reader.frames.length > i, ms),
    closed: (ms = 5_000) => until("the close", () => state.closeCode !== undefined, ms),
  };
}
export type WsPeer = ReturnType<typeof wsClient>;

type FrontWs = {
  readonly readyState: number;
  on(event: string, fn: (...a: never[]) => void): void;
  send(data: Uint8Array, o: { binary: true }): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  pause(): void;
  resume(): void;
};
type SocketEvent = { type: string; ev: { data?: unknown; code?: number; reason?: string } };

// The front's url form takes globalThis.fetch when it is built, so the seam stands in for it only that long.
export async function withFetch<T>(
  seam: (url: string, init: UpgradeInit) => Promise<unknown>,
  build: () => Promise<T>,
): Promise<T> {
  const real = globalThis.fetch;
  let used = false;
  globalThis.fetch = ((url: string, init: UpgradeInit) => {
    used = true;
    return seam(url, init);
  }) as unknown as typeof fetch;
  try {
    const built = await build();
    assert.ok(used, "the seam's fetch was not the one the front took");
    return built;
  } finally {
    globalThis.fetch = real;
  }
}

// The service binding the shipped front calls, over a live socket, with workerd's answer shape. Node's fetch cannot
// upgrade, so this is the one seam between the halves: it passes every byte, close and error through. The Host is the
// asked URL's on every transport, as workerd and Node's fetch send it, so a server's Host check is not hidden.
export function frontBinding(
  address: At | string,
  // Sees every message as it is read off the socket; pause() stops the reading.
  onMessage?: (socket: { pause(): void; resume(): void }) => void,
  // ws masks in JavaScript what a client sends, which workerd does natively. A zero mask skips that work on both
  // sides, for a test whose answers are large enough to block the event loop.
  options: { zeroMask?: boolean } = {},
) {
  const WebSocket = createRequire(import.meta.url)("ws") as new (url: string, o: object) => FrontWs;
  const to: At = typeof address === "string" ? { path: address } : address;
  const open = new Set<FrontWs>();

  const fetch = (url: string, init: UpgradeInit): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (init.signal.aborted) return reject(new Error("aborted"));
      const asked = new URL(url);
      const target =
        "path" in to
          ? "ws+unix:" + to.path + ":" + asked.pathname
          : "ws://" +
            (to.host.includes(":") ? "[" + to.host + "]" : to.host) +
            ":" +
            to.port +
            asked.pathname;
      const ws = new WebSocket(target, {
        perMessageDeflate: false,
        headers: { Host: asked.host },
        ...(options.zeroMask && { generateMask: (mask: Buffer) => void mask.fill(0) }),
      });
      open.add(ws);

      // Events wait for accept(), since the hello comes right behind the 101, and are delivered on a later turn, so
      // the listeners added after accept() see all of them in order.
      const queue: SocketEvent[] = [];
      const listeners = new Map<string, ((ev: SocketEvent["ev"]) => void)[]>();
      let accepted = false;
      let scheduled = false;
      const drain = (): void => {
        scheduled = false;
        for (let e = queue.shift(); e; e = queue.shift())
          for (const fn of listeners.get(e.type) ?? []) fn(e.ev);
      };
      const schedule = (): void => {
        if (!accepted || scheduled || queue.length === 0) return;
        scheduled = true;
        setImmediate(drain);
      };
      const push = (type: string, ev: SocketEvent["ev"]): void => {
        queue.push({ type, ev });
        schedule();
      };
      const webSocket = {
        binaryType: "blob",
        accept() {
          accepted = true;
          schedule();
        },
        send(data: Uint8Array) {
          // ws drops a send on a closing socket without a word; workerd throws.
          if (ws.readyState !== 1) throw new Error("send after close");
          ws.send(data, { binary: true });
        },
        close: (code?: number, reason?: string) => ws.close(code, reason),
        addEventListener(type: string, fn: (ev: SocketEvent["ev"]) => void) {
          listeners.set(type, [...(listeners.get(type) ?? []), fn]);
        },
      };

      let settled = false;
      let headers: IncomingMessage["headers"] = {};
      const answer = (status: number, socket: typeof webSocket | null): void => {
        settled = true;
        init.signal.removeEventListener("abort", onAbort);
        resolve({
          status,
          webSocket: socket,
          headers: {
            get: (name: string) => {
              const v = headers[name.toLowerCase()];
              return v === undefined ? null : String(v);
            },
          },
        });
      };
      const fail = (e: unknown): void => {
        settled = true;
        init.signal.removeEventListener("abort", onAbort);
        reject(e);
      };
      const onAbort = (): void => {
        fail(new Error("aborted"));
        ws.terminate();
      };
      init.signal.addEventListener("abort", onAbort, { once: true });
      ws.on("upgrade", ((res: IncomingMessage) => {
        headers = res.headers;
      }) as never);
      ws.on("open", (() => answer(101, webSocket)) as never);
      ws.on("unexpected-response", ((req: { destroy(): void }, res: IncomingMessage) => {
        headers = res.headers;
        answer(res.statusCode ?? 0, null);
        req.destroy();
      }) as never);
      ws.on("message", ((data: Buffer, isBinary: boolean) => {
        onMessage?.(ws);
        push("message", {
          data: isBinary ? new Uint8Array(data).slice().buffer : data.toString("utf8"),
        });
      }) as never);
      ws.on("error", ((e: Error) => {
        if (!settled) fail(e);
        else push("error", {});
      }) as never);
      ws.on("close", ((code: number, reason: Buffer) => {
        open.delete(ws);
        push("close", { code, reason: reason.toString("utf8") });
      }) as never);
    });

  return {
    fetch,
    // For a test's end: a socket the front left open holds the process.
    destroy() {
      for (const ws of open) ws.terminate();
    },
  };
}

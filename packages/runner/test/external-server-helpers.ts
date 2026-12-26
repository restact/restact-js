// Fakes for the executor server's tests (ADR 0042 slice X4b): the socket one connection writes to, a forwarding pool
// whose calls the test settles, and the front's side of the frames.
import assert from "node:assert/strict";
import type { ForwardedCall, ForwardingPool, PoolOutcome } from "../src/external/pool.ts";
import { createStreamReader } from "../src/external/stream.ts";
import {
  type ExternalJob,
  encodeExternalJob,
  type FromServer,
  type JobOp,
  selectFromServer,
} from "../src/external/wire.ts";
import type { ServerSocket } from "../src/node/external/connection.ts";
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

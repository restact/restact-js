// ADR 0042 slice X2c: one call over the external wire (src/external/call.ts and src/external/texts.ts). Every row of
// section 8's table, the matrix's call and loss rows, and promise 3 (nothing served, logged or read after the call
// settles). The server is scripted in the pool interface's types; after each test its open-connection count must be back
// at zero (X2c.46), read after its close events ran.
// biome-ignore-all lint/suspicious/noExplicitAny: hostile and malformed inputs are the point of these tests
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test } from "node:test";
import { WORKER_FAILED } from "../src/dispatch.ts";
import type { PendingEvent } from "../src/events.ts";
import { type ExecutorHello, encodeServerHello, pinnedOf } from "../src/external/wire.ts";
import { build, encodeDone, encodeLog } from "../src/process/frames.ts";
import { timeLeft } from "./bridge-serve-cases.ts";
import {
  HELLO,
  okBytes,
  PoolAborted,
  type ServerConn,
  type ServerScript,
  scriptedServer,
  wire2Hello,
} from "./external-helpers.ts";
import { pollutedAsync } from "./pollute.ts";
import { FakeClock, flush } from "./scheduler-helpers.ts";

const LIMIT = 60_000;
const MAX_JOB_MS = 2_147_483_647;
const PINNED = pinnedOf(HELLO);

type Out =
  | { ok: true; value: any }
  | { ok: false; error: { code: string; message: string; minted: boolean; retryAfterMs?: number } };
type Spec = {
  op: any;
  limitMs: number;
  http: boolean;
  heapBytes?: number;
  tree?: unknown;
  correlationId?: string;
  imports?: Record<string, Record<string, unknown> | undefined>;
  onLog?: (e: { line: string }) => unknown;
  signal?: AbortSignal;
};
type Backoff = {
  admit(): { k: "blocked"; retryAfterMs: number } | { k: "go"; token: number };
  failed(token: number): number;
  connected(token: number): void;
};
type CallMod = {
  TIMEOUT_GRACE_MS: number;
  runCall(
    spec: Spec,
    ctx: {
      open: unknown;
      clock: FakeClock;
      pinned: unknown;
      emit: (e: PendingEvent) => void;
      backoff: Backoff;
    },
  ): Promise<Out>;
  openAndReadHello(
    open: unknown,
    o: { deadlineAt: number; signal?: AbortSignal; clock: FakeClock },
  ): Promise<any>;
};
type Texts = Record<string, any> & { REFUSED_TEXT: Record<string, string> };

// Variable specifiers: a literal path would fail typecheck while the modules are absent, and the failure names the file.
async function loadMod<T>(path: string): Promise<T> {
  try {
    return (await import(path)) as T;
  } catch (e) {
    assert.fail(path + " must exist and load: " + (e as Error).message);
  }
}
const loadCall = () => loadMod<CallMod>("../src/external/call.ts");
const loadTexts = () => loadMod<Texts>("../src/external/texts.ts");

const live: ReturnType<typeof scriptedServer>[] = [];
// X2c.46: after every row the server holds no connection, read after its close events ran.
afterEach(async () => {
  for (const s of live.splice(0)) {
    await s.settled();
    assert.equal(s.openCount, 0, "X2c.46 the server's open connections returned to zero");
  }
});

function fakeBackoff(block?: number) {
  const calls: string[] = [];
  const b: Backoff & { calls: string[] } = {
    calls,
    admit() {
      calls.push("admit");
      return block === undefined ? { k: "go", token: 7 } : { k: "blocked", retryAfterMs: block };
    },
    failed(t) {
      calls.push("failed:" + t);
      return 1000;
    },
    connected(t) {
      calls.push("connected:" + t);
    },
  };
  return b;
}

const invokeOp = () => ({ k: "invoke", source: "src-1", input: new Uint8Array([9, 8]) });

async function start(
  script: ServerScript,
  over: Partial<Spec> = {},
  o: { block?: number; clock?: FakeClock } = {},
) {
  const mod = await loadCall();
  const clock = o.clock ?? new FakeClock();
  const server = scriptedServer(script, clock);
  live.push(server);
  const events: PendingEvent[] = [];
  const backoff = fakeBackoff(o.block);
  const p = mod.runCall(
    { op: invokeOp(), limitMs: LIMIT, http: false, ...over },
    { open: server.upgrade, clock, pinned: PINNED, emit: (e) => events.push(e), backoff },
  );
  return { mod, clock, server, events, backoff, p };
}
const run = async (
  script: ServerScript,
  over: Partial<Spec> = {},
  o: { block?: number; clock?: FakeClock } = {},
) => {
  const r = await start(script, over, o);
  return { ...r, out: await r.p };
};

const hostFailed = {
  ok: false,
  error: { code: "host-error", message: WORKER_FAILED, minted: true },
};
const timedOut = {
  ok: false,
  error: { code: "timeout", message: "deadline exceeded", minted: true },
};
const OK_BYTES = new Uint8Array([1, 2, 3]);

function assertUnavailable(out: Out, message: string, retryAfterMs?: number) {
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.error.code, "unavailable");
  assert.equal(out.error.message, message);
  assert.equal(out.error.retryAfterMs, retryAfterMs);
}
const only = (events: PendingEvent[]): PendingEvent => {
  assert.equal(events.length, 1, "exactly one event: " + JSON.stringify(events));
  return events[0] as PendingEvent;
};
const gate = () => {
  let release!: () => void;
  const open = new Promise<void>((r) => {
    release = r;
  });
  return { open, release };
};
// A pool call that waits for the front to close, as a verb that never finishes does.
const silent = (o: { signal: AbortSignal }) =>
  new Promise<never>((_, reject) =>
    o.signal.addEventListener("abort", () => reject(new PoolAborted("aborted"))),
  );
const okDone = (c: ServerConn) => c.sendDone({ ok: true, value: OK_BYTES }, "bytes");

// ---- the connect and the hello ----

test("X2c.01 a connect backoff in force refuses the call with its time left and makes no upgrade", async () => {
  const T = await loadTexts();
  const { out, server, events, backoff } = await run({}, {}, { block: 700 });
  assertUnavailable(out, T.BACKING_OFF, 700);
  assert.equal(server.upgrades.length, 0, "no upgrade was made");
  assert.deepEqual(events, []);
  assert.deepEqual(backoff.calls, ["admit"]);
});

test("X2c.02 a rejected upgrade is a failed connect: unavailable, a start-failed event, one failed()", async () => {
  const T = await loadTexts();
  const { out, server, events, backoff } = await run({ upgrade: "reject" });
  assert.equal(server.upgrades.length, 1, "the upgrade was attempted");
  assertUnavailable(out, T.CONNECT_FAILED, 1000);
  const e = only(events);
  assert.equal(e.kind, "start-failed");
  assert.equal(e.classification, "unreachable");
  assert.equal(e.slot, null);
  assert.deepEqual(backoff.calls, ["admit", "failed:7"]);
});

for (const how of [404, 302, "no-socket", "extension"] as const) {
  test(`X2c.03 an upgrade answered ${how} is a failed connect classified upgrade`, async () => {
    const T = await loadTexts();
    const { out, events, backoff, server } = await run({ upgrade: how });
    assert.equal(server.upgrades.length, 1);
    assertUnavailable(out, T.CONNECT_FAILED, 1000);
    assert.equal(only(events).kind, "start-failed");
    assert.equal(events[0]?.classification, "upgrade");
    assert.deepEqual(backoff.calls, ["admit", "failed:7"]);
  });
}

test("X2c.04 a 503 at the upgrade is the server's load: server-full, no retryAfterMs, no failed()", async () => {
  const T = await loadTexts();
  const { out, events, backoff } = await run({ upgrade: 503 });
  assertUnavailable(out, T.SERVER_FULL);
  assert.equal(only(events).classification, "server-full");
  assert.equal(events[0]?.kind, "start-failed");
  assert.deepEqual(backoff.calls, ["admit"]);
});

test("X2c.05 an upgrade nobody answers settles at 5000 ms as a failed connect and aborts the fetch", async () => {
  const T = await loadTexts();
  const { p, clock, events, backoff, server } = await start({ upgrade: "never" });
  await clock.advance(4_999);
  assert.equal(events.length, 0, "not settled before the bound");
  await clock.advance(1);
  assertUnavailable(await p, T.CONNECT_FAILED, 1000);
  assert.equal(only(events).classification, "unreachable");
  assert.equal(server.upgrades[0]?.signal.aborted, true, "the bound aborted the binding's fetch");
  assert.deepEqual(backoff.calls, ["admit", "failed:7"]);
});

test("X2c.06 a 101 with no hello settles at 5000 ms as a failed connect classified hello", async () => {
  const T = await loadTexts();
  const { p, clock, events, backoff } = await start({ hello: "none" });
  await clock.advance(5_000);
  assertUnavailable(await p, T.CONNECT_FAILED, 1000);
  assert.equal(only(events).classification, "hello");
  assert.deepEqual(backoff.calls, ["admit", "failed:7"]);
});

test("X2c.07 a close before the hello is a failed connect classified hello", async () => {
  const T = await loadTexts();
  const { out, events, backoff } = await run({ hello: "none", onHello: (c) => c.close() });
  assertUnavailable(out, T.CONNECT_FAILED, 1000);
  assert.equal(only(events).classification, "hello");
  assert.deepEqual(backoff.calls, ["admit", "failed:7"]);
});

// A hello whose declared length is cut inside its body.
function cutHello(): Uint8Array {
  const full = okBytes(encodeServerHello(HELLO));
  const cut = full.slice(0, 9 + 12);
  new DataView(cut.buffer).setUint32(0, cut.length - 4, true);
  return cut;
}

test("X2c.08 a hello cut short is a malformed hello: unavailable, no retryAfterMs, no job, no backoff change", async () => {
  const T = await loadTexts();
  const { out, events, backoff, server } = await run({ hello: cutHello() });
  assertUnavailable(out, T.BAD_HELLO);
  assert.equal(only(events).kind, "start-failed");
  assert.equal(events[0]?.classification, "hello");
  assert.equal(server.jobs.length, 0);
  assert.deepEqual(backoff.calls, ["admit"]);
});

test("X2c.09 a hello off the pinned facts is operator unavailable, names the field, and sends no job", async () => {
  const T = await loadTexts();
  const hello: ExecutorHello = { ...HELLO, containment: { ...HELLO.containment, preset: "uid" } };
  const { out, events, backoff, server } = await run({ hello });
  assertUnavailable(out, T.SERVER_CHANGED);
  const e = only(events);
  assert.equal(e.kind, "start-failed");
  assert.equal(e.classification, "server-changed");
  assert.equal(e.fix, "differing fields: containment.preset; " + T.SERVER_CHANGED_FIX);
  assert.ok(e.untrustedHead?.includes("containment.preset=uid"), String(e.untrustedHead));
  assert.equal(server.jobs.length, 0);
  assert.deepEqual(backoff.calls, ["admit", "connected:7"]);
});

test("X2c.10 a hello of wire 2 is the same refusal and the fix names wire", async () => {
  const T = await loadTexts();
  const { out, events, backoff, server } = await run({ hello: wire2Hello() });
  assertUnavailable(out, T.SERVER_CHANGED);
  const e = only(events);
  assert.equal(e.classification, "server-changed");
  assert.equal(e.kind, "start-failed");
  assert.equal(e.fix, "differing fields: wire; " + T.SERVER_CHANGED_FIX);
  assert.ok(e.untrustedHead?.includes("wire=2"), String(e.untrustedHead));
  assert.equal(server.jobs.length, 0);
  assert.deepEqual(backoff.calls, ["admit", "connected:7"]);
});

test("X2c.11 refused closed before the hello is unavailable with the front's text and starts no backoff", async () => {
  const T = await loadTexts();
  const { out, events, backoff } = await run({
    hello: "none",
    onHello: (c) => c.sendRefused("closed"),
  });
  assertUnavailable(out, T.REFUSED_TEXT.closed as string);
  assert.equal(only(events).classification, "refused-closed");
  assert.equal(events[0]?.kind, "start-failed");
  assert.deepEqual(backoff.calls, ["admit"]);
});

for (const reason of [
  "closed",
  "queue-full",
  "backoff",
  "child-start-failed",
  "operator",
  "bad-job",
  "parent-ended", // answered as closed is: nothing ran, no retryAfterMs, so the core's 503 carries Retry-After 1
] as const) {
  test(`X2c.12 refused ${reason} after the job is unavailable with the front's text and never a retryAfterMs`, async () => {
    const T = await loadTexts();
    const { out, events, backoff, server } = await run({ onJob: (c) => c.sendRefused(reason) });
    assert.equal(server.jobs.length, 1, "the job was handed over");
    assertUnavailable(out, T.REFUSED_TEXT[reason] as string);
    const e = only(events);
    assert.equal(e.kind, "start-failed");
    assert.equal(e.classification, "refused-" + reason);
    const fix =
      reason === "operator" ? T.OPERATOR_FIX : reason === "bad-job" ? T.BAD_JOB_FIX : undefined;
    assert.equal(e.fix, fix);
    assert.deepEqual(backoff.calls, ["admit", "connected:7"]);
  });
}

const rolesImport = (hold?: Promise<void>) => ({
  identity: {
    roles: async () => {
      await hold;
      return [];
    },
  },
});

test("X2c.13 refused after a call frame is a host-error and a refused-late breach", async () => {
  const { out, events } = await run(
    {
      onJob: async (c) => {
        await c.call("identity", "roles", []);
        await c.sendRefused("closed");
      },
    },
    { imports: rolesImport() },
  );
  assert.deepEqual(out, hostFailed);
  const e = only(events);
  assert.equal(e.kind, "protocol-breach");
  assert.equal(e.classification, "refused-late");
  assert.equal(e.security, true);
});

test("X2c.14 refused after a log frame is the same breach", async () => {
  const lines: string[] = [];
  const { out, events } = await run(
    {
      onJob: async (c) => {
        await c.sendLog("hi");
        await c.sendRefused("closed");
      },
    },
    { onLog: (e) => lines.push(e.line) },
  );
  assert.deepEqual(lines, ['"hi"'], "the log frame was delivered before the refusal");
  assert.deepEqual(out, hostFailed);
  const e = only(events);
  assert.equal(e.classification, "refused-late");
  assert.equal(e.security, true);
});

test("X2c.15 a close after the job is a lost executor with no import served; events carry the correlation id", async () => {
  const { out, events } = await run({ onJob: (c) => c.close() }, { correlationId: "corr-15" });
  assert.deepEqual(out, hostFailed);
  const e = only(events);
  assert.equal(e.kind, "executor-lost");
  assert.equal(e.classification, "no-import-served");
  assert.equal(e.security, false);
  assert.equal(e.slot, null);
  assert.equal(e.correlationId, "corr-15");
});

test("X2c.16 a close while an import is served is import-served, and the closure's late result sends no frame", async () => {
  const g = gate();
  let entered!: () => void;
  const inClosure = new Promise<void>((r) => {
    entered = r;
  });
  let conn: ServerConn | undefined;
  const { p, events } = await start(
    {
      onJob: async (c) => {
        conn = c;
        void c.call("object", "get", ["k"]);
        await inClosure;
        await c.close();
      },
    },
    {
      imports: {
        object: {
          get: async () => {
            entered();
            await g.open;
            return { tag: "text", val: "late" };
          },
        },
      },
    },
  );
  const out = await p;
  assert.deepEqual(out, hostFailed);
  const e = only(events);
  assert.equal(e.kind, "executor-lost");
  assert.equal(e.classification, "import-served");
  g.release();
  await flush();
  assert.equal(conn?.socket.sent.length, 1, "only the job was sent: the late result left no frame");
});

test("X2c.17 a close right after the hello still sends the job in the hello's turn", async () => {
  const { out, events, server } = await run({ onHello: (c) => c.close() });
  assert.equal(server.jobs.length, 1, "the job left in the hello's turn");
  assert.deepEqual(out, hostFailed);
  const e = only(events);
  assert.equal(e.classification, "no-import-served");
  assert.equal(e.kind, "executor-lost");
});

// ---- done ----

test("X2c.18 a done with bytes is the call's value; the job carries the op and the whole limit", async () => {
  const { out, events, server, backoff } = await run({});
  assert.deepEqual(out, { ok: true, value: OK_BYTES });
  assert.deepEqual(events, []);
  const op = server.jobs[0]?.op as any;
  assert.equal(op.k, "invoke");
  assert.equal(op.source, "src-1");
  assert.deepEqual(Array.from(op.input), [9, 8]);
  assert.equal(op.ms, LIMIT);
  assert.deepEqual(backoff.calls, ["admit", "connected:7"]);
});

for (const minted of [true, false]) {
  test(`X2c.19 a done with unavailable (minted ${minted}) is a host-error`, async () => {
    const { out, events } = await run({
      pool: {
        invoke: async () => ({
          ok: false,
          error: { code: "unavailable", message: "claimed", minted },
        }),
      },
    });
    assert.deepEqual(out, hostFailed);
    assert.deepEqual(events, []);
  });
}

const timeoutClaim = (clock: FakeClock, at: number) => ({
  invoke: async () => {
    clock.t = at;
    return {
      ok: false as const,
      error: { code: "timeout", message: "server says late", minted: true },
    };
  },
});
const timeoutAt = (offset: number) =>
  startWithClock((c) => ({ pool: timeoutClaim(c, LIMIT - offset) }));
async function startWithClock(make: (c: FakeClock) => ServerScript) {
  const mod = await loadCall();
  const clock = new FakeClock();
  const server = scriptedServer(make(clock), clock);
  live.push(server);
  const events: PendingEvent[] = [];
  const out = await mod.runCall(
    { op: invokeOp(), limitMs: LIMIT, http: false },
    {
      open: server.upgrade,
      clock,
      pinned: PINNED,
      emit: (e) => events.push(e),
      backoff: fakeBackoff(),
    },
  );
  return { out, events };
}

test("X2c.20 a timeout claim with the clock at the limit is the front's own timeout", async () => {
  const { out } = await timeoutAt(0);
  assert.deepEqual(out, timedOut);
});

test("X2c.21 a timeout claim 1 ms short of the limit is still the front's own timeout (504, never 422)", async () => {
  const { out } = await timeoutAt(1);
  assert.deepEqual(out, timedOut);
});

test("X2c.22 a timeout claim 2 ms short of the limit is the claim, unminted", async () => {
  const { out } = await timeoutAt(2);
  assert.deepEqual(out, {
    ok: false,
    error: { code: "timeout", message: "server says late", minted: false },
  });
});

test("X2c.23 a forged trap of 5000 bytes arrives minted and cut to 4096 bytes", async () => {
  const { out } = await run({
    pool: {
      invoke: async () => ({
        ok: false,
        error: { code: "trap", message: "A".repeat(5_000), minted: true },
      }),
    },
  });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.error.code, "trap");
  assert.equal(out.error.minted, true);
  assert.ok(
    Buffer.byteLength(out.error.message) <= 4_096,
    String(Buffer.byteLength(out.error.message)),
  );
  assert.ok(out.error.message.startsWith("AAAA"));
});

test("X2c.24 a minted code and message the front never handed come back unminted", async () => {
  const { out } = await run({
    pool: {
      invoke: async () => ({
        ok: false,
        error: { code: "custom-code", message: "m", minted: true },
      }),
    },
  });
  assert.deepEqual(out, { ok: false, error: { code: "custom-code", message: "m", minted: false } });
});

// ---- the front's own timer and signal ----

test("X2c.25 a silent server ends at the limit as the front's timeout; the server sees its close; a later frame changes nothing", async () => {
  const { p, clock, server, events } = await start({
    pool: { invoke: async (_s, _i, o) => silent(o) },
  });
  await flush();
  assert.equal(server.jobs.length, 1);
  await clock.advance(LIMIT);
  const out = await p;
  assert.deepEqual(out, timedOut);
  await server.settled();
  const c = server.conns[0] as ServerConn;
  assert.equal(c.frontClosed, true, "the front closed its socket");
  assert.equal(c.signal.aborted, true, "the server's pool call was aborted");
  const sent = c.socket.sent.length;
  await okDone(c);
  await flush();
  assert.deepEqual(events, []);
  assert.equal(c.socket.sent.length, sent, "the late frame drew no reply");
});

test("X2c.26 the call's own signal ends it as timeout and closes the socket", async () => {
  const ctl = new AbortController();
  const { p, server } = await start(
    { pool: { invoke: async (_s, _i, o) => silent(o) } },
    { signal: ctl.signal },
  );
  await flush();
  assert.equal(server.jobs.length, 1, "the job was out before the abort");
  ctl.abort();
  assert.deepEqual(await p, timedOut);
  await server.settled();
  assert.equal(server.conns[0]?.frontClosed, true);
});

test("X2c.27 a hello that arrives at the limit loses to the deadline: timeout and no job", async () => {
  const { p, clock, server } = await start({ helloAtMs: 4_000 }, { limitMs: 4_000 });
  await clock.advance(4_000);
  assert.deepEqual(await p, timedOut);
  assert.equal(server.jobs.length, 0);
});

// ---- sizes ----

test("X2c.28 an import value that encodes over 64 MiB ends the call host-error and sends no result frame", async () => {
  const T = await loadTexts();
  let conn: ServerConn | undefined;
  const { out, events } = await run(
    {
      onJob: async (c) => {
        conn = c;
        void c.call("object", "get", ["k"]);
      },
    },
    {
      correlationId: "c-28",
      imports: { object: { get: async () => ({ tag: "text", val: "x".repeat(67_108_900) }) } },
    },
  );
  assert.deepEqual(out, hostFailed);
  assert.equal(conn?.socket.sent.length, 1, "only the job was sent");
  assert.deepEqual(only(events), {
    kind: "answer-too-large",
    slot: null,
    correlationId: "c-28",
    classification: "object.get",
    security: false,
    fix: T.ANSWER_TOO_LARGE_FIX,
  });
});

test("X6c.05 an import answer of 65,537 list items ends the call host-error and sends no result frame; 65,536 are sent", async () => {
  const answer = async (items: number) => {
    let conn: ServerConn | undefined;
    let asked = 0;
    const r = await run(
      {
        onJob: async (c) => {
          conn = c;
          void c.call("identity", "roles", []).then(() => okDone(c));
        },
      },
      {
        imports: {
          identity: {
            roles: async () => {
              asked++;
              return new Array<string>(items).fill("r");
            },
          },
        },
      },
    );
    assert.equal(asked, 1, "the import ran");
    await r.server.settled();
    return { out: r.out, events: r.events, conn: conn as ServerConn };
  };
  const at = await answer(65_536);
  assert.deepEqual(at.out, { ok: true, value: OK_BYTES });
  assert.deepEqual(at.events, [], "an answer that fits is no event");
  assert.equal(at.conn.resultFrames, 1, "65,536 items are sent");
  const over = await answer(65_537);
  assert.deepEqual(over.out, hostFailed);
  assert.equal(over.conn.socket.sent.length, 1, "only the job was sent");
  assert.equal(over.conn.frontClosed, true, "the front closed its socket");
  const e = only(over.events);
  assert.equal(e.kind, "answer-too-large");
  assert.equal(e.classification, "identity.roles");
  assert.equal(e.security, false);
});

test("an import answer of the wrong type ends the call host-error with no answer-too-large event", async () => {
  const { out, events } = await run(
    { onJob: async (c) => void c.call("identity", "roles", []) },
    { imports: { identity: { roles: async () => "admin" } } },
  );
  assert.deepEqual(out, hostFailed);
  assert.deepEqual(events, []);
});

// A done of exactly n bytes of value; over by one is written by hand because the encoder refuses it.
function doneOfSize(n: number, overBy = 0): Uint8Array {
  const base = okBytes(encodeDone({ ok: true, value: new Uint8Array(n - overBy) }, "bytes"));
  if (overBy === 0) return base;
  const out = new Uint8Array(base.length + overBy);
  out.set(base);
  const v = new DataView(out.buffer);
  v.setUint32(0, out.length - 4, true);
  v.setUint32(10, n, true);
  return out;
}
const MiB = 1_048_576;
async function sendChunked(c: ServerConn, bytes: Uint8Array) {
  for (let at = 0; at < bytes.length; at += MiB) void c.sendFrame(bytes.subarray(at, at + MiB));
  await flush();
}

test("X2c.29 a done of 67,108,850 bytes is ok; one byte more is an over-cap breach", async () => {
  const okRun = await run({ onJob: (c) => sendChunked(c, doneOfSize(67_108_850)) });
  assert.equal(okRun.out.ok, true);
  assert.equal((okRun.out as any).value.length, 67_108_850);
  assert.deepEqual(okRun.events, []);
  const bad = await run({ onJob: (c) => sendChunked(c, doneOfSize(67_108_851, 1)) });
  assert.deepEqual(bad.out, hostFailed);
  const e = only(bad.events);
  assert.equal(e.kind, "protocol-breach");
  assert.equal(e.classification, "over-cap");
  assert.equal(e.security, true);
});

test("X2c.30 a limit past 2,147,483,647 ms is clamped in the job, never refused bad-job", async () => {
  const { out, server } = await run({}, { limitMs: 3_000_000_000 });
  assert.deepEqual(out, { ok: true, value: OK_BYTES });
  assert.equal((server.jobs[0] as any).op.ms, MAX_JOB_MS);
});

test("X2c.31 a terminal frame whose close follows in the same turn keeps its own outcome", async () => {
  const done = await run({
    onJob: (c) => {
      void okDone(c);
      void c.close();
    },
  });
  assert.deepEqual(done.out, { ok: true, value: OK_BYTES });
  assert.deepEqual(done.events, [], "no executor-lost event");
  const T = await loadTexts();
  const refused = await run({
    onJob: (c) => {
      void c.sendRefused("closed");
      void c.close();
    },
  });
  assertUnavailable(refused.out, T.REFUSED_TEXT.closed as string);
  assert.deepEqual(
    refused.events.map((e) => e.kind),
    ["start-failed"],
    "no executor-lost event",
  );
});

test("X2c.32 a frame after done is dropped with no event, and it reached a closed carrier", async () => {
  const lines: string[] = [];
  let closedAtLate: boolean | undefined;
  const g = { calls: 0 };
  const { out, events, server } = await run(
    {
      onJob: async (c) => {
        await okDone(c);
        closedAtLate = c.frontClosed;
        await c.sendLog("late");
        await c.sendCall(1, "object", "get", ["k"]);
      },
    },
    { onLog: (e) => lines.push(e.line), imports: { object: { get: () => g.calls++ } } },
  );
  // onJob keeps running after the front settles; wait for its late sends before reading what they found.
  await server.conns[0]?.answered;
  assert.equal(closedAtLate, true, "the late frames were sent after the front settled and closed");
  assert.deepEqual(out, { ok: true, value: OK_BYTES });
  assert.deepEqual(events, []);
  assert.deepEqual(lines, []);
  assert.equal(g.calls, 0);
});

test("X2c.33 a frame split across three messages, and log, log, done in one message, give the same outcome", async () => {
  const done = okBytes(encodeDone({ ok: true, value: OK_BYTES }, "bytes"));
  const third = Math.ceil(done.length / 3);
  const split = await run({
    onJob: async (c) => {
      for (let at = 0; at < done.length; at += third)
        void c.sendFrame(done.subarray(at, at + third));
      await flush();
    },
  });
  const lines: string[] = [];
  const log = (s: string) => okBytes(encodeLog({ stream: "log", line: s }));
  const joined = new Uint8Array([...log("a"), ...log("b"), ...done]);
  const one = await run(
    { onJob: (c) => c.sendFrame(joined) },
    { onLog: (e) => lines.push(e.line) },
  );
  assert.deepEqual(split.out, { ok: true, value: OK_BYTES });
  assert.deepEqual(one.out, split.out);
  assert.deepEqual(lines, ['"a"', '"b"'], "the lines arrived in order");
});

// A request the front is still serving when the next frame arrives.
async function whileOutstanding(send: (c: ServerConn) => Promise<void> | void) {
  const g = gate();
  const r = await run(
    {
      onJob: async (c) => {
        void c.sendCall(1, "identity", "roles", []);
        await flush();
        await send(c);
      },
    },
    { imports: rolesImport(g.open) },
  );
  g.release();
  return r;
}

test("X2c.34 a call frame while a result is pending is a message-while-outstanding breach", async () => {
  const { out, events } = await whileOutstanding(
    (c) => void c.sendCall(2, "identity", "roles", []),
  );
  assert.deepEqual(out, hostFailed);
  const e = only(events);
  assert.equal(e.classification, "message-while-outstanding");
  assert.equal(e.security, true);
});

test("X2c.35 a log frame while a call is outstanding is a breach", async () => {
  const { out, events } = await whileOutstanding((c) => void c.sendLog("x"));
  assert.deepEqual(out, hostFailed);
  assert.equal(only(events).kind, "protocol-breach");
  assert.equal(events[0]?.security, true);
});

test("X2c.37 a done while a call is outstanding is a breach", async () => {
  const { out, events } = await whileOutstanding((c) => void okDone(c));
  assert.deepEqual(out, hostFailed);
  assert.equal(only(events).kind, "protocol-breach");
  assert.equal(events[0]?.security, true);
});

test("X2c.36 a 65th log line is a log-flood breach", async () => {
  let seen = 0;
  const { out, events } = await run(
    {
      onJob: async (c) => {
        for (let i = 0; i < 65; i++) void c.sendLog("l" + i);
        await flush();
      },
    },
    { onLog: () => void seen++ },
  );
  assert.equal(seen, 64, "the first 64 lines reached the sink");
  assert.deepEqual(out, hostFailed);
  const e = only(events);
  assert.equal(e.classification, "log-flood");
  assert.equal(e.security, true);
});

test("X2c.38 a text message, a 1,048,577-byte message and a Blob are breaches", async () => {
  const cases: [string, unknown][] = [
    ["text-message", "text"],
    ["message-too-large", new ArrayBuffer(1_048_577)],
    ["not-binary", new Blob([new Uint8Array(8)])],
  ];
  for (const [why, data] of cases) {
    const { out, events } = await run({ onJob: (c) => c.sendRaw(data) });
    assert.deepEqual(out, hostFailed, why);
    const e = only(events);
    assert.equal(e.kind, "protocol-breach", why);
    assert.equal(e.classification, why);
    assert.equal(e.security, true);
  }
});

test("X2c.12b the parent-ended text is the front's own, is not an operator case and names no internals", async () => {
  const T = await loadTexts();
  const text = T.REFUSED_TEXT["parent-ended"] as string;
  assert.equal(typeof text, "string");
  assert.ok(text.length > 0 && text.endsWith("and nothing ran"), text);
  assert.ok(!text.startsWith("operator: "), "an operator text would drop Retry-After");
  assert.equal(text, text.replace(/[^\x20-\x7e]/g, ""), "printable ASCII only");
  // The text says what happened to the call; no pid, slot, path, token or tree name belongs in it.
  assert.ok(!/\b(pid|slot|token|tenant|socket|\/)\b|[0-9]|\//i.test(text), text);
});

test("X2c.39 frames the phase does not allow, a second hello and a refused with reason 7 are breaches", async () => {
  const U8 = { k: "u8" } as const;
  const frame = (type: number, parts: any[] = [[U8, 0]]) => okBytes(build(type, 0, parts));
  const second = okBytes(encodeServerHello(HELLO));
  const frames: [string, Uint8Array][] = [
    ["0x01", frame(0x01)],
    ["0x02", frame(0x02)],
    ["0x81", frame(0x81)],
    ["0x82", frame(0x82)],
    ["0xc1", frame(0xc1)],
    ["second hello", second],
    ["refused reason 7", frame(0x42, [[U8, 7]])],
  ];
  for (const [name, bytes] of frames) {
    const { out, events } = await run({ onJob: (c) => c.sendFrame(bytes) });
    assert.deepEqual(out, hostFailed, name);
    const e = only(events);
    assert.equal(e.kind, "protocol-breach", name);
    assert.equal(e.security, true, name);
  }
});

// ---- serving imports ----

test("X2c.40 compose receives the time left on the front's clock at serve time", async () => {
  const seen: unknown[][] = [];
  const clockRef: { c?: FakeClock } = {};
  const mod = await loadCall();
  const clock = new FakeClock();
  clockRef.c = clock;
  const server = scriptedServer(
    {
      pool: {
        invoke: async (_s, _i, o) => {
          clock.t = 5_000;
          await o.forwarding.forward("compose", "invoke", ["a", new Uint8Array(0)]);
          return { ok: true, value: OK_BYTES };
        },
      },
    },
    clock,
  );
  live.push(server);
  const out = await mod.runCall(
    {
      op: invokeOp(),
      limitMs: LIMIT,
      http: false,
      imports: {
        compose: {
          invoke: (...a: unknown[]) => {
            seen.push(a);
            return new Uint8Array(0);
          },
        },
      },
    },
    { open: server.upgrade, clock, pinned: PINNED, emit: () => {}, backoff: fakeBackoff() },
  );
  assert.equal(out.ok, true);
  assert.equal(seen.length, 1, "the compose closure ran");
  assert.equal(seen[0]?.length, 3);
  assert.deepEqual(timeLeft(seen[0]?.at(-1)), { remainingMs: LIMIT - 5_000 });
});

test("X2c.41 an import that is not an own data property is unsupported, and its pair counts as handed", async () => {
  let ran = 0;
  const inherited = Object.create({
    get: () => {
      ran++;
      return { tag: "text", val: "no" };
    },
  });
  const withGetter = {};
  Object.defineProperty(withGetter, "get", {
    get() {
      ran++;
      return () => ({ tag: "text", val: "no" });
    },
  });
  for (const object of [inherited, withGetter]) {
    let reply: unknown;
    const { out } = await run(
      {
        pool: {
          invoke: async (_s, _i, o) => {
            reply = await o.forwarding.forward("object", "get", ["k"]);
            return {
              ok: false,
              error: {
                code: "unsupported-feature",
                message: "object.get is not supplied",
                minted: true,
              },
            };
          },
        },
      },
      { imports: { object } },
    );
    assert.deepEqual(reply, { k: "unsupported" });
    assert.equal(ran, 0, "no inherited function or getter ever ran");
    assert.deepEqual(out, {
      ok: false,
      error: { code: "unsupported-feature", message: "object.get is not supplied", minted: true },
    });
  }
});

test("X2c.42 http, heapBytes, tree, correlationId and log ride the job as given", async () => {
  const tree = { token: "tok-1", tenant: "ab".repeat(8), nested: true };
  const given = await run(
    {},
    { http: true, heapBytes: 1_000_000, tree, correlationId: "corr-42", onLog: () => {} },
  );
  const job = given.server.jobs[0] as any;
  assert.equal(job.http, true);
  assert.equal(job.heapBytes, 1_000_000);
  assert.deepEqual({ ...job.tree }, tree);
  assert.equal(job.correlationId, "corr-42");
  assert.equal(job.log, true);
  const bare = await run({});
  const j2 = bare.server.jobs[0] as any;
  assert.equal(j2.http, false);
  assert.equal(j2.log, false, "no onLog, no log frames");
  assert.equal(j2.heapBytes, undefined);
  assert.equal(j2.tree, undefined);
  assert.equal(j2.correlationId, undefined);
});

test("X2c.43 after a timeout a late call frame runs no closure and a late log line reaches no sink", async () => {
  const g = gate();
  let closureRuns = 0;
  const lines: string[] = [];
  let closedAtLate: boolean | undefined;
  const { p, clock, server } = await start(
    {
      onJob: async (c) => {
        await g.open;
        closedAtLate = c.frontClosed;
        void c.sendCall(1, "object", "get", ["k"]);
        await c.sendLog("late");
      },
    },
    { imports: { object: { get: () => closureRuns++ } }, onLog: (e) => lines.push(e.line) },
  );
  await flush();
  await clock.advance(LIMIT);
  assert.deepEqual(await p, timedOut);
  g.release();
  await flush();
  await flush();
  assert.equal(closedAtLate, true, "the late frames went to a closed front");
  assert.equal(closureRuns, 0);
  assert.deepEqual(lines, []);
  assert.equal(server.conns[0]?.socket.sent.length, 1, "no result frame followed");
});

// ---- validate and compile ----

for (const op of [
  { k: "validate", source: "s" },
  { k: "compile", component: new Uint8Array([0, 97, 115, 109]), recompile: false },
]) {
  test(`X2c.44 a ${op.k} that goes silent times out at 10,000 ms and its job carries no ms`, async () => {
    const { p, clock, server } = await start(
      { pool: { validate: async (_s, o) => silent(o), compile: async (_c, o) => silent(o) } },
      { op, limitMs: 10_000 },
    );
    await flush();
    await clock.advance(10_000);
    assert.deepEqual(await p, timedOut);
    const job = server.jobs[0] as any;
    assert.equal(job.op.k, op.k);
    assert.equal("ms" in job.op, false);
  });
}

test("X2c.44 a compile done with the wrong envelope hash is a bad-outcome breach and a right one returns the record", async () => {
  const artifact = new Uint8Array([1, 2, 3, 4]);
  const record = (hash: string) => ({
    artifactSha256: hash,
    imports: ["rest-act:plugin/object"],
    functions: ["main#run"],
    artifact,
  });
  const compile = (hash: string) => async () => ({ ok: true as const, value: record(hash) });
  const op = { k: "compile", component: new Uint8Array([0, 97, 115, 109]), recompile: true };
  const right = createHash("sha256").update(artifact).digest("hex");
  const good = await run({ pool: { compile: compile(right) } }, { op });
  assert.deepEqual(good.out, { ok: true, value: record(right) });
  const bad = await run({ pool: { compile: compile("0".repeat(64)) } }, { op });
  assert.deepEqual(bad.out, hostFailed);
  const e = only(bad.events);
  assert.equal(e.classification, "bad-outcome");
  assert.equal(e.security, true);
});

test("X2c.45 an onLog that throws makes a later ok done a host-error", async () => {
  const { out } = await run(
    {
      onJob: async (c) => {
        await c.sendLog("boom");
        await okDone(c);
      },
    },
    {
      onLog: () => {
        throw new Error("sink broke");
      },
    },
  );
  assert.deepEqual(out, {
    ok: false,
    error: { code: "host-error", message: "onLog failed in the host", minted: true },
  });
});

// ---- the handshake on its own ----

test("X2c.47 openAndReadHello leaves no connection open for any result but hello", async () => {
  const mod = await loadCall();
  const big = new Uint8Array(9);
  new DataView(big.buffer).setUint32(0, 40_000, true);
  big[4] = 0x41;
  const logFirst = okBytes(encodeLog({ stream: "log", line: "x" }));
  const cases: [string, ServerScript, (r: any) => void][] = [
    ["reject", { upgrade: "reject" }, (r) => assert.equal(r.classification, "unreachable")],
    ["404", { upgrade: 404 }, (r) => assert.equal(r.classification, "upgrade")],
    ["503", { upgrade: 503 }, (r) => assert.equal(r.k, "server-full")],
    ["wire 2", { hello: wire2Hello() }, (r) => assert.deepEqual([r.k, r.wire], ["wire", 2])],
    [
      "cut hello",
      { hello: cutHello() },
      (r) => assert.deepEqual([r.k, r.why], ["bad-hello", "malformed"]),
    ],
    [
      "big hello",
      { hello: big },
      (r) => assert.deepEqual([r.k, r.why], ["bad-hello", "over its cap"]),
    ],
    [
      "log first",
      { hello: logFirst },
      (r) => assert.deepEqual([r.k, r.why], ["bad-hello", "another frame first"]),
    ],
    [
      "refused",
      { hello: "none", onHello: (c) => c.sendRefused("backoff") },
      (r) => assert.deepEqual([r.k, r.reason], ["refused", "backoff"]),
    ],
  ];
  for (const [name, script, check] of cases) {
    const clock = new FakeClock();
    const server = scriptedServer(script, clock);
    live.push(server);
    const r = await mod.openAndReadHello(server.upgrade, { deadlineAt: LIMIT, clock });
    check(r);
    await server.settled();
    assert.equal(server.openCount, 0, name + " closed its socket");
  }
  const clock = new FakeClock();
  const none = scriptedServer({}, clock);
  live.push(none);
  const late = await mod.openAndReadHello(none.upgrade, { deadlineAt: 0, clock });
  assert.equal(late.k, "deadline");
  assert.equal(none.upgrades.length, 0, "no time left: no upgrade");
  // The hello result is the one that keeps its socket, until the caller closes it.
  const ok = scriptedServer({}, clock);
  live.push(ok);
  const hello = await mod.openAndReadHello(ok.upgrade, { deadlineAt: LIMIT, clock });
  assert.equal(hello.k, "hello");
  assert.equal(ok.openCount, 1);
  hello.conn.close();
  await ok.settled();
  assert.equal(ok.openCount, 0);
});

// ---- review round: timers, clock reads, memory bound, fallbacks ----

// Node and workerd fire a timer whose delay passes 2,147,483,647 ms after 1 ms; FakeClock never clamps.
class ClampingClock extends FakeClock {
  delays: number[] = [];
  constructor() {
    super();
    const base = this.setTimeout;
    this.setTimeout = (fn: () => void, ms = 0) => {
      this.delays.push(ms);
      return base(fn, ms > MAX_JOB_MS ? 1 : ms);
    };
  }
}

test("X2c.30 a limit past the timer maximum keeps the call open and re-arms until the deadline", async () => {
  const clock = new ClampingClock();
  const LONG = 3_000_000_000;
  const { p, server } = await start(
    { pool: { invoke: async (_s, _i, o) => silent(o) } },
    { limitMs: LONG },
    { clock },
  );
  let settled = false;
  void p.then(() => {
    settled = true;
  });
  await flush();
  assert.equal(server.jobs.length, 1, "the job was out");
  await clock.advance(1_000);
  assert.equal(settled, false, "a timer clamped to 1 ms must not end a call with time left");
  await clock.advance(MAX_JOB_MS);
  assert.equal(settled, false, "still 852,516,353 ms left after the first re-arm");
  await clock.advance(LONG);
  assert.deepEqual(await p, timedOut);
  assert.ok(
    clock.delays.every((d) => d <= MAX_JOB_MS),
    "no timer was armed past the maximum: " + clock.delays,
  );
});

// Reads one value per call after arming, so the clock can reach the deadline between two reads of one turn.
class DriftClock extends FakeClock {
  drift = 0;
  constructor() {
    super();
    this.now = () => {
      const v = this.t;
      this.t += this.drift;
      return v;
    };
  }
}

test("X2c.48 the job's ms comes from one clock read: a clock that reaches the limit mid-turn is the front's timeout, never bad-job", async () => {
  const clock = new DriftClock();
  const { p, server, events, backoff } = await start(
    {
      pool: { invoke: async (_s, _i, o) => silent(o) },
      onHello: () => {
        clock.t = LIMIT - 1;
        clock.drift = 1;
      },
    },
    {},
    { clock },
  );
  await flush();
  clock.drift = 0;
  await clock.advance(LIMIT);
  const out = await p;
  assert.deepEqual(out, timedOut, "a refused bad-job would be unavailable");
  assert.deepEqual(events, []);
  assert.equal(backoff.calls.includes("failed:7"), false);
  for (const j of server.jobs) assert.ok((j.op as any).ms >= 1);
});

test("X2c.49 a hello that arrives with no time left, the timer not yet fired, settles timeout and sends no job", async () => {
  const clock = new FakeClock();
  const { out, server, events } = await run(
    {
      onHello: () => {
        clock.t = LIMIT;
      },
    },
    {},
    { clock },
  );
  assert.deepEqual(out, timedOut);
  assert.equal(server.jobs.length, 0);
  assert.deepEqual(events, []);
});

// A terminal frame followed by a flood, in one message.
const flood = (first: Uint8Array) => {
  const line = okBytes(encodeLog({ stream: "log", line: "x" }));
  return new Uint8Array([...first, ...Array.from({ length: 50 }, () => [...line]).flat()]);
};

test("X2c.50 after a done or refused frame the connection queues and decodes nothing more", async () => {
  const mod = await loadCall();
  const done = okBytes(encodeDone({ ok: true, value: OK_BYTES }, "bytes"));
  const refused = (await import("../src/external/wire.ts")).encodeRefused("closed");
  for (const [name, first, tag] of [
    ["done", done, "message"],
    ["refused", refused, "refused"],
  ] as const) {
    const clock = new FakeClock();
    const server = scriptedServer({ onHello: (c) => c.sendFrame(flood(first)) }, clock);
    live.push(server);
    const r = await mod.openAndReadHello(server.upgrade, { deadlineAt: LIMIT, clock });
    assert.equal(r.k, "hello");
    const one = await r.conn.next();
    assert.equal(one.frame?.k, tag, name);
    const second = await Promise.race([r.conn.next(), flush().then(() => "nothing")]);
    assert.equal(second, "nothing", name + ": a frame after the terminal one was queued");
    r.conn.close();
  }
});

test("X2c.50 a flood after a compile done leaves the done's outcome, no log line and a closed socket", async () => {
  const artifact = new Uint8Array([1, 2, 3, 4]);
  const record = {
    artifactSha256: createHash("sha256").update(artifact).digest("hex"),
    imports: ["rest-act:plugin/object"],
    functions: ["main#run"],
    artifact,
  };
  const lines: string[] = [];
  const op = { k: "compile", component: new Uint8Array([0, 97, 115, 109]), recompile: false };
  const { out, server } = await run(
    {
      onJob: (c) =>
        c.sendFrame(flood(okBytes(encodeDone({ ok: true, value: record } as any, "envelope")))),
    },
    { op, onLog: (e) => lines.push(e.line) },
  );
  assert.deepEqual(out, { ok: true, value: record });
  assert.deepEqual(lines, []);
  await server.settled();
  assert.equal(server.conns[0]?.frontClosed, true);
});

test("X2c.51 a timeout claim 1.5 ms short of the limit is the claim, unminted", async () => {
  const { out } = await timeoutAt(1.5);
  assert.deepEqual(out, {
    ok: false,
    error: { code: "timeout", message: "server says late", minted: false },
  });
});

test("X2c.52 a reply that cannot be encoded ends the call host-error and sends no result frame", async () => {
  let conn: ServerConn | undefined;
  const { out, events } = await run(
    {
      onJob: async (c) => {
        conn = c;
        void c.call("object", "get", ["k"]);
      },
    },
    // A text value that is not a string: structuredClone accepts it, the result codec cannot write it.
    { imports: { object: { get: async () => ({ tag: "text", val: 5 }) } } },
  );
  assert.deepEqual(out, hostFailed);
  assert.deepEqual(events, []);
  assert.equal(conn?.socket.sent.length, 1, "only the job was sent");
});

test("X2c.53 a job that cannot be sent is a failed connect: unavailable, start-failed hello, failed()", async () => {
  const T = await loadTexts();
  const { out, events, backoff, server } = await run({
    onHello: (c) => {
      c.socket.sendThrows = true;
    },
  });
  assertUnavailable(out, T.CONNECT_FAILED, 1000);
  const e = only(events);
  assert.equal(e.kind, "start-failed");
  assert.equal(e.classification, "hello");
  assert.ok(backoff.calls.includes("failed:7"), backoff.calls.join());
  assert.equal(server.jobs.length, 0);
});

// ---- absent fields of the handshake (#760) ----

test("own handshake: an inherited aborted signal does not end it", async () => {
  const mod = await loadCall();
  const clock = new FakeClock();
  const server = scriptedServer({}, clock);
  live.push(server);
  const r = await pollutedAsync("signal", AbortSignal.abort(), () =>
    mod.openAndReadHello(server.upgrade, { deadlineAt: LIMIT, clock }),
  );
  assert.equal(r.k, "hello");
  r.conn.close();
  await server.settled();
});

// A rejection carries no status; an answer that is no object carries no message or reference.
for (const [name, value, open] of [
  ["status", 418, () => Promise.reject(undefined)],
  ["message", "evil", () => Promise.resolve(undefined)],
  ["reference", "evil", () => Promise.resolve(undefined)],
] as const)
  test(`own handshake: a failed connect reports no inherited ${name}`, async () => {
    const mod = await loadCall();
    const events: PendingEvent[] = [];
    await pollutedAsync(name, value, () =>
      mod.runCall(
        { op: { k: "validate", source: "s" }, limitMs: LIMIT, http: false },
        {
          open,
          clock: new FakeClock(),
          pinned: PINNED,
          emit: (e) => events.push(e),
          backoff: {
            admit: () => ({ k: "go", token: 1 }),
            failed: () => 1000,
            connected: () => {},
          },
        },
      ),
    );
    assert.equal(events.length, 1);
    assert.equal((events[0] as { untrustedHead?: string }).untrustedHead, undefined);
  });

for (const name of ["status", "message", "reference"] as const)
  test(`own handshake: a connect with no hello reports no inherited ${name}`, async () => {
    const mod = await loadCall();
    for (const [onHello, wait] of [
      [undefined, 5_000],
      [(c: ServerConn) => c.close(), 0],
    ] as const) {
      const clock = new FakeClock();
      const server = scriptedServer({ hello: "none", ...(onHello ? { onHello } : {}) }, clock);
      live.push(server);
      const r = await pollutedAsync(name, "evil", async () => {
        const p = mod.openAndReadHello(server.upgrade, { deadlineAt: LIMIT, clock });
        await flush();
        if (wait) clock.advance(wait);
        return p.then((x) => [x.k, x.classification, x[name]]);
      });
      assert.deepEqual(r, ["connect-failed", "hello", undefined]);
      await server.settled();
    }
  });

test("own cleanup: a call that throws before it starts calls no inherited cleanup", async () => {
  const mod = await loadCall();
  let called = 0;
  await pollutedAsync(
    "cleanup",
    () => {
      called++;
    },
    () =>
      mod.runCall(
        { op: { k: "validate", source: "s" }, limitMs: LIMIT, http: false },
        {
          open: () => Promise.reject(undefined),
          clock: new FakeClock(),
          pinned: PINNED,
          emit: () => {},
          backoff: {
            admit: () => {
              throw new Error("admit");
            },
            failed: () => 1000,
            connected: () => {},
          },
        },
      ),
  );
  assert.equal(called, 0);
});

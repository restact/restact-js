// ADR 0042 slice X4b: one connection of the executor server (src/node/external/connection.ts and budget.ts). The client is
// hostile, so most tests are about what it cannot make the server keep, send or do. No socket, no ws and no real time.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Reply } from "../src/dispatch.ts";
import type { PendingEvent } from "../src/events.ts";
import { MAX_MESSAGE_BYTES } from "../src/external/stream.ts";
import {
  CAP,
  type ExternalJob,
  encodeServerHello,
  type JobOp,
  MAX_JOB_MS,
  REFUSED_REASONS,
} from "../src/external/wire.ts";
import {
  createReceived,
  createUnsent,
  type Received,
  UNSENT_PER_CONNECTION,
  type Unsent,
} from "../src/node/external/budget.ts";
import {
  JOB_WAIT_MS,
  LIMIT_GRACE_MS,
  MARGIN_MS,
  openConnection,
  type ServerConnection,
} from "../src/node/external/connection.ts";
import { encodeCall, encodeLog, encodeResult } from "../src/process/frames.ts";
import { HELLO } from "./external-helpers.ts";
import {
  FakeEnd,
  type FakePool,
  fakePool,
  framesOf,
  jobFrame,
  type PoolCall,
  RecordingClock,
} from "./external-server-helpers.ts";
import { cat, plain, prng, type Rng, splitRandom, verdictOf } from "./process-helpers.ts";
import { flush, watch } from "./scheduler-helpers.ts";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const HELLO_BYTES = (() => {
  const e = encodeServerHello(HELLO);
  assert.ok(e.ok);
  return e.bytes;
})();
const BIG = 268_435_456;

type Shared = { received: Received; unsent: Unsent; clock: RecordingClock };
const shared = (o: { received?: number; perConnection?: number; total?: number } = {}): Shared => ({
  received: createReceived(o.received ?? BIG),
  unsent: createUnsent({
    perConnection: o.perConnection ?? UNSENT_PER_CONNECTION,
    total: o.total ?? 4 * UNSENT_PER_CONNECTION,
  }),
  clock: new RecordingClock(),
});

type Rig = Shared & {
  end: FakeEnd;
  pool: FakePool;
  events: PendingEvent[];
  c: ServerConnection;
  send(bytes: Uint8Array): void;
  // The server's frames after the hello.
  frames(): ReturnType<typeof framesOf>;
};
function open(
  s: Shared = shared(),
  o: { pool?: FakePool; end?: FakeEnd; emit?: (e: PendingEvent) => void } = {},
): Rig {
  const end = o.end ?? new FakeEnd();
  const pool = o.pool ?? fakePool();
  const events: PendingEvent[] = [];
  const c = openConnection({
    socket: end,
    pool,
    hello: HELLO_BYTES,
    received: s.received,
    unsent: s.unsent,
    clock: s.clock,
    emit: o.emit ?? ((e) => void events.push(e)),
  });
  return {
    ...s,
    end,
    pool,
    events,
    c,
    send: (b) => c.message(b, true),
    frames: () => framesOf(end.sent).slice(1),
  };
}

const INVOKE: JobOp = { k: "invoke", source: "src", input: enc("in"), ms: 1000 };
const VALIDATE: JobOp = { k: "validate", source: "src" };
const WASM_INVOKE: JobOp = {
  k: "wasm-invoke",
  artifact: enc("art"),
  expectedSha256: "cd".repeat(32),
  fuel: 1234,
  memoryBytes: 65_536,
  input: enc("in"),
  ms: 2000,
};
const COMPILE: JobOp = { k: "compile", component: enc("cmp"), recompile: true };

const callOf = (r: Rig, i = 0): PoolCall => {
  const c = r.pool.calls[i];
  assert.ok(c, "the pool was not called (call " + i + ")");
  return c;
};
// A connection with a job handed to the pool.
async function running(
  s: Shared = shared(),
  op: JobOp = INVOKE,
  extra: Parameters<typeof jobFrame>[1] = {},
  o: Parameters<typeof open>[1] = {},
): Promise<Rig> {
  const r = open(s, o);
  r.send(jobFrame(op, extra));
  await flush();
  callOf(r);
  return r;
}
const forward = (r: Rig, iface = "identity", fn = "roles", args: unknown[] = []) => {
  const p = callOf(r).o.forwarding.forward(iface, fn, args);
  return { p, w: watch(p) };
};
const resultFrame = (id: number, reply: Reply, iface = "identity", fn = "roles"): Uint8Array =>
  encodeResult(id, reply, iface, fn).bytes;
const OK: Reply = { k: "ok", v: ["r"] };
const le32 = (n: number): Uint8Array =>
  Uint8Array.of(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24);
// The nine header bytes of a frame of `total` bytes.
const header = (type: number, total: number): Uint8Array =>
  cat(le32(total - 4), Uint8Array.of(type, 0, 0, 0, 0));
const ok = (value: unknown) => ({ ok: true as const, value });
const fail = (code: string, extra: object = {}) => ({
  ok: false as const,
  error: { code, message: "m", minted: true, ...extra } as never,
});
const eventOf = (e: PendingEvent) => ({
  kind: e.kind,
  slot: e.slot,
  correlationId: e.correlationId,
  classification: e.classification,
  security: e.security,
});
const breach = (classification: string, correlationId: string | null = null) => ({
  kind: "protocol-breach",
  slot: null,
  correlationId,
  classification,
  security: true,
});
const lost = (correlationId: string | null = null) => ({
  kind: "executor-lost",
  slot: null,
  correlationId,
  classification: "buffer-full",
  security: false,
});
const jobWait = {
  kind: "start-failed",
  slot: null,
  correlationId: null,
  classification: "job-wait",
  security: false,
};
// The done frame's outcome, decoded as the front would for that operation.
function doneOf(r: Rig, i = 0) {
  const f = r.frames()[i];
  assert.ok(f && f.k === "message" && f.m.t === "done", "no done frame: " + JSON.stringify(f?.k));
  return f.m.outcome as { ok: boolean; value?: unknown; error?: { code: string } };
}
const bytesSent = (r: Rig): number => r.end.sent.reduce((n, p) => n + p.length, 0);
// A call frame of exactly `size` bytes.
const callName = (size: number): string => {
  const empty = encodeCall(1, "object", "get", [""]);
  assert.ok(empty.ok);
  return "n".repeat(size - empty.bytes.length);
};

test("X4b3.01 opening sends exactly the hello's bytes and arms one timer of 5,000 ms", () => {
  assert.equal(JOB_WAIT_MS, 5_000);
  assert.equal(MARGIN_MS, 250);
  assert.equal(LIMIT_GRACE_MS, 5_000);
  const r = open();
  assert.deepEqual(plain(cat(...r.end.sent)), plain(HELLO_BYTES));
  assert.deepEqual(r.clock.armed, [5_000]);
  assert.equal(r.clock.pending, 1);
  assert.deepEqual(r.end.closes, []);
  assert.equal(r.end.terminated, 0);
  assert.deepEqual(r.events, []);
});

test("X4b3.02 an invoke reaches the pool with every field of its job and the server's deadline", async () => {
  const tree = { token: "tok", tenant: "ab".repeat(16), nested: true };
  const r = await running(shared(), INVOKE, {
    http: true,
    heapBytes: 33_554_432,
    tree,
    correlationId: "corr-1",
  });
  assert.equal(r.pool.calls.length, 1);
  const c = callOf(r);
  assert.equal(c.kind, "invoke");
  assert.equal(c.source, "src");
  assert.deepEqual(plain(c.input), enc("in"));
  assert.equal(c.o.deadlineMs, 1250);
  assert.equal(c.o.http, true);
  assert.equal(c.o.heapBytes, 33_554_432);
  assert.deepEqual(plain(c.o.tree), tree);
  assert.equal(c.o.correlationId, "corr-1");
  assert.equal(c.o.signal.aborted, false);
  assert.equal(c.o.forwarding.log, true);

  const bare = await running(shared(), INVOKE);
  for (const k of ["heapBytes", "tree", "correlationId"])
    assert.equal(Object.hasOwn(callOf(bare).o, k), false, k + " was set for a job without it");
  assert.equal(callOf(bare).o.http, false);

  const max = await running(shared(), { ...INVOKE, ms: MAX_JOB_MS } as JobOp);
  assert.equal(callOf(max).o.deadlineMs, MAX_JOB_MS);
  // A delay past 2^31 - 1 fires after 1 ms, so the limit timer must not exceed it either.
  assert.deepEqual(max.clock.armed, [JOB_WAIT_MS, MAX_JOB_MS]);
});

test("X4b3.03 validate, compile and wasm-invoke reach the pool's calls of the same name", async () => {
  const v = await running(shared(), VALIDATE);
  assert.equal(callOf(v).kind, "validate");
  assert.equal(callOf(v).source, "src");
  assert.equal(Object.hasOwn(callOf(v).o, "deadlineMs"), false, "validate carries no limit");
  assert.equal(v.clock.pending, 0, "validate armed a limit timer");

  const cc = await running(shared(), COMPILE);
  assert.equal(callOf(cc).kind, "compile");
  assert.deepEqual(plain(callOf(cc).component), enc("cmp"));
  assert.equal(callOf(cc).o.recompile, true);
  assert.equal(Object.hasOwn(callOf(cc).o, "deadlineMs"), false, "compile carries no limit");
  assert.equal(cc.clock.pending, 0, "compile armed a limit timer");

  const w = await running(shared(), WASM_INVOKE);
  const c = callOf(w);
  assert.equal(c.kind, "wasm-invoke");
  assert.deepEqual(plain(c.artifact), enc("art"));
  assert.deepEqual(plain(c.input), enc("in"));
  assert.equal(c.o.expectedSha256, "cd".repeat(32));
  assert.equal(c.o.fuel, 1234);
  assert.equal(c.o.memoryBytes, 65_536);
  assert.equal(c.o.deadlineMs, 2250);
  assert.equal(w.clock.pending, 1);
});

test("X4b3.04 an ok outcome of each operation is one done frame, then close 1000", async () => {
  const envelope = {
    artifactSha256: "ab".repeat(32),
    imports: ["x"],
    functions: ["f"],
    artifact: Uint8Array.of(1, 2),
  };
  const cases: [JobOp, "bytes" | "none" | "envelope", unknown][] = [
    [INVOKE, "bytes", enc("out")],
    [VALIDATE, "none", undefined],
    [COMPILE, "envelope", envelope],
    [WASM_INVOKE, "bytes", enc("out2")],
  ];
  for (const [op, expect, value] of cases) {
    const r = await running(shared(), op);
    callOf(r).resolve(ok(value));
    await flush();
    const frames = r.frames();
    assert.equal(frames.length, 1, op.k + ": one done frame");
    assert.ok(frames[0]?.k === "message" && frames[0].m.t === "done", op.k + ": not done");
    const v = verdictOf(frames[0].m, expect);
    assert.equal(v.k, "done", op.k + ": the front refuses the done frame");
    assert.deepEqual(
      plain((v as { outcome: { value?: unknown } }).outcome),
      plain({ ok: true, value }),
      op.k,
    );
    assert.deepEqual(r.end.closes, [1000], op.k);
    assert.equal(r.end.terminated, 0, op.k);
    assert.deepEqual(r.events, [], op.k);
    assert.equal(r.clock.pending, 0, op.k + ": a timer outlived done");
  }
});

test("X4b3.05 a pool refusal before any frame is refused with its reason", async () => {
  const reasons = REFUSED_REASONS.filter((x) => x !== "bad-job");
  assert.deepEqual(reasons, [
    "closed",
    "queue-full",
    "backoff",
    "child-start-failed",
    "operator",
    "parent-ended",
  ]);
  for (const reason of reasons) {
    const r = await running();
    callOf(r).resolve(fail("unavailable", { reason }));
    await flush();
    assert.deepEqual(plain(r.frames()), [{ k: "refused", reason }], reason);
    assert.deepEqual(r.end.closes, [1000], reason);
    assert.deepEqual(r.events, [], reason);
  }
});

test("X4b3.06 unavailable without an own reason, or after a frame, is done", async () => {
  const check = (r: Rig, at: number, name: string) => {
    const o = doneOf(r, at);
    assert.equal(o.error?.code, "unavailable", name);
    assert.deepEqual(r.end.closes, [1000], name);
    assert.equal(
      r.frames().some((f) => f.k === "refused"),
      false,
      name + ": refused was sent",
    );
  };
  const none = await running();
  callOf(none).resolve(fail("unavailable"));
  await flush();
  check(none, 0, "no reason");

  const inherited = await running();
  Object.defineProperty(Object.prototype, "reason", { value: "closed", configurable: true });
  try {
    callOf(inherited).resolve(fail("unavailable"));
    await flush();
  } finally {
    delete (Object.prototype as { reason?: unknown }).reason;
  }
  check(inherited, 0, "inherited reason");

  const logged = await running();
  callOf(logged).o.forwarding.rawLog({ stream: "log", line: "a" });
  callOf(logged).resolve(fail("unavailable", { reason: "closed" }));
  await flush();
  check(logged, 1, "after a log frame");

  const called = await running();
  const f = forward(called);
  called.send(resultFrame(1, OK));
  await flush();
  assert.equal(f.w.done, true);
  callOf(called).resolve(fail("unavailable", { reason: "closed" }));
  await flush();
  check(called, 1, "after an answered call");
});

test("X4b3.07 a job that fails its checks is refused bad-job and never reaches the pool", async () => {
  const unknown = jobFrame(VALIDATE).slice();
  unknown[unknown.length - (1 + 4 + 3)] = 9; // the operation tag, before the source "src"
  const cases: [string, Uint8Array][] = [
    ["ms 0", jobFrame({ ...INVOKE, ms: 0 } as JobOp)],
    ["unknown operation", unknown],
    ["129-character id", jobFrame(INVOKE, { correlationId: "c".repeat(129) })],
  ];
  for (const [name, frame] of cases) {
    const r = open();
    r.send(frame);
    await flush();
    assert.deepEqual(plain(r.frames()), [{ k: "refused", reason: "bad-job" }], name);
    assert.deepEqual(r.end.closes, [1000], name);
    assert.equal(r.pool.calls.length, 0, name + ": the pool was called");
    assert.deepEqual(r.events, [], name);
    assert.equal(r.clock.pending, 0, name + ": a timer is left");
  }
});

test("X4b3.08 calls are numbered from 1 and each reply reaches its own promise unchanged", async () => {
  const r = await running();
  const replies: [string, string, unknown[], Reply][] = [
    ["identity", "roles", [], OK],
    ["object", "get", ["name"], { k: "refuse", code: "forbidden", message: "no" }],
    ["object", "get", ["other"], { k: "unsupported" }],
    ["identity", "roles", [], { k: "host" }],
  ];
  for (const [i, [iface, fn, args, reply]] of replies.entries()) {
    const { w } = forward(r, iface, fn, args);
    await flush();
    const f = r.frames()[i];
    assert.ok(f && f.k === "message" && f.m.t === "bridge", "no call frame " + (i + 1));
    assert.deepEqual(plain({ ...f.m }), { t: "bridge", id: i + 1, iface, fn, args });
    assert.equal(w.done, false, "resolved before its result");
    r.send(resultFrame(i + 1, reply, iface, fn));
    await flush();
    assert.deepEqual(plain(w.value), reply, "reply " + (i + 1));
  }
  assert.equal(r.end.terminated, 0);
  assert.deepEqual(r.events, []);
});

test("X4b3.09 log lines are log frames in order before done, and job.log reaches the pool", async () => {
  const r = await running();
  const { rawLog } = callOf(r).o.forwarding;
  rawLog({ stream: "log", line: "a" });
  rawLog({ stream: "stderr", level: "warn", line: "b" });
  assert.throws(
    () => rawLog({ stream: "nope", line: "x" } as never),
    "a line that cannot be encoded must throw so the pool fails the call",
  );
  callOf(r).resolve(ok(enc("v")));
  await flush();
  const frames = r.frames();
  assert.deepEqual(
    frames.map((f) => (f.k === "message" ? f.m.t : f.k)),
    ["log", "log", "done"],
  );
  assert.deepEqual(
    frames.slice(0, 2).map((f) => plain(f.k === "message" && f.m.t === "log" ? f.m.e : f)),
    [
      { stream: "log", line: "a" },
      { stream: "stderr", level: "warn", line: "b" },
    ],
  );

  const quiet = await running(shared(), INVOKE, { log: false });
  assert.equal(callOf(quiet).o.forwarding.log, false);
});

test("X4b3.10 before the job, anything but a job is a breach that terminates", async () => {
  const job = jobFrame(INVOKE);
  const withId = job.slice();
  withId[5] = 1;
  const extra = cat(job, Uint8Array.of(0));
  extra.set(le32(extra.length - 4), 0);
  const cases: [string, Uint8Array, boolean, string][] = [
    ["text", enc("hi"), false, "text-message"],
    ["too large", new Uint8Array(MAX_MESSAGE_BYTES + 1), true, "message-too-large"],
    ...[0x82, 0x81, 0x03, 0x41, 0xa0, 0xa1, 0xa2, 0xa3, 0xff].map(
      (t): [string, Uint8Array, boolean, string] => [
        "tag " + t,
        header(t, 9),
        true,
        "bad-frame-type",
      ],
    ),
    ["job with an id", withId, true, "bad-frame"],
    ["job with bytes left over", extra, true, "bad-frame"],
  ];
  assert.equal(MAX_MESSAGE_BYTES + 1, 1_048_577);
  for (const [name, bytes, binary, why] of cases) {
    const r = open();
    r.c.message(bytes, binary);
    await flush();
    assert.deepEqual(r.events.map(eventOf), [breach(why)], name);
    assert.equal(r.end.terminated, 1, name + ": not terminated");
    assert.deepEqual(
      plain(cat(...r.end.sent)),
      plain(HELLO_BYTES),
      name + ": sent after the hello",
    );
    assert.equal(r.pool.calls.length, 0, name + ": the pool was called");
    assert.equal(r.clock.pending, 0, name + ": a timer is left");
    assert.equal(r.received.total, 0, name + ": bytes are still counted");
  }
});

test("X4b3.11 after the job, a second job or a result with no call outstanding is a breach at once", async () => {
  const cases: [string, Uint8Array][] = [
    ["second job", jobFrame(INVOKE)],
    ["result with no call", resultFrame(1, OK)],
    // Nine header bytes are enough: nothing of a 64 MiB body is waited for.
    ["result header", header(0x82, CAP.result)],
    ["job header", header(0xc1, CAP.job)],
  ];
  for (const [name, bytes] of cases) {
    const r = await running(shared(), INVOKE, { correlationId: "corr-2" });
    r.send(bytes);
    await flush();
    assert.deepEqual(r.events.map(eventOf), [breach("bad-frame-type", "corr-2")], name);
    assert.equal(r.end.terminated, 1, name);
    assert.equal(callOf(r).o.signal.aborted, true, name + ": the pool call was not aborted");
    assert.equal(r.received.total, 0, name + ": bytes are still counted");
  }
  const anonymous = await running();
  anonymous.send(resultFrame(1, OK));
  assert.deepEqual(anonymous.events.map(eventOf), [breach("bad-frame-type")]);
});

test("X4b3.12 a wrong, doubled or oversized result cannot answer a call", async () => {
  const wrongId = await running();
  const a = forward(wrongId);
  wrongId.send(resultFrame(2, OK));
  await flush();
  assert.deepEqual(wrongId.events.map(eventOf), [breach("bad-frame")]);
  assert.deepEqual(plain(a.w.value), { k: "host" });
  assert.equal(wrongId.end.terminated, 1);

  const doubled = await running();
  const b = forward(doubled);
  doubled.send(cat(resultFrame(1, OK), resultFrame(1, { k: "unsupported" })));
  await flush();
  assert.deepEqual(plain(b.w.value), OK, "the first result answers the call");
  assert.deepEqual(doubled.events.map(eventOf), [breach("bad-frame-type")]);
  assert.equal(doubled.end.terminated, 1);

  const big = await running();
  const c = forward(big);
  // identity.roles ok: tag 0, then 65,537 empty strings.
  const body = cat(Uint8Array.of(0), le32(65_537), new Uint8Array(65_537 * 4));
  big.send(cat(header(0x82, 9 + body.length), body).fill(1, 5, 6));
  await flush();
  assert.deepEqual(big.events.map(eventOf), [breach("over-cap")]);
  assert.deepEqual(plain(c.w.value), { k: "host" });
});

test("X4b3.13 a declared length reserves nothing", async () => {
  const r = open();
  r.send(cat(header(0xc1, CAP.job), new Uint8Array(10)));
  await flush();
  assert.ok(r.received.total > 0, "the received ledger was not told");
  assert.ok(r.received.total <= 8_192, "the declared length was reserved: " + r.received.total);
  assert.deepEqual(r.events, []);

  const over = open();
  over.send(le32(CAP.job + 1 - 4));
  await flush();
  assert.deepEqual(over.events.map(eventOf), [breach("over-cap")]);
});

test("X4b3.14 a job not whole 5 s after the hello ends the connection", async () => {
  const job = jobFrame(VALIDATE);
  const slow = open();
  for (let i = 0; i < 4; i++) {
    slow.send(job.subarray(i, i + 1));
    await slow.clock.advance(1_000);
  }
  await slow.clock.advance(999);
  assert.deepEqual(slow.events, []);
  assert.equal(slow.end.terminated, 0);
  await slow.clock.advance(1);
  assert.deepEqual(slow.events.map(eventOf), [jobWait]);
  assert.equal(slow.end.terminated, 1);
  slow.send(job.subarray(4));
  await flush();
  assert.equal(slow.pool.calls.length, 0);

  const late = open();
  late.send(job.subarray(0, job.length - 1));
  await late.clock.advance(4_999);
  late.send(job.subarray(job.length - 1));
  await flush();
  assert.equal(late.pool.calls.length, 1);
  assert.equal(late.clock.pending, 0, "the wait timer is still armed");
  await late.clock.advance(10_000);
  assert.deepEqual(late.events, []);
  assert.equal(late.end.terminated, 0);
});

// A validate job frame of exactly `size` bytes.
function jobOfSize(size: number): Uint8Array {
  const at = (n: number) => jobFrame({ k: "validate", source: "s".repeat(n) });
  const f = at(size - at(0).length);
  assert.equal(f.length, size);
  return f;
}

test("X4b3.15 bytes received are one budget across connections, and a job past it is refused", async () => {
  const s = shared({ received: 100_000 });
  const first = open(s);
  const second = open(s);
  const slow = jobOfSize(50_000);
  first.send(slow.subarray(0, 40_000));
  second.send(jobOfSize(70_000));
  await flush();
  assert.deepEqual(plain(second.frames()), [{ k: "refused", reason: "queue-full" }]);
  assert.deepEqual(second.end.closes, [1000]);
  assert.deepEqual(second.events, []);
  assert.equal(second.pool.calls.length, 0, "the refused job reached the pool");
  first.send(slow.subarray(40_000));
  await flush();
  assert.equal(first.pool.calls.length, 1);
  assert.deepEqual(first.events, []);
});

test("X4b3.16 a result past the budget ends only its own call, with 1013", async () => {
  const s = shared({ received: 100_000 });
  const a = await running(s);
  const b = await running(s);
  const fa = forward(a);
  const fb = forward(b);
  await flush();
  const bSent = bytesSent(b);
  const big = resultFrame(1, { k: "ok", v: ["x".repeat(109_982)] });
  assert.equal(big.length, 110_000);
  a.send(big);
  await flush();
  assert.equal(callOf(a).o.signal.aborted, true);
  assert.deepEqual(a.end.closes, [1013]);
  assert.deepEqual(a.events.map(eventOf), [lost()]);
  assert.deepEqual(plain(fa.w.value), { k: "host" });
  assert.equal(
    a.frames().some((f) => f.k === "refused"),
    false,
    "refused after the job had a child",
  );
  // The other connection keeps its call, its bytes and its outcome.
  assert.equal(bytesSent(b), bSent, "a frame of one connection went to another");
  assert.equal(callOf(b).o.signal.aborted, false);
  b.send(resultFrame(1, OK));
  await flush();
  assert.deepEqual(plain(fb.w.value), OK);
  callOf(b).resolve(ok(enc("done")));
  await flush();
  assert.deepEqual(plain(doneOf(b, 1)), { ok: true, value: enc("done") });
  assert.deepEqual(b.events, []);
});

test("X4b3.17 a connection that is over ignores everything", async () => {
  const over: [string, () => Promise<Rig>][] = [
    [
      "refused",
      async () => {
        const r = open();
        r.send(jobFrame({ ...INVOKE, ms: 0 } as JobOp));
        return r;
      },
    ],
    [
      "done",
      async () => {
        const r = await running();
        callOf(r).resolve(ok(enc("v")));
        return r;
      },
    ],
    [
      "breach",
      async () => {
        const r = open();
        r.c.message(enc("x"), false);
        return r;
      },
    ],
    [
      "closed",
      async () => {
        const r = open();
        r.c.closed();
        return r;
      },
    ],
  ];
  for (const [name, make] of over) {
    const r = await make();
    await flush();
    const before = {
      events: r.events.length,
      sent: r.end.sent.length,
      closes: r.end.closes.length,
      terminated: r.end.terminated,
      calls: r.pool.calls.length,
    };
    r.send(jobFrame(INVOKE));
    r.send(header(0xc1, CAP.job));
    r.send(cat(header(0x82, CAP.result), new Uint8Array(50_000)));
    r.c.message(enc("text"), false);
    r.c.message(new Uint8Array(MAX_MESSAGE_BYTES + 1), true);
    r.c.failed("WS_ERR_INVALID_UTF8");
    await flush();
    assert.deepEqual(
      {
        events: r.events.length,
        sent: r.end.sent.length,
        closes: r.end.closes.length,
        terminated: r.end.terminated,
        calls: r.pool.calls.length,
      },
      before,
      name,
    );
    assert.equal(r.received.total, 0, name + ": it allocated");
  }
});

test("X4b3.18 a whole job in the same turn as the hello is served once, whatever the message size", async () => {
  const job = jobFrame(INVOKE);
  for (const step of [1, 3]) {
    const r = open();
    for (let at = 0; at < job.length; at += step) r.send(job.slice(at, at + step));
    await flush();
    assert.equal(r.pool.calls.length, 1, step + "-byte messages");
    assert.deepEqual(plain(callOf(r).input), enc("in"), step + "-byte messages");
    assert.deepEqual(r.events, []);
  }
});

// The points at which a connection can lose its socket.
async function phases(): Promise<[string, () => Promise<{ r: Rig; pending?: Promise<Reply> }>][]> {
  const held = () => {
    const end = new FakeEnd();
    end.hold = true;
    return { end };
  };
  return [
    ["before the job", async () => ({ r: open(shared(), held()) })],
    [
      "half a job",
      async () => {
        const r = open(shared(), held());
        r.send(jobFrame(INVOKE).subarray(0, 20));
        return { r };
      },
    ],
    ["the pool's call pending", async () => ({ r: await running(shared(), INVOKE, {}, held()) })],
    [
      "a call unanswered",
      async () => {
        const r = await running(shared(), INVOKE, {}, held());
        return { r, pending: forward(r).p };
      },
    ],
    [
      "after done",
      async () => {
        const r = await running(shared(), INVOKE, {}, held());
        callOf(r).resolve(ok(enc("v")));
        await flush();
        return { r };
      },
    ],
  ];
}

test("X4b3.19 a socket error from ws is a breach only for WS_ERR codes", async () => {
  for (const [code, why] of [
    ["WS_ERR_UNSUPPORTED_MESSAGE_LENGTH", "message-too-large"],
    ["WS_ERR_INVALID_UTF8", "bad-message"],
  ] as const) {
    const r = await running(shared(), INVOKE, { correlationId: "corr-3" });
    r.c.failed(code);
    await flush();
    assert.deepEqual(r.events.map(eventOf), [breach(why, "corr-3")], code);
    assert.equal(r.end.terminated, 1, code);
    assert.equal(callOf(r).o.signal.aborted, true, code);
  }
  for (const code of ["ECONNRESET", undefined]) {
    for (const [name, make] of await phases()) {
      const { r } = await make();
      r.c.failed(code);
      r.c.closed();
      await flush();
      assert.deepEqual(r.events, [], name + " " + code);
      assert.equal(r.clock.pending, 0, name + " " + code);
      assert.equal(r.received.total, 0, name + " " + code);
      assert.equal(r.unsent.total, 0, name + " " + code);
    }
  }
});

test("X4b3.20 a large outcome is cut to messages of at most 1 MiB that join to one frame", async () => {
  const r = await running();
  const value = new Uint8Array(3_145_729);
  for (let i = 0; i < value.length; i += 997) value[i] = i & 255;
  callOf(r).resolve(ok(value));
  await flush();
  const parts = r.end.sent.slice(1);
  assert.ok(parts.length >= 4, "not cut: " + parts.length);
  assert.ok(
    parts.every((p) => p.length <= MAX_MESSAGE_BYTES),
    "a message over 1 MiB was sent",
  );
  const frames = r.frames();
  assert.equal(frames.length, 1);
  assert.equal(Buffer.compare(doneOf(r).value as Uint8Array, value), 0);
});

test("X4b3.21 a client that answers without reading cannot pile up call frames", async () => {
  assert.equal(UNSENT_PER_CONNECTION, 67_372_288);
  assert.equal(UNSENT_PER_CONNECTION, CAP.done + 64 * CAP.log);
  const r = await running(shared({ perConnection: 1_000, total: 10_000 }));
  await flush();
  r.end.hold = true;
  const name = callName(600);
  const one = forward(r, "object", "get", [name]);
  await flush();
  const after = bytesSent(r);
  assert.equal(r.unsent.total, 600, "the held call frame is not counted");
  r.send(resultFrame(1, { k: "unsupported" }, "object", "get"));
  await flush();
  assert.equal(one.w.done, true);
  const two = forward(r, "object", "get", [name]);
  await flush();
  assert.equal(bytesSent(r), after, "the second call frame was sent");
  assert.equal(r.end.terminated, 1);
  assert.deepEqual(r.events.map(eventOf), [lost()]);
  assert.equal(callOf(r).o.signal.aborted, true);
  assert.deepEqual(plain(two.w.value), { k: "host" });
});

test("X4b3.22 a full total ends the oldest finished connection first, then the one asking", async () => {
  // A done frame of exactly `size` bytes.
  const value = (size: number) => new Uint8Array(size - 14);
  const four = async (s: Shared, what: "done" | "call") => {
    const rigs: Rig[] = [];
    for (let i = 0; i < 4; i++) rigs.push(await running(s));
    await flush(); // every hello is read before any client stops reading
    assert.equal(s.unsent.total, 0);
    for (const r of rigs) r.end.hold = true;
    // Finished in this order, which is not the order they were opened in.
    for (const i of [1, 0, 2]) {
      const r = rigs[i] as Rig;
      if (what === "done") callOf(r).resolve(ok(value(600)));
      else forward(r, "object", "get", [callName(600)]);
      await flush();
    }
    assert.equal(s.unsent.total, 1_800);
    callOf(rigs[3] as Rig).resolve(ok(value(800)));
    await flush();
    return rigs as [Rig, Rig, Rig, Rig];
  };
  const finished = await four(shared({ perConnection: 1_000, total: 2_000 }), "done");
  const [a, b, c, d] = finished;
  assert.equal(b.end.terminated, 1, "the oldest finished connection was not ended");
  assert.deepEqual(b.events.map(eventOf), [lost()]);
  for (const [name, r] of [
    ["first", a],
    ["third", c],
    ["fourth", d],
  ] as const) {
    assert.equal(r.end.terminated, 0, name);
    assert.deepEqual(r.events, [], name);
  }
  assert.equal(doneOf(d).ok, true, "the fourth's done was not sent");
  assert.equal(finished[0].unsent.total, 2_000);

  const s = shared({ perConnection: 1_000, total: 2_000 });
  const busy = await four(s, "call");
  assert.equal(busy[3].end.terminated, 1, "the fourth was not ended");
  assert.deepEqual(busy[3].events.map(eventOf), [lost()]);
  assert.equal(busy[3].end.sent.length, 1, "the refused done was sent");
  for (const r of busy.slice(0, 3)) {
    assert.equal(r.end.terminated, 0, "an unfinished connection was ended");
    assert.deepEqual(r.events, []);
  }
});

test("X4b3.23 bytes the client has read hold nothing", async () => {
  const r = await running(shared({ perConnection: 1_000, total: 10_000 }));
  await flush();
  r.end.hold = true;
  const name = callName(600);
  for (let id = 1; id <= 100; id++) {
    const f = forward(r, "object", "get", [name]);
    await flush();
    r.end.release();
    assert.equal(r.unsent.total, 0, "call " + id);
    r.send(resultFrame(id, { k: "unsupported" }, "object", "get"));
    await flush();
    assert.deepEqual(plain(f.w.value), { k: "unsupported" }, "call " + id);
  }
  assert.equal(r.end.terminated, 0);
  assert.deepEqual(r.events, []);

  const u = createUnsent({ perConnection: 10, total: 100 });
  const e = u.entry();
  assert.equal(e.add(6, 1), true);
  assert.equal(e.add(5, 1), false, "the entry's own limit");
  assert.equal(u.total, 6, "a refused add was recorded");
});

test("X4b3.24 a closed socket at any point frees everything and emits nothing", async () => {
  for (const [name, make] of await phases()) {
    const { r, pending } = await make();
    await flush();
    const w = pending && watch(pending);
    if (name === "a call unanswered" || name === "after done")
      assert.ok(r.unsent.total > 0, name + ": no bytes were held");
    r.c.closed();
    await flush();
    assert.deepEqual(r.events, [], name);
    assert.equal(r.clock.pending, 0, name + ": a timer is left");
    if (r.pool.calls.length > 0) assert.equal(callOf(r).o.signal.aborted, true, name);
    if (w) assert.deepEqual(plain(w.value), { k: "host" }, name + ": the promise is left open");
    assert.equal(r.received.total, 0, name);
    assert.equal(r.unsent.total, 0, name);
    r.end.release(); // a callback that runs late takes nothing from the total
    assert.equal(r.unsent.total, 0, name + ": late callbacks");
    const counts = [r.end.closes.length, r.end.terminated];
    r.c.closed();
    assert.deepEqual([r.end.closes.length, r.end.terminated], counts, name + ": second closed()");
    assert.deepEqual(r.events, [], name + ": second closed()");
  }
  // After drop(), a late sent() cannot take the total below what others hold.
  const u = createUnsent({ perConnection: 10, total: 100 });
  const gone = u.entry();
  const kept = u.entry();
  gone.add(5, 1);
  kept.add(7, 1);
  gone.drop();
  gone.sent(5);
  assert.equal(u.total, 7);
});

test("X4b3.25 a pool that settles while a call is unanswered sends nothing", async () => {
  const r = await running();
  const f = forward(r);
  await flush();
  const sent = r.end.sent.length;
  callOf(r).resolve(fail("timeout"));
  await flush();
  assert.equal(r.end.sent.length, sent, "a done frame went out with a call outstanding");
  assert.deepEqual(r.end.closes, []);
  assert.equal(r.end.terminated, 1);
  assert.deepEqual(r.events, []);
  assert.deepEqual(plain(f.w.value), { k: "host" });
});

test("X4b3.26 a connection ends 5 s after its job's limit when the pool never settles", async () => {
  const r = await running();
  const f = forward(r);
  await r.clock.advance(6_249);
  assert.equal(r.end.terminated, 0, "ended before 6,250 ms");
  await r.clock.advance(1);
  assert.equal(r.end.terminated, 1, "not ended at 6,250 ms");
  assert.deepEqual(plain(f.w.value), { k: "host" });
  assert.equal(callOf(r).o.signal.aborted, true);
  assert.equal(r.clock.pending, 0);
});

test("X4b3.27 a settlement after the end is ignored, and a failing pool is host-error", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    for (const settle of ["resolve", "reject"] as const) {
      const r = await running();
      r.c.closed();
      const sent = r.end.sent.length;
      if (settle === "resolve") callOf(r).resolve(ok(enc("v")));
      else callOf(r).reject(new Error("pool failed"));
      await flush();
      assert.equal(r.end.sent.length, sent, settle + " after closed() sent a frame");
      assert.deepEqual(r.end.closes, [], settle);
    }
    const rejected = await running();
    callOf(rejected).reject(new Error("pool failed"));
    await flush();
    assert.equal(doneOf(rejected).error?.code, "host-error");
    assert.deepEqual(rejected.end.closes, [1000]);

    const pool = fakePool({
      invoke: () => {
        throw new Error("sync");
      },
    });
    const threw = open(shared(), { pool });
    threw.send(jobFrame(INVOKE));
    await flush();
    assert.equal(doneOf(threw).error?.code, "host-error");
    assert.deepEqual(threw.end.closes, [1000]);
    await flush();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});

test("X4b3.28 forward sends nothing while a call is out, after the end, or for an unknown interface", async () => {
  const r = await running();
  const first = forward(r);
  await flush();
  const sent = r.end.sent.length;
  const second = forward(r);
  await flush();
  assert.deepEqual(plain(second.w.value), { k: "host" });
  assert.equal(r.end.sent.length, sent, "a second call frame was sent");
  assert.equal(first.w.done, false, "the outstanding call was disturbed");

  const unknown = await running();
  const u = forward(unknown, "process", "exit", []);
  await flush();
  assert.deepEqual(plain(u.w.value), { k: "host" });
  assert.equal(unknown.end.sent.length, 1, "a frame was sent for an unknown interface");

  const gone = await running();
  gone.c.closed();
  const g = forward(gone);
  await flush();
  assert.deepEqual(plain(g.w.value), { k: "host" });
  assert.equal(gone.end.sent.length, 1, "a frame was sent after the end");
});

test("X4b3.29 a handler that throws ends only its connection", async () => {
  const boom = () => {
    throw new Error("emit failed");
  };
  // emit throws, on a breach and on the wait timer.
  const breached = open(shared(), { emit: boom });
  assert.doesNotThrow(() => breached.c.message(enc("x"), false));
  assert.equal(breached.end.terminated, 1, "a throwing emit left the socket open");
  breached.send(jobFrame(INVOKE));
  await flush();
  assert.equal(breached.pool.calls.length, 0);

  const waited = open(shared(), { emit: boom });
  await waited.clock.advance(JOB_WAIT_MS);
  assert.equal(waited.end.terminated, 1);

  // send throws, from the hello on and in the middle of a call.
  const mute = new FakeEnd();
  mute.sendThrows = true;
  let r: Rig | undefined;
  assert.doesNotThrow(() => {
    r = open(shared(), { end: mute });
  });
  assert.ok(r);
  assert.doesNotThrow(() => r?.send(jobFrame(INVOKE)));
  await flush();
  assert.equal(r.pool.calls.length, 0, "the connection was not over");
  assert.deepEqual(r.events, []);
  assert.equal(r.clock.pending, 0);

  const calling = await running();
  calling.end.sendThrows = true;
  const f = forward(calling);
  await flush();
  assert.deepEqual(plain(f.w.value), { k: "host" });
  assert.equal(callOf(calling).o.signal.aborted, true);
  assert.deepEqual(calling.events, []);
  calling.end.sendThrows = false;
  callOf(calling).resolve(ok(enc("v")));
  await flush();
  assert.equal(calling.end.sent.length, 1, "a frame went out after a failed send");

  // terminate and close throw.
  const stuck = await running();
  stuck.end.terminateThrows = true;
  assert.doesNotThrow(() => stuck.c.message(enc("x"), false));
  assert.equal(callOf(stuck).o.signal.aborted, true);
  const closing = await running();
  closing.end.closeThrows = true;
  callOf(closing).resolve(ok(enc("v")));
  await flush();
  assert.doesNotThrow(() => closing.send(jobFrame(INVOKE)));
  assert.equal(closing.pool.calls.length, 1);
});

// Random byte changes, cuts, repeats and joins of valid jobs and results.
function mangle(r: Rng, parts: Uint8Array[]): Uint8Array {
  let b = cat(...parts);
  for (let i = r.int(4); i > 0; i--) {
    const at = r.int(b.length + 1);
    switch (r.int(4)) {
      case 0:
        if (b.length > 0) b[r.int(b.length)] = r.int(256);
        break;
      case 1:
        b = b.slice(0, at);
        break;
      case 2:
        b = cat(b, b.slice(at, at + r.int(64)));
        break;
      default:
        b = cat(b.slice(0, at), ...[r.pick(parts)], b.slice(at));
    }
  }
  return b.slice(0, 65_536);
}

test("X4b3.30 fuzzed input never throws, ends a connection once and leaves nothing behind", async () => {
  const seen = { calls: 0, breaches: 0, done: 0, answered: 0 };
  for (let seed = 1; seed <= 8; seed++) {
    const r = prng(seed);
    const s = shared();
    for (let n = 0; n < 500; n++) {
      const at = "seed " + seed + " case " + n;
      const end = new FakeEnd();
      let afterEnd = 0;
      const act = async (call: { forwarding: { forward(...a: unknown[]): Promise<Reply> } }) => {
        seen.calls++;
        if (end.closes.length + end.terminated > 0) afterEnd++;
        for (let i = 0; i < 2; i++) {
          const reply = await call.forwarding.forward("identity", "roles", []);
          if (reply.k !== "host") seen.answered++;
        }
        return ok(enc("v")) as never;
      };
      const pool = fakePool({
        invoke: (_s, _i, o) => act(o as never),
        validate: (_s, o) => act(o as never),
        wasmVerbs: {
          maxComponentBytes: 2_097_152,
          maxMemoryBytes: 536_870_912,
          compile: (_c, o) => act(o as never),
          invoke: (_a, _i, o) => act(o as never),
        },
      });
      const rig = open(s, { end, pool });
      const op = r.pick([INVOKE, VALIDATE, COMPILE, WASM_INVOKE]);
      const extra: Partial<ExternalJob> = r.bool() ? { correlationId: "c" + n } : {};
      const job = jobFrame(op, extra);
      const results = [resultFrame(1, OK), resultFrame(2, { k: "unsupported" })];
      const stream = r.int(5) === 0 ? cat(job, ...results) : mangle(r, [job, ...results]);
      for (const m of splitRandom(stream, r, r.pick([1, 16, 256, 65_536]))) {
        const binary = r.int(200) !== 0;
        assert.doesNotThrow(() => rig.c.message(m, binary), at);
        if (r.bool()) await flush();
      }
      await flush();
      seen.done += end.closes.length;
      seen.breaches += rig.events.filter((e) => e.kind === "protocol-breach").length;
      assert.ok(end.closes.length + end.terminated <= 1, at + ": two closing actions");
      assert.ok(
        rig.events.filter((e) => e.kind === "protocol-breach").length <= 1,
        at + ": two breach events",
      );
      assert.doesNotThrow(() => rig.c.closed(), at);
      await flush();
      assert.equal(afterEnd, 0, at + ": the pool was called after the end");
      assert.equal(s.received.total, 0, at);
      assert.equal(s.unsent.total, 0, at);
      assert.equal(s.clock.pending, 0, at);
    }
  }
  // The generator reaches the paths the checks above are about.
  for (const [k, v] of Object.entries(seen)) assert.ok(v > 100, k + " reached only " + v);
});

// The ledger's add takes the frame's message count. Cast, since the signature gains it with the message limit.
type Add = (bytes: number, messages: number) => boolean;
const addOf = (e: { add: unknown }) => e.add as Add;
const heldEnd = (): FakeEnd => {
  const end = new FakeEnd();
  end.hold = true;
  return end;
};

test("X4b3.31 unread messages are bounded by number, far below the byte limit", async () => {
  const r = await running(shared(), INVOKE, {}, { end: heldEnd() });
  const call = async (id: number) => {
    const f = forward(r, "object", "path", []);
    await flush();
    r.send(resultFrame(id, { k: "unsupported" }, "object", "path"));
    await flush();
    return f;
  };
  // The hello and 255 call frames are the 256 messages one connection may leave unread.
  for (let id = 1; id <= 255; id++) await call(id);
  assert.equal(r.end.terminated, 0, "ended within the limit");
  assert.equal(r.end.sent.length, 256);
  assert.ok(r.unsent.total < 20_000, "not small frames: " + r.unsent.total);
  const over = await call(256);
  assert.equal(r.end.terminated, 1, "the 257th unread message was queued");
  assert.equal(r.end.sent.length, 256, "the 257th message was sent");
  assert.deepEqual(r.events.map(eventOf), [lost()]);
  assert.equal(callOf(r).o.signal.aborted, true);
  assert.deepEqual(plain(over.w.value), { k: "host" });
});

test("X4b3.32 an entry holds at most 256 messages, and sent() takes one off", async () => {
  const budget: Record<string, unknown> = await import("../src/node/external/budget.ts");
  const u = createUnsent({ perConnection: 1_000_000, total: 10_000_000 });
  const e = u.entry();
  assert.equal(addOf(e)(255, 255), true);
  assert.equal(addOf(e)(2, 2), false, "257 messages were accepted");
  assert.equal(u.total, 255, "a refused add was recorded");
  assert.equal(addOf(e)(1, 1), true, "the 256th message was refused");
  assert.equal(addOf(e)(1, 1), false);
  e.sent(1);
  assert.equal(addOf(e)(1, 1), true, "sent() took no message off");
  assert.equal(addOf(e)(1, 1), false, "sent() took more than one message off");
  assert.equal(budget.UNSENT_MESSAGES, 256);
});

test("X4b3.33 the most an honest exchange leaves unread is accepted", async () => {
  const r = await running(shared(), INVOKE, {}, { end: heldEnd() });
  const { rawLog } = callOf(r).o.forwarding;
  for (let i = 0; i < 64; i++) rawLog({ stream: "log", line: "x".repeat(100) });
  callOf(r).resolve(ok(new Uint8Array(CAP.done - 14)));
  await flush();
  assert.equal(r.end.sent.length, 129, "the hello, 64 log lines and 64 parts");
  assert.deepEqual(r.end.closes, [1000]);
  assert.equal(r.end.terminated, 0);
  assert.deepEqual(r.events, []);
});

test("X4b3.33 messages the client has read do not count against the limit", async () => {
  const r = await running(shared(), INVOKE, {}, { end: heldEnd() });
  for (let id = 1; id <= 300; id++) {
    const f = forward(r, "object", "path", []);
    await flush();
    r.end.release();
    r.send(resultFrame(id, { k: "unsupported" }, "object", "path"));
    await flush();
    assert.deepEqual(plain(f.w.value), { k: "unsupported" }, "call " + id);
  }
  assert.equal(r.end.terminated, 0);
  assert.deepEqual(r.events, []);
});

test("X4b3.34 add looks again after it evicts, whatever the eviction did", () => {
  // end() is another connection's terminate and event, which may come back into the ledger.
  const cases: [string, { perConnection: number; total: number }, "drop" | "own" | "other"][] = [
    ["the asking entry was dropped", { perConnection: 10, total: 10 }, "drop"],
    ["the asking entry filled", { perConnection: 10, total: 100 }, "own"],
    ["the total filled", { perConnection: 10, total: 10 }, "other"],
  ];
  for (const [name, limits, what] of cases) {
    const u = createUnsent(limits);
    const done = u.entry();
    const asking = u.entry();
    const other = u.entry();
    // Room for "own": a third entry holds the total high enough that the add must evict.
    if (what === "own") for (let i = 0; i < 9; i++) addOf(u.entry())(10, 1);
    assert.equal(addOf(done)(10, 1), true, name);
    done.finished(() => {
      if (what === "drop") asking.drop();
      else addOf(what === "own" ? asking : other)(5, 1);
    });
    assert.equal(addOf(asking)(8, 1), false, name);
    asking.drop();
    other.drop();
    assert.equal(u.total, what === "own" ? 90 : 0, name + ": bytes are held by no one");
  }
});

test("X4b3.34 a connection closed by an eviction's event is sent nothing and holds nothing", async () => {
  const s = shared({ perConnection: 1_000, total: 2_000 });
  let asking: Rig | undefined;
  const first = await running(s, INVOKE, {}, { end: heldEnd(), emit: () => asking?.c.closed() });
  const second = await running(s, INVOKE, {}, { end: heldEnd() });
  const third = await running(s, INVOKE, {}, { end: heldEnd() });
  asking = await running(s);
  await flush();
  // The hellos were held; release them so the figures are the frames below.
  for (const r of [first, second, third]) r.end.release();
  for (const r of [first, second]) callOf(r).resolve(ok(new Uint8Array(586)));
  forward(third, "object", "get", [callName(600)]);
  await flush();
  assert.equal(s.unsent.total, 1_800);
  callOf(asking).resolve(ok(new Uint8Array(786)));
  await flush();
  assert.equal(first.end.terminated, 1, "nothing was evicted: the case was not reached");
  assert.equal(asking.end.sent.length, 1, "a frame went to the closed socket");
  assert.equal(s.unsent.total, 1_200, "bytes are held for a closed connection");
});

test("X4b3.35 an error code that is not a string is a lost socket", async () => {
  const r = await running();
  assert.doesNotThrow(() => r.c.failed(20 as unknown as string));
  assert.equal(r.end.terminated, 1);
  assert.deepEqual(r.events, []);
  assert.equal(callOf(r).o.signal.aborted, true);
});

test("X4b3.36 a log frame is bounded by the wire's cap", async () => {
  const empty = encodeLog({ stream: "log", line: "" });
  assert.ok(empty.ok);
  const room = CAP.log - empty.bytes.length;
  const r = await running();
  const { rawLog } = callOf(r).o.forwarding;
  rawLog({ stream: "log", line: "x".repeat(room) });
  assert.equal(r.end.sent.length, 2);
  assert.equal(r.end.sent[1]?.length, CAP.log);
  // The sink throws, so the pool fails the call; nothing over the cap goes out.
  assert.throws(() => rawLog({ stream: "log", line: "x".repeat(room + 1) }));
  assert.equal(r.end.sent.length, 2, "a frame over the cap was sent");
});

test("X4b3.37 the bytes of a job are given back once the pool has it", async () => {
  const r = open();
  r.send(jobOfSize(50_000));
  await flush();
  callOf(r);
  assert.ok(r.received.total <= 9, "held while the job runs: " + r.received.total);
});

test("X4b3.38 a lost or unusable socket is terminated, and a throw stays inside", async () => {
  for (const code of ["ECONNRESET", undefined]) {
    const r = await running();
    r.c.failed(code);
    assert.equal(r.end.terminated, 1, "left open after " + code);
  }
  const calling = await running();
  calling.end.sendThrows = true;
  forward(calling);
  await flush();
  assert.equal(calling.end.terminated, 1, "left open after a failed send");

  const s = shared();
  const broken: Received = {
    total: 0,
    set: () => {
      throw new Error("ledger failed");
    },
    drop: () => {},
  };
  const r = open({ ...s, received: broken });
  assert.doesNotThrow(() => r.send(jobFrame(INVOKE)));
  assert.equal(r.end.terminated, 1);
  assert.equal(r.clock.pending, 0);
});

test("X4b3.38 the job's limit ends the connection with no event", async () => {
  const r = await running();
  await r.clock.advance(6_250);
  assert.equal(r.end.terminated, 1);
  assert.deepEqual(r.events, []);
});

test("X4b3.39 eviction takes only what frees room, and an entry may hold exactly its limit", () => {
  const u = createUnsent({ perConnection: 10, total: 10 });
  const read = u.entry();
  const unread = u.entry();
  let evictedRead = 0;
  let evictedUnread = 0;
  addOf(read)(5, 1);
  read.finished(() => evictedRead++);
  read.sent(5);
  addOf(unread)(6, 1);
  unread.finished(() => evictedUnread++);
  assert.equal(addOf(u.entry())(10, 1), true, "the exact maximum was refused");
  assert.equal(evictedUnread, 1);
  assert.equal(evictedRead, 0, "an entry that held nothing was ended");
});

test("X4b3.49 a frame of several parts counts as that many messages", async () => {
  const r = await running(shared(), INVOKE, {}, { end: heldEnd() });
  const call = async (id: number, fn = "path", args: unknown[] = []) => {
    const f = forward(r, "object", fn, args);
    await flush();
    r.send(resultFrame(id, { k: "unsupported" }, "object", fn));
    await flush();
    return f;
  };
  await call(1, "get", [callName(3_500_000)]);
  assert.equal(r.end.sent.length, 5, "the hello and a call frame of 4 parts");
  // 251 small frames make 256 unread messages.
  for (let id = 2; id <= 252; id++) await call(id);
  assert.equal(r.end.terminated, 0, "ended within the limit");
  assert.equal(r.end.sent.length, 256);
  await call(253);
  assert.equal(r.end.terminated, 1, "the 257th unread message was queued");
  assert.equal(r.end.sent.length, 256, "the 257th message was sent");
  assert.deepEqual(r.events.map(eventOf), [lost()]);
});

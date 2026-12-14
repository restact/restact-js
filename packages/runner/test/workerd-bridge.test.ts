// CONTRACT, the per-frame FrameBridge of the workerd front (ADR 0026 sections 2, 5 and 12; W5 decisions sections 2, 4, 5).
// Module: packages/runner/src/workerd/bridge.ts. The assumed shape is in workerd-bridge-helpers.ts. Every value crosses
// structuredClone, as an RPC does. The executor's messages and its RunResult are hostile input.
// biome-ignore-all lint/suspicious/noExplicitAny: hostile and malformed inputs are the point of these tests
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { aborted } from "../src/call.ts";
import { WORKER_FAILED } from "../src/dispatch.ts";
import { escapeAndCut } from "../src/stubs.ts";
import { decodeEnvelope } from "../src/wasmFrame.ts";
import { ELAPSED_MS, LIMIT_MS, SERVE_CASES } from "./bridge-serve-cases.ts";
import { bridgeMsg, makeRig } from "./dispatch-helpers.ts";
import {
  assertBreach,
  errResult,
  FakeRpcTarget,
  flush,
  held,
  isSettled,
  LIMIT,
  mk,
  okBytes,
} from "./workerd-bridge-helpers.ts";

// A pending import that is never answered must fail its own test, not hang the file.
const test = (name: string, fn: () => Promise<void>) => nodeTest(name, { timeout: 5000 }, fn);

// Runs a side effect, then yields the value: an import that counts its calls.
const after = <T>(effect: () => unknown, value: T): T => {
  effect();
  return value;
};

const hostFailed = {
  ok: false,
  error: { code: "host-error", message: WORKER_FAILED, minted: true },
};
const line = (stream: unknown = "log", level: unknown = "info", text: unknown = "hello") => ({
  stream,
  level,
  line: text,
});

// 1. The shared serving table, on the bridge and on the scheduler.
for (const c of SERVE_CASES) {
  test(`bridge serves: ${c.name}`, async () => {
    const { imports, calls } = c.make();
    const r = await mk({ imports });
    r.clock.t = ELAPSED_MS;
    const reply = await r.rpc.call(c.iface, c.fn, c.args);
    assert.deepEqual(reply, c.reply);
    if (c.saw) assert.deepEqual(calls, c.saw);
    assert.deepEqual(r.events, [], "a served request raised an event");
  });
  test(`scheduler serves, the same row: ${c.name}`, async () => {
    // Guards the table: it must describe what scheduler.ts does today, or the bridge is tested against fiction.
    const r = await makeRig();
    const { imports, calls } = c.make();
    const { exec } = await r.call({ imports, deadlineMs: LIMIT_MS });
    await r.clock.advance(ELAPSED_MS);
    exec.post(bridgeMsg(1, c.iface, c.fn, c.args));
    await flush();
    assert.equal(exec.replies.length, 1, "the scheduler did not answer the request");
    assert.deepEqual(exec.replies[0], { id: 1, r: c.reply });
    if (c.saw) assert.deepEqual(calls, c.saw);
    exec.done();
    await r.finish();
  });
}

test("bridge: a returned view is copied before it crosses, not handed as a window on a bigger buffer", async () => {
  const backing = new Uint8Array([9, 1, 2, 3, 9]);
  const { b } = await mk({
    imports: { object: { getBytes: () => new Uint8Array(backing.buffer, 1, 3) } },
  });
  const reply: any = await b.target.call("object", "getBytes", []);
  assert.equal(reply.k, "ok");
  assert.equal(reply.v.buffer.byteLength, 3);
  assert.notEqual(reply.v.buffer, backing.buffer);
});

test("bridge: a function that is only on the imports' prototype is unsupported, never called", async () => {
  // scheduler.ts follows the prototype and serves a class instance; the front's own-property rule refuses it.
  let called = 0;
  const proto = {
    get() {
      called++;
      return { tag: "text", val: "v" };
    },
  };
  const { rpc } = await mk({ imports: { object: Object.create(proto) } });
  assert.deepEqual(await rpc.call("object", "get", ["k"]), { k: "unsupported" });
  assert.equal(called, 0);
});

test("bridge: the child supplies the call's name and arguments only, never the message type or id", async () => {
  const { b, events } = await mk({
    imports: { object: { get: () => ({ tag: "text", val: "v" }) } },
  });
  // Extra arguments an RPC peer might add: the bridge builds {t:"bridge", id} itself.
  const r1: any = await (b.target.call as any)("object", "get", ["k"], { t: "done", id: 99 }, 7);
  assert.equal(r1.k, "ok");
  const r2: any = await (b.target.call as any)("object", "get", ["k"], { id: 1 });
  assert.equal(r2.k, "ok", "the second call's id came from the child");
  assert.deepEqual(events, []);
});

// 2. Compose and the deadline.
test("bridge: compose's remainingMs follows the fake clock at each call", async () => {
  const seen: unknown[] = [];
  const { rpc, clock } = await mk({
    imports: {
      compose: { invoke: (...a: unknown[]) => after(() => seen.push(a.at(-1)), new Uint8Array(0)) },
    },
  });
  clock.t = 100;
  await rpc.call("compose", "invoke", ["a", new Uint8Array(0)]);
  clock.t = 25_000;
  await rpc.call("compose", "invoke", ["b", new Uint8Array(0)]);
  assert.deepEqual(seen, [{ remainingMs: LIMIT - 100 }, { remainingMs: LIMIT - 25_000 }]);
});

test("bridge: compose with no time left settles timeout, answers host and never reaches the import", async () => {
  let called = 0;
  const { rpc, b, clock, settles, events } = await mk({
    imports: { compose: { invoke: () => after(() => called++, new Uint8Array(0)) } },
  });
  clock.t = LIMIT;
  assert.deepEqual(await rpc.call("compose", "invoke", ["a", new Uint8Array(0)]), { k: "host" });
  assert.equal(called, 0);
  assert.deepEqual(await b.outcome, aborted());
  assert.equal(settles(), 1);
  assert.deepEqual(events, [], "a timeout is not a breach");
});

test("bridge: an import is not reached past the deadline", async () => {
  let called = 0;
  const { rpc, clock } = await mk({
    imports: { object: { get: () => after(() => called++, { tag: "text", val: "v" }) } },
  });
  clock.t = LIMIT + 5;
  assert.deepEqual(await rpc.call("object", "get", ["k"]), { k: "host" });
  assert.equal(called, 0);
});

// 3. Hostile requests are breaches.
test("bridge: a second call while one is pending is a breach, and the pending one is answered host at once", async () => {
  const h = held();
  const { rpc, b, events, settles } = await mk({ imports: h.imports });
  const first = rpc.call("object", "get", ["k"]);
  await flush();
  assert.equal(h.calls.length, 1, "the first import was not started: the test proved nothing");
  assert.deepEqual(await rpc.call("object", "get", ["k2"]), { k: "host" });
  // The pending import's resolver is answered now so the child unwinds; the gate is still closed.
  assert.deepEqual(await first, { k: "host" });
  assert.deepEqual(await b.outcome, hostFailed);
  assertBreach(events, "message-while-outstanding");
  assert.equal(settles(), 1);
  h.release();
  await flush();
  assert.equal(h.calls.length, 1, "the second import ran");
});

for (const [iface, fn, args] of [
  ["nope", "x", []],
  ["object", "nope", []],
  ["object", "constructor", []],
  ["object", "__proto__", []],
  ["constructor", "get", ["k"]],
  ["object", "hasOwnProperty", ["k"]],
  ["object", "get", []],
  ["object", "get", [5]],
  ["object", "get", ["a", "b"]],
  ["object", "setBytes", ["k", "not bytes"]],
  ["compose", "invoke", ["child", new Uint8Array(0), { remainingMs: 1e9 }]],
  [5, "get", ["k"]],
  ["object", "get", "k"],
] as const) {
  test(`bridge: call(${JSON.stringify(iface)}, ${JSON.stringify(fn)}, ${JSON.stringify(args)}) is a breach and reaches no import`, async () => {
    let called = 0;
    const trap = () => after(() => called++, { tag: "text", val: "v" });
    const { rpc, b, events } = await mk({
      imports: { object: { get: trap, setBytes: trap }, compose: { invoke: trap } },
    });
    assert.deepEqual(await rpc.call(iface, fn, args), { k: "host" });
    assert.equal(called, 0, "an import ran for a request outside the WIT table");
    assert.deepEqual(await b.outcome, hostFailed);
    assertBreach(events, "malformed");
  });
}

test("bridge: nothing is dispatched after settle, and traffic after settle is not a breach", async () => {
  let called = 0;
  const { rpc, b, events, settles } = await mk({
    imports: { object: { get: () => after(() => called++, { tag: "text", val: "v" }) } },
  });
  b.expire();
  assert.deepEqual(await b.outcome, aborted());
  assert.deepEqual(await rpc.call("object", "get", ["k"]), { k: "host" });
  assert.deepEqual(
    await rpc.call("nope", "x", 5),
    { k: "host" },
    "a stray call after settle was judged",
  );
  assert.deepEqual(await rpc.poll(1), { stop: true });
  await rpc.log(line());
  assert.equal(called, 0);
  assert.deepEqual(events, []);
  assert.equal(settles(), 1);
});

test("bridge: a pending import is answered host at settle by the timer, and the outcome is timeout", async () => {
  const h = held();
  const { rpc, b, settles } = await mk({ imports: h.imports });
  const first = rpc.call("object", "get", ["k"]);
  await flush();
  assert.equal(h.calls.length, 1);
  b.expire();
  assert.deepEqual(await first, { k: "host" });
  assert.deepEqual(await b.outcome, aborted());
  h.release(); // the core's closure runs on; its result is dropped
  await flush();
  assert.equal(settles(), 1);
});

test("bridge: settle runs once however many routes reach it", async () => {
  const { b, settles } = await mk();
  b.expire();
  b.expire();
  await b.finish(okBytes());
  await b.finish({ kind: "error", code: "host-error", message: "x" });
  assert.deepEqual(await b.outcome, aborted());
  assert.equal(settles(), 1);
});

test("bridge: only call, log and poll are reachable by RPC, and the frame's state is not", async () => {
  const { b } = await mk();
  const proto = Object.getPrototypeOf(b.target);
  assert.deepEqual(Object.getOwnPropertyNames(proto).sort(), [
    "call",
    "constructor",
    "log",
    "poll",
  ]);
  assert.ok(b.target instanceof FakeRpcTarget, "the bridge must subclass the injected RpcTarget");
  assert.deepEqual(Object.keys(b.target), [], "an own enumerable property is reachable over RPC");
  assert.deepEqual(Object.getOwnPropertySymbols(b.target), []);
});

// 4. Kinds.
test("bridge: a wr frame takes call and log, and a poll is a breach", async () => {
  const ok = await mk({
    kind: "wr",
    imports: { object: { get: () => ({ tag: "text", val: "v" }) } },
  });
  assert.equal(((await ok.rpc.call("object", "get", ["k"])) as any).k, "ok");
  await ok.rpc.log(line());
  assert.deepEqual(ok.events, []);
  const bad = await mk({ kind: "wr" });
  assert.deepEqual(await bad.rpc.poll(1), { stop: true });
  assert.deepEqual(await bad.b.outcome, hostFailed);
  assertBreach(bad.events, "malformed");
});

for (const op of ["call", "log", "poll"] as const) {
  test(`bridge: a cc frame takes nothing, and a ${op} is a breach`, async () => {
    const r = await mk({
      kind: "cc",
      imports: { object: { get: () => ({ tag: "text", val: "v" }) } },
    });
    if (op === "call") await r.rpc.call("object", "get", ["k"]);
    else if (op === "log") await r.rpc.log(line());
    else await r.rpc.poll(1);
    assert.deepEqual(await r.b.outcome, hostFailed);
    assertBreach(r.events, "malformed");
  });
}

// 5. Logs.
test("bridge: a log line is escaped exactly once and handed to onLog", async () => {
  const got: unknown[] = [];
  const { rpc, events } = await mk({ onLog: (e) => void got.push(e) });
  const raw = 'a\x1b[31m"q"\n\\x';
  await rpc.log(line("log", "warn", raw));
  const once = escapeAndCut(raw);
  assert.deepEqual(got, [{ stream: "log", level: "warn", line: once.line, truncated: false }]);
  assert.notEqual((got[0] as any).line, escapeAndCut(once.line).line, "the line was escaped twice");
  assert.deepEqual(events, []);
});

test("bridge: a raw line past 4 KiB arrives cut and marked truncated", async () => {
  const got: any[] = [];
  const { rpc } = await mk({ onLog: (e) => void got.push(e) });
  await rpc.log(line("log", "info", "x".repeat(4100)));
  assert.equal(got[0].truncated, true);
  assert.ok(got[0].line.length <= 4098);
});

test("bridge: a line without a level is a stderr line with no level key", async () => {
  const got: any[] = [];
  const { rpc } = await mk({ onLog: (e) => void got.push(e) });
  await rpc.log({ stream: "stderr", line: "boom" });
  assert.deepEqual(got, [{ stream: "stderr", line: '"boom"', truncated: false }]);
});

test("bridge: log returns synchronously, with the line already handed over", async () => {
  const got: unknown[] = [];
  const { b } = await mk({ onLog: (e) => void got.push(e) });
  const r = b.target.log(line());
  assert.equal(got.length, 1, "the sink had not run when log returned");
  assert.equal(typeof (r as any)?.then, "undefined", "log returned a thenable");
});

test("bridge: the 65th line is a breach and 64 reach the sink", async () => {
  const got: unknown[] = [];
  const { rpc, b, events } = await mk({ onLog: (e) => void got.push(e) });
  for (let i = 0; i < 64; i++) await rpc.log(line("log", "info", `l${i}`));
  assert.deepEqual(events, []);
  await rpc.log(line());
  assert.equal(got.length, 64);
  assert.deepEqual(await b.outcome, hostFailed);
  assertBreach(events, "log-flood");
});

for (const [name, bad, why] of [
  ["a stream outside log and stderr", line("stdout"), "bad-log-field"],
  ["a level outside the five", line("log", "fatal"), "bad-log-field"],
  ["a non-string line", line("log", "info", 5), "malformed"],
  ["a bare string", "hello", "malformed"],
  ["null", null, "malformed"],
] as const) {
  test(`bridge: a log of ${name} is a breach and never reaches the sink`, async () => {
    const got: unknown[] = [];
    const { rpc, b, events } = await mk({ onLog: (e) => void got.push(e) });
    await rpc.log(bad);
    assert.deepEqual(got, []);
    assert.deepEqual(await b.outcome, hostFailed);
    assertBreach(events, why);
  });
}

test("bridge: with no onLog a line is accepted and dropped without a breach", async () => {
  const { rpc, b, events } = await mk();
  await rpc.log(line());
  assert.deepEqual(events, []);
  await b.finish(okBytes());
  assert.equal(((await b.outcome) as any).ok, true);
});

test("bridge: lines after settle are dropped, and a malformed one is not a breach", async () => {
  const got: unknown[] = [];
  const { rpc, b, events } = await mk({ onLog: (e) => void got.push(e) });
  b.expire();
  await rpc.log(line());
  await rpc.log("not even a line");
  assert.deepEqual(got, []);
  assert.deepEqual(events, []);
  assert.deepEqual(await b.outcome, aborted());
});

test("bridge: a sink that throws fails the call closed, and later lines and imports are refused", async () => {
  let sink = 0;
  let called = 0;
  const { rpc, b, events } = await mk({
    onLog: () => {
      sink++;
      throw new Error("sink down");
    },
    imports: { object: { get: () => after(() => called++, { tag: "text", val: "v" }) } },
  });
  await rpc.log(line());
  await rpc.log(line());
  assert.equal(sink, 1, "the sink was called again after it failed");
  assert.deepEqual(await rpc.call("object", "get", ["k"]), { k: "host" });
  assert.equal(called, 0);
  await b.finish(okBytes());
  assert.deepEqual(await b.outcome, {
    ok: false,
    error: { code: "host-error", message: "onLog failed in the host", minted: true },
  });
  assert.deepEqual(events, []);
});

test("bridge: an async sink's rejection is ignored", async () => {
  const unhandled: unknown[] = [];
  const hook = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", hook);
  try {
    const { rpc, b, events } = await mk({ onLog: () => Promise.reject(new Error("late")) });
    await rpc.log(line());
    await flush();
    await b.finish(okBytes("fine"));
    assert.equal(((await b.outcome) as any).ok, true);
    assert.deepEqual(events, []);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", hook);
  }
});

// 6. Polls.
test("bridge: poll 1 is answered from the time since the send, and the frame's deadline", async () => {
  const { rpc, b, clock } = await mk();
  clock.t = 0;
  b.markSent();
  clock.t = 78;
  assert.deepEqual(await rpc.poll(1), { stop: false, k: 600 });
});

test("bridge: polls count 1, 2, 3 and each is answered", async () => {
  const { rpc, b, clock, events } = await mk();
  b.markSent();
  for (const seq of [1, 2, 3]) {
    clock.t += 50;
    const a: any = await rpc.poll(seq);
    assert.equal(a.stop, false);
    assert.ok(Number.isInteger(a.k) && a.k >= 16 && a.k <= 65536, `k ${a.k}`);
  }
  assert.deepEqual(events, []);
});

for (const [name, seqs] of [
  ["the first poll is not 1", [2]],
  ["a seq repeats", [1, 1]],
  ["a seq skips", [1, 3]],
  ["a seq goes back", [1, 2, 1]],
  ["a seq is a string", ["1"]],
  ["a seq is fractional", [1.5]],
  ["a seq is missing", [undefined]],
] as const) {
  test(`bridge: ${name}: a breach answered stop`, async () => {
    const { rpc, b, clock, events } = await mk();
    b.markSent();
    let last: unknown;
    for (const s of seqs) {
      clock.t += 20;
      last = await rpc.poll(s);
    }
    assert.deepEqual(last, { stop: true });
    assert.deepEqual(await b.outcome, hostFailed);
    assertBreach(events, "malformed");
  });
}

test("bridge: a poll while an import is pending is a breach answered stop", async () => {
  const h = held();
  const { rpc, b, events } = await mk({ imports: h.imports });
  b.markSent();
  const first = rpc.call("object", "get", ["k"]);
  await flush();
  assert.deepEqual(await rpc.poll(1), { stop: true });
  assert.deepEqual(await first, { k: "host" });
  assert.deepEqual(await b.outcome, hostFailed);
  assertBreach(events, "message-while-outstanding");
});

test("bridge: a poll at the deadline settles timeout and answers stop, with no breach", async () => {
  const { rpc, b, clock, events, settles } = await mk();
  b.markSent();
  clock.t = LIMIT;
  assert.deepEqual(await rpc.poll(1), { stop: true });
  assert.deepEqual(await b.outcome, aborted());
  assert.deepEqual(events, []);
  assert.equal(settles(), 1);
});

test("bridge: a poll accepted counts as the frame having run", async () => {
  const { rpc, b } = await mk();
  b.markSent();
  await rpc.poll(1);
  await b.finish({ kind: "error", code: "unavailable", message: "x: nothing ran" });
  assert.deepEqual(await b.outcome, hostFailed);
});

// 7. Outcomes, row by row (W5 decisions section 5).
test("bridge: unavailable from the executor with nothing run is a minted unavailable with a fixed text", async () => {
  const { b, events } = await mk();
  await b.finish({
    kind: "error",
    code: "unavailable",
    message: "SECRET executor text: nothing ran",
    retryAfterMs: 5,
  });
  const o: any = await b.outcome;
  assert.equal(o.ok, false);
  assert.equal(o.error.code, "unavailable");
  assert.equal(o.error.minted, true);
  assert.equal(typeof o.error.message, "string");
  assert.ok(!o.error.message.includes("SECRET"), "the executor's text reached the caller");
  assert.ok(!("retryAfterMs" in o.error), "the executor chose a retry delay");
  assert.deepEqual(events, []);
});

test("bridge: an executor answer carrying the front's backing-off text is the generic unavailable", async () => {
  // The text is the front's own; an executor that sends it must not be able to pass for the front.
  const FRONT_TEXT = "every slot is backing off after repeated child ends and nothing ran";
  const plain = await mk();
  await plain.b.finish({ kind: "error", code: "unavailable", message: "x: nothing ran" });
  const forged = await mk();
  await forged.b.finish({ kind: "error", code: "unavailable", message: FRONT_TEXT });
  const o: any = await forged.b.outcome;
  assert.equal(o.ok, false);
  assert.equal(o.error.code, "unavailable");
  assert.ok(!o.error.message.includes("backing off"), "the executor's text reached the caller");
  assert.deepEqual(o, await plain.b.outcome);
});

test("bridge: refuse(message) settles unavailable with the front's own text and no retry delay", async () => {
  const { b, events } = await mk();
  const text = "every slot is backing off after repeated child ends and nothing ran";
  assert.equal(typeof (b as any).refuse, "function", "FrameBridge must expose refuse(message)");
  await (b as any).refuse(text);
  const o: any = await b.outcome;
  assert.equal(o.ok, false);
  assert.equal(o.error.code, "unavailable");
  assert.equal(o.error.minted, true);
  assert.equal(o.error.message, text);
  assert.ok(!("retryAfterMs" in o.error), "the refusal carries a retry delay");
  assert.deepEqual(events, []);
});

test("bridge: unavailable after the frame sent a message is a host-error, since it may have written", async () => {
  const { rpc, b } = await mk();
  await rpc.log(line());
  await b.finish({ kind: "error", code: "unavailable", message: "x: nothing ran" });
  assert.deepEqual(await b.outcome, hostFailed);
});

test("bridge: unavailable after an accepted call is a host-error", async () => {
  const { rpc, b } = await mk({ imports: { object: { get: () => ({ tag: "text", val: "v" }) } } });
  await rpc.call("object", "get", ["k"]);
  await b.finish({ kind: "error", code: "unavailable", message: "x: nothing ran" });
  assert.deepEqual(await b.outcome, hostFailed);
});

test("bridge: a host-error from the executor is a minted host-error and its text never reaches the caller", async () => {
  const { b } = await mk();
  await b.finish({ kind: "error", code: "host-error", message: "SECRET stack trace at /srv/x" });
  assert.deepEqual(await b.outcome, hostFailed);
});

for (const [name, bad] of [
  ["undefined", undefined],
  ["null", null],
  ["a string", "result"],
  ["an empty object", {}],
  ["an unknown kind", { kind: "other" }],
  // A valid outcome under the wrong kind is still not a result.
  [
    "kind other carrying a valid value",
    { kind: "other", value: { ok: true, value: new Uint8Array(1) } },
  ],
  ["a result with no value", { kind: "result" }],
  [
    "an error with a code the executor does not own",
    { kind: "error", code: "timeout", message: "deadline exceeded" },
  ],
  ["a result that is not an outcome", { kind: "result", value: "ok" }],
  ["a result whose value is a string", { kind: "result", value: { ok: true, value: "text" } }],
] as const) {
  test(`bridge: an executor result of ${name} is a host-error with a protocol-breach event`, async () => {
    const { b, events } = await mk();
    await b.finish(bad);
    assert.deepEqual(await b.outcome, hostFailed);
    assertBreach(events);
  });
}

test("bridge: a result's bytes arrive as an ok outcome", async () => {
  const { b, events } = await mk();
  await b.finish(okBytes("hello"));
  const o: any = await b.outcome;
  assert.equal(o.ok, true);
  assert.equal(new TextDecoder().decode(o.value), "hello");
  assert.deepEqual(events, []);
});

test("bridge: a forged minted timeout from the executor is unminted", async () => {
  const { b } = await mk();
  await b.finish(errResult("timeout", "deadline exceeded", true));
  assert.deepEqual(await b.outcome, {
    ok: false,
    error: { code: "timeout", message: "deadline exceeded", minted: false },
  });
});

test("bridge: an unminted error from the verb passes through unchanged", async () => {
  const { b } = await mk();
  await b.finish(errResult("not-found", "no such thing", false));
  assert.deepEqual(await b.outcome, {
    ok: false,
    error: { code: "not-found", message: "no such thing", minted: false },
  });
});

test("bridge: a pair this frame handed stays minted, and the same pair unhanded does not", async () => {
  const refusal = { code: "over-quota", message: "no more calls today" };
  const handed = await mk({
    imports: {
      object: {
        get: () => {
          throw refusal;
        },
      },
    },
  });
  assert.deepEqual(await handed.rpc.call("object", "get", ["k"]), { k: "refuse", ...refusal });
  await handed.b.finish(errResult(refusal.code, refusal.message, true));
  assert.equal(((await handed.b.outcome) as any).error.minted, true);

  const cold = await mk();
  await cold.b.finish(errResult(refusal.code, refusal.message, true));
  assert.equal(((await cold.b.outcome) as any).error.minted, false, "a forged pair was minted");
});

test("bridge: a pair that differs from the handed one in its message is not minted", async () => {
  const { rpc, b } = await mk({
    imports: {
      object: {
        get: () => {
          throw { code: "over-quota", message: "no more calls today" };
        },
      },
    },
  });
  await rpc.call("object", "get", ["k"]);
  await b.finish(errResult("over-quota", "a different sentence", true));
  assert.equal(((await b.outcome) as any).error.minted, false);
});

test("bridge: a trap's text is the child's, so it is escaped and cut", async () => {
  const { b } = await mk();
  const text = `${"x".repeat(10_000)}\n\x1b[0m`;
  await b.finish(errResult("trap", text, true));
  const o: any = await b.outcome;
  assert.equal(o.error.code, "trap");
  assert.equal(o.error.minted, true);
  assert.equal(o.error.message, escapeAndCut(text).line.slice(1, -1));
  assert.ok(o.error.message.length < 5000);
});

test("bridge: a held code the build attests keeps its minted bit", async () => {
  const { b } = await mk();
  await b.finish(errResult("memory-limit", "heap limit reached", true));
  assert.deepEqual(await b.outcome, {
    ok: false,
    error: { code: "memory-limit", message: "heap limit reached", minted: true },
  });
});

test("bridge: a minted unavailable no handed pair backs is a minted host-error", async () => {
  const { b } = await mk();
  await b.finish(errResult("unavailable", "the verb says it is unavailable", true));
  assert.deepEqual(await b.outcome, hostFailed);
});

test("bridge: a done during an import is a breach, and the pending import is answered host", async () => {
  const h = held();
  const { rpc, b, events } = await mk({ imports: h.imports });
  const first = rpc.call("object", "get", ["k"]);
  await flush();
  assert.equal(h.calls.length, 1);
  await b.finish(okBytes());
  assert.deepEqual(await first, { k: "host" });
  assert.deepEqual(await b.outcome, hostFailed);
  assertBreach(events, "message-while-outstanding");
});

test("bridge: a result after settle is dropped and raises nothing", async () => {
  const { b, events, settles } = await mk();
  b.expire();
  await b.finish(okBytes());
  await b.finish({ kind: "error", code: "unavailable", message: "x: nothing ran" });
  await b.finish("garbage");
  assert.deepEqual(await b.outcome, aborted());
  assert.deepEqual(events, []);
  assert.equal(settles(), 1);
});

test("bridge: an outcome never rejects, whatever finish is given", async () => {
  const getter = {
    kind: "result",
    value: {
      get ok(): boolean {
        throw new Error("x");
      },
    },
  };
  for (const bad of [undefined, 5, Symbol("x"), getter]) {
    const { b, events } = await mk();
    await b.finish(bad);
    assert.deepEqual(await b.outcome, hostFailed);
    assertBreach(events, "bad-outcome");
  }
});

// js validate and the cc envelope.
test("bridge: a js validate answers {ok:true} when the executor returns bytes", async () => {
  const { b, events } = await mk({ validate: true });
  await b.finish(okBytes(""));
  const o: any = await b.outcome;
  assert.equal(o.ok, true);
  assert.equal(o.value, undefined);
  assert.deepEqual(events, []);
});

test("bridge: a js validate whose result is not bytes is a host-error with a breach event", async () => {
  const { b, events } = await mk({ validate: true });
  await b.finish({ kind: "result", value: { ok: true, value: 5 } });
  assert.deepEqual(await b.outcome, hostFailed);
  assertBreach(events);
});

const sha = async (u: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", u as BufferSource));
const hex = (u: Uint8Array) => [...u].map((x) => x.toString(16).padStart(2, "0")).join("");
async function envelope(artifact: Uint8Array, over: { hash?: Uint8Array } = {}) {
  const enc = new TextEncoder();
  const parts: number[] = [2, ...(over.hash ?? (await sha(artifact)))];
  const list = (names: string[]) => {
    parts.push(...new Uint8Array(new Uint32Array([names.length]).buffer));
    for (const n of names) {
      const b = enc.encode(n);
      parts.push(b.length & 0xff, b.length >> 8, ...b);
    }
  };
  list(["rest-act:plugin/object"]);
  list(["main#run"]);
  return new Uint8Array([...parts, ...artifact]);
}

test("bridge: a cc result is decoded and hashed in the front, and the four fields come back", async () => {
  const artifact = new Uint8Array([0, 97, 115, 109, 1, 2, 3]);
  const env = await envelope(artifact);
  assert.equal(decodeEnvelope(env).hash, hex(await sha(artifact)), "the test's envelope is wrong");
  const { b, events } = await mk({ kind: "cc" });
  await b.finish({ kind: "result", value: { ok: true, value: env } });
  const o: any = await b.outcome;
  assert.equal(o.ok, true);
  assert.equal(o.value.artifactSha256, hex(await sha(artifact)));
  assert.deepEqual(o.value.imports, ["rest-act:plugin/object"]);
  assert.deepEqual(o.value.functions, ["main#run"]);
  assert.deepEqual([...o.value.artifact], [...artifact]);
  assert.deepEqual(events, []);
});

test("bridge: a cc envelope whose hash is not the artifact's is a host-error with a breach event", async () => {
  const env = await envelope(new Uint8Array([1, 2, 3, 4]), { hash: new Uint8Array(32).fill(7) });
  const { b, events } = await mk({ kind: "cc" });
  await b.finish({ kind: "result", value: { ok: true, value: env } });
  assert.deepEqual(await b.outcome, hostFailed);
  assertBreach(events);
});

for (const [name, bytes] of [
  ["a bad version byte", new Uint8Array(60).fill(9)],
  ["a truncated envelope", new Uint8Array([2, 1, 2, 3])],
  ["an empty buffer", new Uint8Array(0)],
] as const) {
  test(`bridge: a cc result of ${name} is a host-error with a breach event`, async () => {
    const { b, events } = await mk({ kind: "cc" });
    await b.finish({ kind: "result", value: { ok: true, value: bytes } });
    assert.deepEqual(await b.outcome, hostFailed);
    assertBreach(events);
  });
}

test("bridge: a cc error outcome with a held code passes through as a minted error", async () => {
  const { b } = await mk({ kind: "cc" });
  await b.finish(errResult("internal", "the compiler failed", true));
  assert.deepEqual(await b.outcome, {
    ok: false,
    error: { code: "internal", message: "the compiler failed", minted: true },
  });
});

test("bridge: the outcome stays pending until something settles the frame", async () => {
  const { b } = await mk();
  assert.equal(await isSettled(b.outcome), false);
  b.expire();
  assert.equal(await isSettled(b.outcome), true);
});

// A function (or an object holding one) would become a callable stub in the front if it crossed RPC.
for (const [name, result] of [
  ["a bare function", () => () => 1],
  ["an object with a function property", () => ({ tag: "text", val: "v", cb: () => 1 })],
  ["a nested function", () => ({ tag: "list", val: [{ f() {} }] })],
] as const) {
  test(`bridge: an import result that is ${name} is answered host, never handed to the child`, async () => {
    let called = 0;
    const { b, events } = await mk({
      imports: { object: { get: () => after(() => called++, result()) } },
    });
    const reply = await b.target.call("object", "get", ["k"]);
    assert.equal(called, 1, "the import did not run: the test proved nothing");
    assert.deepEqual(reply, { k: "host" });
    await b.finish({ kind: "error", code: "host-error", message: "x" });
    assert.deepEqual(await b.outcome, hostFailed);
    assert.deepEqual(events, []);
  });
}

test("bridge: an import result of plain data, nested, still comes back ok", async () => {
  const v = {
    tag: "list",
    val: [
      { tag: "text", val: "a" },
      { tag: "text", val: "b" },
    ],
  };
  const { rpc } = await mk({ imports: { object: { get: () => v } } });
  assert.deepEqual(await rpc.call("object", "get", ["k"]), { k: "ok", v });
});

test("bridge: an onSettle that throws does not stop the frame settling, and a pending import is answered host", async () => {
  const h = held();
  let ran = 0;
  const { rpc, b } = await mk({
    imports: h.imports,
    onSettle: () => {
      ran++;
      throw new Error("front cleanup failed");
    },
  });
  const first = rpc.call("object", "get", ["k"]);
  await flush();
  assert.equal(h.calls.length, 1);
  assert.doesNotThrow(() => b.expire());
  assert.equal(await isSettled(b.outcome), true, "the outcome never resolved");
  assert.deepEqual(await first, { k: "host" });
  assert.deepEqual(await b.outcome, aborted());
  assert.equal(ran, 1);
});

// A Proxy whose every trap throws: an RPC peer cannot send one, but the bridge must hold if one arrives.
const hostile = (target: object) => {
  const boom = () => {
    throw new Error("trap");
  };
  return new Proxy(target, {
    get: boom,
    has: boom,
    ownKeys: boom,
    getPrototypeOf: boom,
    getOwnPropertyDescriptor: boom,
  });
};

test("bridge: a throwing Proxy passed to call is a malformed breach answered host", async () => {
  let called = 0;
  const { b, events } = await mk({
    imports: { object: { get: () => after(() => called++, { tag: "text", val: "v" }) } },
  });
  assert.deepEqual(await b.target.call("object", "get", hostile([])), { k: "host" });
  assert.equal(called, 0);
  assert.deepEqual(await b.outcome, hostFailed);
  assertBreach(events, "malformed");
});

test("bridge: a throwing Proxy passed to log is a malformed breach and never reaches the sink", async () => {
  const got: unknown[] = [];
  const { b, events } = await mk({ onLog: (e) => void got.push(e) });
  assert.doesNotThrow(() => b.target.log(hostile({})));
  assert.deepEqual(got, []);
  assert.deepEqual(await b.outcome, hostFailed);
  assertBreach(events, "malformed");
});

test("bridge: a throwing Proxy passed to poll is a malformed breach answered stop", async () => {
  const { b, events } = await mk();
  b.markSent();
  assert.deepEqual(b.target.poll(hostile({})), { stop: true });
  assert.deepEqual(await b.outcome, hostFailed);
  assertBreach(events, "malformed");
});

test("bridge: an interface found only on the imports' prototype is unsupported, never called", async () => {
  let called = 0;
  const inherited = {
    object: {
      get: () => after(() => called++, { tag: "text", val: "v" }),
    },
  };
  const { rpc } = await mk({ imports: Object.create(inherited) });
  assert.deepEqual(await rpc.call("object", "get", ["k"]), { k: "unsupported" });
  assert.equal(called, 0);
});

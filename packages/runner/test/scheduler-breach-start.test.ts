// A breach before the executor's ready is a failed start: it enters the failed-start backoff (ADR 0023 sections 3 and 5),
// so a host whose executors always break the protocol at start does not restart them without the 1 s to 30 s ladder.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgeMsg, doneMsg, logMsg, makeRig, okOut, type Rig } from "./dispatch-helpers.ts";
import { flush, kinds } from "./scheduler-helpers.ts";

const START_FAILED = "the pool could not start a worker";
const wrongId = () => bridgeMsg(99, "object", "get", ["a"]);
const malformed = () => ({ t: "nonsense" });

type W = { done: boolean; value?: unknown };
const error = (w: W) => {
  assert.equal(w.done, true, "the call was not answered");
  const o = w.value as {
    ok: boolean;
    error?: { code: string; message: string; minted: boolean; retryAfterMs?: number };
  };
  assert.equal(o.ok, false, "the call did not fail");
  return o.error as NonNullable<typeof o.error>;
};

// A rig whose executors are not ready until the test says so.
const unready = async () => {
  const r = await makeRig();
  r.f.autoReady = false;
  return r;
};

// One call to a new, not-ready executor, which then posts msgs.
const startAndPost = async (r: Rig, id: string, ...msgs: unknown[]) => {
  const { w, exec } = await r.call({ correlationId: id });
  for (const m of msgs) exec.post(m);
  await flush();
  return { w, exec };
};

for (const [name, msg] of [
  ["a wrong id", wrongId],
  ["a malformed message", malformed],
] as const) {
  test(`scheduler: ${name} before ready is a failed start that enters the backoff`, async () => {
    const r = await unready();
    const { w, exec } = await startAndPost(r, "c1", msg());
    assert.equal(exec.endCalls, 1, "the executor was not destroyed");
    const b = r.breaches();
    assert.equal(b.length, 1, `expected one protocol-breach, got ${JSON.stringify(r.events)}`);
    assert.equal(b[0]?.security, true);
    assert.equal(b[0]?.correlationId, "c1");
    assert.deepEqual(
      kinds(r.events),
      ["protocol-breach", "start-failed", "backoff-entered"],
      "a breach before ready must be a failed start",
    );
    const sf = r.events.find((e) => e.kind === "start-failed");
    assert.equal(sf?.classification, "protocol-breach");
    const e = error(w);
    assert.equal(e.code, "unavailable", "nothing ran, so the job is unavailable, not host-error");
    assert.equal(e.minted, true);
    assert.equal(e.message, START_FAILED);
    assert.equal(e.retryAfterMs, 1000);
    await r.finish();
  });
}

test("scheduler: after a breach before ready no replacement starts, and a call in the backoff is refused", async () => {
  const r = await unready();
  await startAndPost(r, "c1", wrongId());
  await flush();
  assert.equal(r.f.attempts, 1, "a warm replacement was started at once");
  await r.clock.advance(300);
  const during = r.raw({ correlationId: "c2" });
  await flush();
  const e = error(during);
  assert.equal(e.code, "unavailable");
  assert.equal(e.minted, true);
  assert.equal(e.retryAfterMs, 700);
  assert.equal(r.f.attempts, 1, "the refused call started an executor");
  await r.clock.advance(700);
  assert.ok(kinds(r.events).includes("backoff-left"), "the backoff did not end");
  assert.equal(r.f.attempts, 1, "the end of the backoff started an executor nobody asked for");
  await r.finish();
});

test("scheduler: repeated breaches before ready walk the ladder 1 s, 2 s, 4 s", async () => {
  const r = await unready();
  const waits: (number | undefined)[] = [];
  for (const [i, ms] of [1000, 2000, 4000].entries()) {
    const { w } = await startAndPost(r, `c${i}`, wrongId());
    waits.push(error(w).retryAfterMs);
    await r.clock.advance(ms);
  }
  assert.deepEqual(waits, [1000, 2000, 4000]);
  assert.equal(r.f.attempts, 3);
  assert.equal(r.events.filter((e) => e.kind === "backoff-entered").length, 3);
  await r.finish();
});

test("scheduler: a valid log line then a breach before ready is still a failed start and still climbs", async () => {
  const r = await unready();
  const first = await startAndPost(r, "c1", wrongId());
  assert.equal(error(first.w).retryAfterMs, 1000);
  await r.clock.advance(1000);
  const second = await startAndPost(r, "c2", logMsg("log", "info", "hello"), wrongId());
  assert.equal(second.exec.endCalls, 1, "the executor was not destroyed");
  const e = error(second.w);
  assert.equal(e.code, "unavailable");
  assert.equal(e.message, START_FAILED);
  assert.equal(e.retryAfterMs, 2000, "the log line reset the ladder");
  assert.equal(r.breaches().length, 2);
  await r.finish();
});

test("scheduler: a message before ready that is no breach still carries the job but does not reset the ladder", async () => {
  const r = await unready();
  const first = await startAndPost(r, "c1", wrongId());
  assert.equal(error(first.w).retryAfterMs, 1000);
  await r.clock.advance(1000);
  // This executor is up by its own message: the job finishes on it, ready never resolves.
  const second = await startAndPost(r, "c2", logMsg("log", "info", "hi"), doneMsg(okOut()));
  assert.equal(second.w.done, true);
  assert.equal((second.w.value as { ok: boolean }).ok, true, "the job did not finish");
  second.exec.crash();
  await flush();
  const third = await startAndPost(r, "c3", wrongId());
  assert.equal(error(third.w).retryAfterMs, 2000, "a message before ready reset the ladder");
  await r.finish();
});

test("scheduler: a breach before ready after a bridge request answers host-error, since the request may have written", async () => {
  const r = await unready();
  const { w } = await startAndPost(r, "c1", bridgeMsg(1, "object", "get", ["a"]));
  assert.equal(w.done, false, "the bridge request alone ended the call");
  const exec = r.f.execs[0];
  assert.ok(exec);
  exec.post(wrongId());
  await flush();
  const e = error(w);
  assert.equal(e.code, "host-error");
  assert.equal(e.message, "the worker failed during the call");
  assert.equal(e.retryAfterMs, undefined, "a call that may have written is not told to retry");
  assert.deepEqual(kinds(r.events), ["protocol-breach", "start-failed", "backoff-entered"]);
  await r.finish();
});

test("scheduler: a breach after ready kills the executor, fails the job host-error and starts a replacement", async () => {
  const r = await makeRig();
  const { w, exec } = await r.call({ correlationId: "c1" });
  await flush(); // ready has resolved
  exec.post(wrongId());
  await flush();
  assert.equal(exec.endCalls, 1);
  const e = error(w);
  assert.equal(e.code, "host-error");
  assert.equal(e.message, "the worker failed during the call");
  assert.deepEqual(kinds(r.events), ["protocol-breach"]);
  assert.equal(r.f.attempts, 2, "no replacement was started");
  const next = await r.call({ correlationId: "c2" });
  assert.equal(next.exec, r.f.execs[1]);
  assert.equal(next.w.done, false, "a call after a live breach was refused");
  await r.finish();
});

test("scheduler: a ready after a breach before ready resets the ladder", async () => {
  const r = await unready();
  await startAndPost(r, "c1", wrongId()); // 1 s
  await r.clock.advance(1000);
  const second = await startAndPost(r, "c2", wrongId());
  assert.equal(error(second.w).retryAfterMs, 2000);
  await r.clock.advance(2000);
  r.f.autoReady = true;
  const ok = await r.call({ correlationId: "c3" });
  await flush();
  ok.exec.done();
  await flush();
  assert.equal((ok.w.value as { ok: boolean }).ok, true);
  ok.exec.crash();
  await flush();
  r.f.autoReady = false;
  const again = await startAndPost(r, "c4", wrongId());
  assert.equal(error(again.w).retryAfterMs, 1000, "the ready did not reset the ladder");
  await r.finish();
});

test("scheduler: a call submitted from inside protocol-breach before ready is refused for the backoff", async () => {
  let rig: Rig | undefined;
  let inner: W | undefined;
  const r = await makeRig({
    size: 1,
    maxWorkers: 2,
    onEvent: (e) => {
      if (e.kind === "protocol-breach" && !inner) inner = rig?.raw({ correlationId: "inner" });
    },
  });
  rig = r;
  r.f.autoReady = false;
  const { exec } = await r.call({ correlationId: "c1" });
  exec.post(wrongId());
  await flush();
  assert.equal(
    r.f.attempts,
    1,
    "the subscriber's call started an executor before the backoff was set",
  );
  assert.ok(inner, "the subscriber never ran");
  assert.equal(error(inner).code, "unavailable");
  assert.equal(error(inner).retryAfterMs, 1000);
  await r.finish();
});

test("scheduler: a breach in the turn the executor becomes ready is still a failed start and the ladder climbs", async () => {
  const r = await unready();
  const waits: (number | undefined)[] = [];
  for (const [i, ms] of [1000, 2000].entries()) {
    const { w, exec } = await r.call({ correlationId: `c${i}` });
    exec.becomeReady();
    exec.post(wrongId());
    await flush();
    waits.push(error(w).retryAfterMs);
    await r.clock.advance(ms);
  }
  assert.deepEqual(waits, [1000, 2000], "a ready that arrived with the breach reset the ladder");
  await r.finish();
});

test("scheduler: what a call asked of an executor before its breach is not charged to the next call", async () => {
  const r = await unready();
  const imports = { object: { get: () => ({ tag: "text", val: "v" }) } };
  const first = await r.call({ correlationId: "c1", imports });
  first.exec.post(bridgeMsg(1, "object", "get", ["a"]));
  await flush();
  first.exec.post(doneMsg(okOut()));
  await flush();
  assert.equal((first.w.value as { ok: boolean }).ok, true, "the first call did not finish");
  const second = r.raw({ correlationId: "c2" });
  await flush();
  assert.equal(r.f.attempts, 1, "the second call did not reuse the executor");
  first.exec.post(wrongId());
  await flush();
  const e = error(second);
  assert.equal(e.code, "unavailable", "nothing ran for the second call");
  assert.equal(e.message, START_FAILED);
  await r.finish();
});

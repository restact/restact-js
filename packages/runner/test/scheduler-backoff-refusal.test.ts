// #376: during a failed-start backoff backoffRefusal() gives, before the pool copies a call, the answer submit would give
// after it, and undefined whenever submit might run or queue the call. Fake executor, fake time.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  code,
  FakeClock,
  fakeFactory,
  finish,
  flush,
  type MakeOpts,
  makeSched,
} from "./scheduler-helpers.ts";

// One executor, busy with j1, and a second start that failed: the backoff is in force with a place free.
async function inBackoff(extra: Partial<MakeOpts> = {}) {
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 2, maxWorkers: 3, factory: f, clock, ...extra });
  const j1 = t.submit({ correlationId: "j1" });
  await flush();
  f.throwOn = () => new Error("start failed");
  t.submit({ correlationId: "j2" });
  await flush();
  assert.ok(t.counts().backingOff > 0, "no backoff: the test proved nothing");
  assert.equal(f.attempts, 2);
  return { clock, f, t, j1 };
}

test("scheduler backoffRefusal: a call that needs a start gets submit's own answer, and nothing starts", async () => {
  const { clock, f, t } = await inBackoff();
  await clock.advance(300);
  const early = t.backoffRefusal();
  const late = t.submit();
  await flush();
  assert.ok(early, "the call was not refused before submit");
  assert.deepEqual(early, late.value);
  assert.equal((early as { error: { retryAfterMs?: number } }).error.retryAfterMs, 700);
  assert.equal(f.attempts, 2, "a start was attempted during the backoff");
  await clock.advance(700);
  assert.equal(t.backoffRefusal(), undefined, "refused after the backoff ended");
  await finish(t, clock);
});

test("scheduler backoffRefusal: with an idle executor the call is left to submit, whatever is in transit", async () => {
  const { clock, f, t } = await inBackoff();
  f.execs[0]?.done();
  await flush();
  assert.equal(t.backoffRefusal(), undefined, "refused with an idle executor");
  const first = t.reserve(10);
  assert.ok(first);
  assert.equal(
    t.backoffRefusal(),
    undefined,
    "refused though the call in transit may take nothing",
  );
  // The call in transit is aborted, so the executor is still there for the second.
  const ctl = new AbortController();
  ctl.abort();
  t.submit({ reservation: first, signal: ctl.signal });
  const second = t.submit();
  await flush();
  assert.equal(f.execs[0]?.sent.length, 2, "the idle executor did not take the second call");
  f.execs[0]?.done();
  await flush();
  assert.equal(code(second.value), "ok");
  await finish(t, clock);
});

test("scheduler backoffRefusal: with every slot lost the operator's message is left to submit", async () => {
  const clock = new FakeClock();
  const f = fakeFactory({ endMode: "manual", autoReady: false });
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  const breach = { t: "bridge", id: 99, iface: "object", fn: "get", args: ["a"] };
  t.submit();
  await flush();
  f.execs[0]?.post(breach); // before ready: a failed start, and a backoff of 1 s
  f.execs[0]?.settleEnd();
  await clock.advance(1000);
  t.submit();
  await flush();
  f.execs[1]?.post(breach); // the second backoff is 2 s, and this end is never observed
  await clock.advance(1000);
  assert.equal(t.counts().lost, 1, "the slot was not lost: the test proved nothing");
  assert.equal(t.events.filter((e) => e.kind === "backoff-left").length, 1, "the backoff is over");
  assert.equal(t.backoffRefusal(), undefined, "the backoff hid the operator's message");
  const o = t.submit();
  await flush();
  assert.match(JSON.stringify(o.value), /every executor slot is lost/);
  await finish(t, clock);
});

test("scheduler backoffRefusal: a call that would wait is not refused", async () => {
  // j1 waits on an import, so j2 may start an executor; then the import returns and j1 fills size again.
  const clock = new FakeClock();
  const f = fakeFactory();
  const t = await makeSched({ size: 1, maxWorkers: 3, factory: f, clock });
  let release!: (v: Uint8Array) => void;
  const answer = new Promise<Uint8Array>((r) => {
    release = r;
  });
  t.submit({ imports: { compose: { invoke: () => answer } } });
  await flush();
  f.execs[0]?.bridge(1);
  await flush();
  f.throwOn = () => new Error("start failed");
  t.submit();
  await flush();
  assert.ok(t.backoffRefusal(), "no backoff: the test proved nothing");
  release(new Uint8Array(0));
  await flush();
  assert.equal(t.wouldWait(), true);
  assert.equal(
    t.backoffRefusal(),
    undefined,
    "a call that queues behind a busy executor was refused",
  );
  await finish(t, clock);
});

test("scheduler backoffRefusal: a root at its tenant's share waits, and is not refused", async () => {
  const { clock, t } = await inBackoff({ size: 3, maxWorkers: 4, maxRunningPerKey: 1 });
  const root = { token: "r1", tenant: "a" };
  const held = t.reserve(10, false, root);
  assert.ok(held);
  assert.equal(t.backoffRefusal({ token: "r2", tenant: "a" }), undefined);
  assert.ok(
    t.backoffRefusal({ token: "r3", tenant: "b" }),
    "another tenant's root was not refused",
  );
  held.release();
  await finish(t, clock);
});

test("scheduler backoffRefusal: a blocked factory leaves the operator's message to submit", async () => {
  const clock = new FakeClock();
  const f = fakeFactory();
  let blocked: { message: string } | undefined;
  (f as unknown as { blocked: () => typeof blocked }).blocked = () => blocked;
  f.throwOn = () => new Error("start failed");
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  t.submit();
  await flush();
  assert.ok(t.backoffRefusal(), "no backoff: the test proved nothing");
  blocked = { message: "operator: blocked" };
  assert.equal(t.backoffRefusal(), undefined, "the backoff hid the operator's message");
  const o = t.submit();
  await flush();
  assert.match(JSON.stringify(o.value), /operator: blocked/);
  await finish(t, clock);
});

test("scheduler backoffRefusal: a frame whose parent has ended is left to submit, which says so", async () => {
  const { clock, f, t } = await inBackoff();
  f.throwOn = () => undefined;
  await clock.advance(1000);
  let release!: (v: Uint8Array) => void;
  const answer = new Promise<Uint8Array>((r) => {
    release = r;
  });
  const tree = { token: "t", tenant: "a" };
  const child = { ...tree, nested: true };
  const parent = t.submit({
    tree,
    deadlineMs: 500,
    imports: { compose: { invoke: () => answer } },
  });
  await flush();
  f.execs.at(-1)?.bridge(1);
  await flush();
  f.throwOn = () => new Error("start failed");
  await clock.advance(500); // the parent ends at its deadline with its import still running
  assert.equal(code(parent.value), "timeout");
  t.submit();
  await flush();
  assert.ok(t.backoffRefusal(), "no backoff: the test proved nothing");
  assert.equal(t.backoffRefusal(child), undefined, "a late frame was refused for the backoff");
  const late = t.submit({ tree: child });
  await flush();
  assert.match(JSON.stringify(late.value), /has ended and nothing ran/);
  release(new Uint8Array(0));
  await finish(t, clock);
});

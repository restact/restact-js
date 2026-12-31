// runMs, the limit of a validate or a compile (restact-js #619, ADR 0023 section 1): it counts from the moment the job is
// on an executor that is up, and deadlineMs stays the ceiling from submit. Fake executor and fake time.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "./contract.ts";
import { bytes } from "./invoke-helpers.ts";
import {
  code,
  type FactoryOpts,
  FakeClock,
  fakeFactory,
  finish,
  flush,
  makeSched,
  watch,
} from "./scheduler-helpers.ts";

const RUN_MS = 1_000;
const CEILING_MS = 4_500;

async function setup(o: FactoryOpts = {}) {
  const clock = new FakeClock();
  const f = fakeFactory(o);
  const t = await makeSched({ size: 1, maxWorkers: 1, factory: f, clock });
  const guarded = (extra: object = {}) =>
    watch(
      t.s.submit({
        kind: "validate",
        source: "guarded",
        input: bytes(""),
        deadlineMs: CEILING_MS,
        runMs: RUN_MS,
        ...extra,
      } as never) as Promise<Outcome<Uint8Array>>,
    );
  const sentMs = () => {
    const job = f.execs.at(-1)?.sent.at(-1) as { ms: number } | undefined;
    return job?.ms;
  };
  return { clock, f, t, guarded, sentMs };
}

test("run limit: the executor's start is not charged to it", async () => {
  const { clock, f, t, guarded, sentMs } = await setup({ autoReady: false });
  const g = guarded();
  await clock.advance(3_000);
  assert.equal(code(g.value), "pending", "the start was charged to the run limit");
  assert.equal(sentMs(), RUN_MS, "the executor was not given the run limit");
  f.execs[0]?.becomeReady();
  await clock.advance(RUN_MS - 1);
  assert.equal(code(g.value), "pending");
  await clock.advance(1);
  assert.equal(code(g.value), "timeout");
  assert.equal(f.execs[0]?.endCalls, 1, "the runaway executor was not ended");
  await finish(t, clock);
});

test("run limit: the time in the queue is not charged to it", async () => {
  const { clock, f, t, guarded } = await setup();
  const first = t.submit({ source: "first" });
  await flush();
  const g = guarded();
  await clock.advance(3_000);
  assert.equal(code(g.value), "pending", "the wait was charged to the run limit");
  f.busy()?.done();
  await clock.advance(RUN_MS - 1);
  assert.equal(code(first.value), "ok");
  assert.equal(code(g.value), "pending");
  await clock.advance(1);
  assert.equal(code(g.value), "timeout");
  await finish(t, clock);
});

test("run limit: deadlineMs still ends the job, queued or running", async () => {
  const { clock, f, t, guarded, sentMs } = await setup();
  t.submit({ source: "first" });
  await flush();
  const queued = guarded({ deadlineMs: 2_000 });
  await clock.advance(2_000);
  assert.equal(code(queued.value), "timeout");
  const late = guarded();
  await clock.advance(CEILING_MS - 400);
  f.busy()?.done();
  await flush();
  assert.equal(sentMs(), 400, "the executor was given more than the time left");
  await clock.advance(399);
  assert.equal(code(late.value), "pending");
  await clock.advance(1);
  assert.equal(code(late.value), "timeout");
  await finish(t, clock);
});

test("run limit: a job that ends in time leaves no timer that ends the next one", async () => {
  const { clock, f, t, guarded } = await setup();
  const g = guarded();
  await flush();
  f.busy()?.done({ ok: true, value: undefined } as never); // a validate answers no value
  await flush();
  assert.equal(code(g.value), "ok");
  assert.equal(clock.pending, 0, "the job left a timer");
  const next = t.submit({ source: "next", deadlineMs: 60_000 });
  await clock.advance(2 * CEILING_MS);
  assert.equal(code(next.value), "pending");
  assert.equal(f.attempts, 1);
  f.busy()?.done();
  await flush();
  assert.equal(code(next.value), "ok");
  await finish(t, clock);
});

test("run limit: runMs on Object.prototype limits no job", async () => {
  const { clock, f, t } = await setup();
  Object.defineProperty(Object.prototype, "runMs", { value: 1, configurable: true });
  try {
    const plain = t.submit({ source: "plain" });
    await clock.advance(1_000);
    assert.equal(code(plain.value), "pending");
    f.busy()?.done();
    await flush();
    assert.equal(code(plain.value), "ok");
  } finally {
    delete (Object.prototype as { runMs?: unknown }).runMs;
  }
  await finish(t, clock);
});

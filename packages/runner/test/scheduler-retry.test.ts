// R-b (Nathan, 2026-11-29, #262): a call the pool refuses during a failed-start backoff is a minted unavailable that
// carries retryAfterMs, the backoff's remaining time. The core turns it into a Retry-After header.
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeRig } from "./dispatch-helpers.ts";
import { flush } from "./scheduler-helpers.ts";

const refused = (w: { done: boolean; value?: unknown }) => {
  assert.equal(w.done, true, "the call was not answered");
  const o = w.value as {
    ok: boolean;
    error?: { code: string; minted: boolean; retryAfterMs?: unknown };
  };
  assert.equal(o.ok, false, "the call was not refused");
  return o.error as NonNullable<typeof o.error>;
};

test("scheduler: a call refused during a failed-start backoff carries the remaining time as retryAfterMs", async () => {
  const r = await makeRig();
  r.f.throwOn = () => new Error("start failed");
  r.raw({ correlationId: "r1" }); // the start throws: this call enters the first backoff, 1000 ms
  await flush();
  assert.equal(r.f.attempts, 1, "the factory was never asked to start: the test proved nothing");
  await r.clock.advance(300);
  const during = r.raw({ correlationId: "r2" });
  await flush();
  const e = refused(during);
  assert.equal(e.code, "unavailable");
  assert.equal(e.minted, true);
  assert.equal(e.retryAfterMs, 700, "the first backoff is 1000 ms, 300 of them gone");
  assert.equal(r.f.attempts, 1, "the refused call started an executor");
  // The next failed start doubles the backoff: a call 500 ms into the 2000 ms period has 1500 ms left.
  await r.clock.advance(700);
  r.raw();
  await flush();
  assert.equal(r.f.attempts, 2, "the backoff did not end and start again");
  await r.clock.advance(500);
  const second = r.raw();
  await flush();
  assert.equal(refused(second).retryAfterMs, 1500);
  await r.finish();
});

test("scheduler: the operator case, every slot lost, has no retryAfterMs", async () => {
  const r = await makeRig({ endMode: "manual" });
  const { w } = await r.call({ deadlineMs: 1000 });
  await r.clock.advance(1000);
  assert.equal(w.done, true);
  await r.clock.advance(1000); // the kill's end is not observed in a second: the slot is lost
  assert.equal(
    r.events.filter((e) => e.kind === "all-slots-lost").length,
    1,
    "the slot was not lost",
  );
  const later = r.raw({ deadlineMs: 1000 });
  await flush();
  const e = refused(later);
  assert.equal(e.code, "unavailable");
  assert.equal("retryAfterMs" in e, false, "the operator case must not invite a retry");
  await r.finish();
});

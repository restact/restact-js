// The front's side of kill-rate backoff (W7 decisions section 3.4, #317), over a fake namespace.
//
// An executor slot in backoff answers { status: "unavailable", reason: "backoff", message } to tryAdmit and admit. The front
// reads that field alone, never the text. A slot that answers it is skipped like a busy one; the queued admit goes to the
// first slot in try order that answered busy; if none did, the call is refused unavailable with the front's fixed text, nothing
// ran, and no retryAfterMs. The event is the existing start-failed kind, classification "kill-rate", security false.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WIRE_VERSION } from "../src/workerd/wireVersion.ts";
import {
  type Behaviour,
  BUSY,
  type Ev,
  errOf,
  GRANT,
  IN,
  isErr,
  mk,
  type Op,
  SRC,
} from "./workerd-front-helpers.ts";

const SECRET = "EXECUTOR-SECRET-TEXT";
const opts = () => ({ deadlineMs: 5000 });
const BACKOFF = { status: "unavailable", reason: "backoff", message: SECRET };
const failed = (events: Ev[]) => events.filter((e) => e.kind === "start-failed");
const nothingRan = (fake: { sessions: { runs: unknown[] }[] }) =>
  fake.sessions.every((s) => s.runs.length === 0);
// The slot a call tries first is random; a call that must see a given slot first is repeated on fresh drivers.
async function untilTried(slot: string, b: Behaviour, extra: Record<string, unknown>) {
  for (let i = 0; i < 60; i++) {
    const r = await mk(b, extra);
    const o = await r.driver.invoke(SRC, IN, opts());
    const first = r.fake.ops("tryAdmit")[0] as Op;
    if (first.slot === slot) return { ...r, o };
  }
  assert.fail("slot " + slot + " was never tried first");
}

test("a slot in backoff is skipped and the call runs on the next slot, with one kill-rate event", async () => {
  const { o, fake, events } = await untilTried(
    "anon:L2:0",
    { tryAdmit: (slot) => (slot === "anon:L2:0" ? BACKOFF : GRANT) },
    { slots: { anonymous: 2 } },
  );
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal(fake.sessions.length, 1);
  assert.equal(fake.sessions[0]?.slot, "anon:L2:1", "the call ran on the slot in backoff");
  assert.equal(fake.ops("admit").length, 0, "a queued admit was sent though a slot admitted");
  const e = failed(events);
  assert.equal(e.length, 1, JSON.stringify(events));
  assert.equal(e[0]?.classification, "kill-rate");
  assert.equal(e[0]?.security, false);
});

test("a backoff the front sees on the way is never reported as another classification", async () => {
  const { events } = await untilTried(
    "anon:L2:0",
    { tryAdmit: (slot) => (slot === "anon:L2:0" ? BACKOFF : GRANT) },
    { slots: { anonymous: 2 } },
  );
  assert.ok(
    failed(events).every((e) => e.classification === "kill-rate"),
    JSON.stringify(events),
  );
  assert.ok(
    events.every((e) => e.kind === "start-failed"),
    "a new event kind appeared",
  );
});

test("every slot in backoff: refused unavailable, fixed text, no queued admit, no retryAfterMs", async () => {
  const { driver, fake, events } = await mk(
    { tryAdmit: () => BACKOFF },
    { slots: { anonymous: 3 } },
  );
  const o = await driver.invoke(SRC, IN, opts());
  assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
  const err = errOf(o);
  assert.match(err.message, /backing off/);
  assert.match(err.message, /nothing ran/);
  assert.ok(!err.message.includes(SECRET), "the executor's text reached the caller");
  assert.equal("retryAfterMs" in err, false, "a retry delay was invented for a backoff");
  assert.equal(fake.ops("tryAdmit").length, 3, "one tryAdmit per slot");
  assert.equal(fake.ops("admit").length, 0, "an admit was queued against slots in backoff");
  assert.ok(nothingRan(fake));
  assert.ok(
    failed(events).every((e) => e.classification === "kill-rate"),
    JSON.stringify(events),
  );
  assert.ok(failed(events).length >= 1, "no start-failed event");
  assert.ok(!JSON.stringify(events).includes("anon:L2"), "an event names a slot");
});

test("the start slot in backoff and the next busy: the queued admit goes to the busy slot", async () => {
  const { driver, fake, events } = await mk(
    {
      tryAdmit: (slot) => (slot === "anon:L2:0" ? BACKOFF : BUSY),
      admit: () => GRANT,
    },
    { slots: { anonymous: 2 } },
  );
  const o = await driver.invoke(SRC, IN, opts());
  assert.equal(o.ok, true, JSON.stringify(o));
  const admits = fake.ops("admit");
  assert.equal(admits.length, 1);
  assert.equal(admits[0]?.slot, "anon:L2:1", "the admit queued at the slot in backoff");
  assert.equal(fake.sessions[0]?.slot, "anon:L2:1");
  assert.ok(failed(events).every((e) => e.classification === "kill-rate"));
});

test("a queued admit answered backoff is refused the same way as every slot in backoff", async () => {
  const { driver, fake } = await mk(
    { tryAdmit: () => BUSY, admit: () => BACKOFF },
    { slots: { anonymous: 2 } },
  );
  const o = await driver.invoke(SRC, IN, opts());
  assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
  const err = errOf(o);
  assert.match(err.message, /backing off/);
  assert.ok(!err.message.includes(SECRET));
  assert.equal("retryAfterMs" in err, false);
  assert.equal(fake.ops("admit").length, 1, "the refused admit was retried");
  assert.ok(nothingRan(fake));
});

test("an unavailable with no reason is refused as before, as executor-unavailable", async () => {
  const { driver, fake, events } = await mk(
    { tryAdmit: () => ({ status: "unavailable", message: SECRET }) },
    { slots: { anonymous: 1 } },
  );
  const o = await driver.invoke(SRC, IN, opts());
  assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
  assert.equal(failed(events)[0]?.classification, "executor-unavailable", JSON.stringify(events));
  assert.ok(nothingRan(fake));
});

test("the executor's text cannot name a backoff: only the reason field does", async () => {
  for (const [label, answer] of [
    ["text alone", { status: "unavailable", message: "executor backoff: backing off, kill-rate" }],
    ["another case", { status: "unavailable", reason: "BACKOFF", message: "x" }],
    ["a non-string reason", { status: "unavailable", reason: ["backoff"], message: "x" }],
    ["a nested reason", { status: "unavailable", reason: { r: "backoff" }, message: "x" }],
    ["status backoff with no unavailable", { status: "backoff" }],
  ] as const) {
    // One slot that would admit a second one: a wrong skip would show as a run on slot 1.
    const { o, fake, events } = await untilTried(
      "anon:L2:0",
      { tryAdmit: (slot) => (slot === "anon:L2:0" ? answer : GRANT) },
      { slots: { anonymous: 2 } },
    );
    assert.ok(!o.ok, label + ": the call ran past a slot that did not answer backoff");
    assert.ok(
      failed(events).every((e) => e.classification !== "kill-rate"),
      label + ": " + JSON.stringify(events),
    );
    assert.ok(nothingRan(fake), label);
  }
});

test("the wire version stays 1, and a slot in backoff is not a wire mismatch", async () => {
  assert.equal(WIRE_VERSION, 1);
  const { driver, fake, events } = await mk(
    { tryAdmit: () => BACKOFF },
    { slots: { anonymous: 1 } },
  );
  await driver.invoke(SRC, IN, opts());
  const wires = new Set(fake.ops("tryAdmit").map((o) => (o.arg as { wire?: unknown }).wire));
  assert.deepEqual([...wires], [1]);
  assert.ok(
    failed(events).every((e) => e.classification !== "wire-mismatch"),
    JSON.stringify(events),
  );
});

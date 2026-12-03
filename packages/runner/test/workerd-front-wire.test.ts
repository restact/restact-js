// W5d (#314, review finding m5): the front classifies a wire mismatch from the executor's machine field, never from its
// text. The text is untrusted: it may name the fix by accident or by design, and a classification built on it can be
// forged or lost by rewording. PROPOSED field: the executor's refusal is { status: "unavailable", reason: "wire-mismatch",
// message }. The event stays one of the existing kinds (Q9): start-failed, with classification "wire-mismatch" and the
// front's own fix text. executor-lost and protocol-breach are the only other kinds this path may use.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BUSY, type Ev, IN, isErr, mk, SRC } from "./workerd-front-helpers.ts";

const opts = () => ({ deadlineMs: 5000 });
const FIX = "deploy the front and the executor script from one @restact/runner version";
const KINDS = new Set(["start-failed", "executor-lost", "protocol-breach"]);
const started = (events: Ev[]) => events.filter((e) => e.kind === "start-failed");

test("a refusal with reason wire-mismatch is classified from the field, whatever its text says", async () => {
  for (const [label, b] of [
    [
      "tryAdmit",
      {
        tryAdmit: () => ({
          status: "unavailable",
          reason: "wire-mismatch",
          message: "no capacity",
        }),
      },
    ],
    [
      "admit",
      {
        tryAdmit: () => BUSY,
        admit: () => ({ status: "unavailable", reason: "wire-mismatch", message: "" }),
      },
    ],
  ] as const) {
    const { driver, events, fake } = await mk(b);
    const o = await driver.invoke(SRC, IN, opts());
    assert.ok(isErr(o, "unavailable"), label + ": " + JSON.stringify(o));
    assert.ok(
      fake.sessions.every((s) => s.runs.length === 0),
      label + ": a frame ran",
    );
    const e = started(events)[0];
    assert.equal(e?.classification, "wire-mismatch", label + ": " + JSON.stringify(events));
    assert.ok(e?.fix?.includes(FIX), label + ": the event must carry the front's own fix text");
    assert.equal(e?.security, false);
    assert.ok(
      events.every((x) => KINDS.has(x.kind)),
      label + ": a new event kind appeared",
    );
  }
});

test("text that names the fix, with no reason field, is not a wire mismatch", async () => {
  const { driver, events } = await mk({
    tryAdmit: () => ({ status: "unavailable", message: "x: " + FIX }),
  });
  await driver.invoke(SRC, IN, opts());
  const e = started(events)[0];
  assert.equal(e?.classification, "executor-unavailable", JSON.stringify(e));
  assert.equal(e?.fix, undefined, "the fix text was taken from the executor's message");
});

test("another reason, or a reason of another type, is not a wire mismatch", async () => {
  for (const reason of [
    "capacity",
    "WIRE-MISMATCH",
    "",
    7,
    null,
    { r: "wire-mismatch" },
    ["wire-mismatch"],
  ]) {
    const { driver, events } = await mk({
      tryAdmit: () => ({ status: "unavailable", reason, message: FIX }),
    });
    const o = await driver.invoke(SRC, IN, opts());
    assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
    const e = started(events)[0];
    assert.equal(e?.classification, "executor-unavailable", "reason " + JSON.stringify(reason));
    assert.equal(e?.fix, undefined);
  }
});

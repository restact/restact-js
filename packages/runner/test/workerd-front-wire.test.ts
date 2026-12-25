// The front classifies a wire mismatch from the executor's machine field, never from its
// text. The text is untrusted: it may name the fix by accident or by design, and a classification built on it can be
// forged or lost by rewording. The executor's refusal is { status: "unavailable", reason: "wire-mismatch",
// message }. The event stays one of the existing kinds: start-failed, with classification "wire-mismatch" and the
// front's own fix text. executor-lost and protocol-breach are the only other kinds this path may use.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BUSY, type Ev, IN, isErr, mk, okRun, SRC, until } from "./workerd-front-helpers.ts";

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

// The executor refuses one frame's bundle (#854): nothing ran, and the operator must hear of it.
const EXEC_TEXT = "EXECUTOR-BUNDLE-TEXT";
const refusedRun = (reason: unknown) => () => ({
  kind: "error",
  code: "unavailable",
  message: EXEC_TEXT,
  reason,
});

test("a run refused for its bundle is unavailable to the caller and emits start-failed", async () => {
  const { driver, events } = await mk({ run: refusedRun("bundle-refused") });
  const o = await driver.invoke(SRC, IN, { ...opts(), correlationId: "c-854" });
  assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
  // The emitter holds a repeat for a second; close() releases it, so a second event shows here.
  await driver.close();
  const seen = started(events);
  assert.equal(seen.length, 1, JSON.stringify(events));
  assert.equal(seen[0]?.dropped, 0);
  assert.equal(seen[0]?.classification, "executor-unavailable");
  assert.equal(seen[0]?.untrustedHead, EXEC_TEXT);
  assert.equal(seen[0]?.correlationId, "c-854");
  assert.ok(!JSON.stringify(o).includes(EXEC_TEXT), "the executor's text reached the caller");
  const { untrustedHead: _, ...trusted } = seen[0] as Ev;
  assert.ok(!JSON.stringify(trusted).includes(EXEC_TEXT), "executor text outside untrustedHead");
});

test("no other executor run refusal emits start-failed", async () => {
  for (const reason of [
    undefined,
    "child-start-failed",
    "queue-full",
    "BUNDLE-REFUSED",
    ["bundle-refused"],
  ]) {
    const { driver, events } = await mk({ run: refusedRun(reason) });
    const o = await driver.invoke(SRC, IN, opts());
    assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
    assert.deepEqual(started(events), [], JSON.stringify(reason));
  }
});

test("only an unavailable error that carries bundle-refused emits start-failed", async () => {
  const marked = { code: "unavailable", reason: "bundle-refused", message: EXEC_TEXT };
  for (const [label, res] of [
    ["a result", { ...okRun(), ...marked }],
    ["another code", { kind: "error", ...marked, code: "host-error" }],
  ] as const) {
    let runs = 0;
    const { driver, events } = await mk({
      run: () => {
        runs++;
        return res;
      },
    });
    await driver.invoke(SRC, IN, opts());
    await driver.close();
    assert.equal(runs, 1, label + ": the marked answer was never given");
    assert.deepEqual(started(events), [], label);
  }
});

test("a test run's record names the bundle refusal", async () => {
  const records: { cause?: unknown; refusal?: unknown }[] = [];
  const { driver } = await mk(
    { run: refusedRun("bundle-refused") },
    { diagnostics: (r: { cause?: unknown; refusal?: unknown }) => records.push(r) },
  );
  await driver.invoke(SRC, IN, opts());
  await until(() => records.length === 1, "the diagnostic record");
  assert.deepEqual(
    [records[0]?.cause, records[0]?.refusal],
    ["executor-refused", "bundle-refused"],
  );
});

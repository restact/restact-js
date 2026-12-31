import assert from "node:assert/strict";
import { test } from "node:test";
import { contractChecks, faultChecks } from "../src/contract/index.ts";

test("contract and fault failures round only the time in the diagnostic", async (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const make = () => {
    now += 12.75;
    throw new Error("setup failed");
  };

  const loop = contractChecks.find((check) => check.id === "p1-invoke-loop");
  const late = faultChecks.find((check) => check.id === "f5-late-end");
  assert.ok(loop && late);
  assert.deepEqual(await loop.run(make), {
    id: "p1-invoke-loop",
    status: "fail",
    message:
      'FAIL p1-invoke-loop: promise 1 and 2 (§limits wall clock; §composition rule 3, termination at the tree deadline): a script that loops forever ends as a timeout at its deadline; observed {"make":{"rejected":"setup failed"}} after 13 ms',
    ms: 12.75,
  });
  assert.deepEqual(await late.run(make), {
    id: "f5-late-end",
    status: "fail",
    message: `FAIL f5-late-end: promise 5 (ADR 0023 promise 5; the draft has no slot rule): a call's executor is not replaced before its end is observed; observed {"make":{"rejected":"setup failed"}} after 13 ms`,
    ms: 12.75,
  });
});

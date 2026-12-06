// ADR 0032 section 5: a request that fails step k and every later step gets step k's answer. Steps 3 and 7 to 9 are not
// the verifier's, so the table covers 1, 2, 4, 5 and 6.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem } from "./helpers.ts";
import {
  bindRef,
  deliver,
  dRig,
  isRefusal,
  MAX,
  ROUTE,
  WRONG_KEY,
} from "./webhookDelivery.helpers.ts";

type D = Parameters<typeof deliver>[1];
const FAULTS: [number, D][] = [
  [1, { length: MAX + 1 }],
  [2, { path: "a/other" }],
  [4, { headers: {} }],
  [5, { record: { acceptedBy: "mallory" } }],
  [6, { key: WRONG_KEY }],
];
const ANSWER: Record<number, [number, string, string]> = {
  1: [413, "payload-too-large", "too-large"],
  2: [403, "forbidden", "wrong-route"],
  4: [403, "signature-invalid", "missing-header"],
  5: [503, "unavailable", "owner-changed"],
  6: [403, "signature-invalid", "mismatch"],
};

describe("each step's refusal wins over every later step", () => {
  for (const [k] of FAULTS) {
    it(`a request failing steps ${k} onward gets step ${k}'s answer and audit reason`, async () => {
      const r = await dRig();
      await bindRef(r);
      const d: D = Object.assign({}, ...FAULTS.filter(([s]) => s >= k).map(([, f]) => f));
      const { out } = await deliver(r, d);
      assert.ok(isRefusal(out));
      const [status, code, reason] = ANSWER[k] as [number, string, string];
      await assertProblem(out, status, code);
      assert.deepEqual(r.audits, [{ route: ROUTE, scheme: "github", reason }]);
    });
  }

  it("the control: with no fault the same request verifies, so each fault above is what refused", async () => {
    const r = await dRig();
    await bindRef(r);
    assert.ok(!isRefusal((await deliver(r)).out));
  });

  it("the faults are independent: each alone gives its own answer", async () => {
    for (const [k, f] of FAULTS) {
      const r = await dRig();
      await bindRef(r);
      const { out } = await deliver(r, f);
      assert.ok(isRefusal(out), String(k));
      assert.equal(out.status, ANSWER[k]?.[0], String(k));
      assert.deepEqual(
        r.audits.map((a) => a.reason),
        [ANSWER[k]?.[2]],
      );
    }
  });

  it("the key is read only after every key-free step has passed", async () => {
    for (const [k, f] of FAULTS.filter(([s]) => s < 6)) {
      const r = await dRig();
      await bindRef(r);
      await deliver(r, f);
      assert.equal(r.resolves.length, 0, `step ${k}`);
    }
  });
});

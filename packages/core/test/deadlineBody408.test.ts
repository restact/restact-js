// Choice 5 (#240, the request deadline record, section 4): a body still being read at the deadline is 408 timeout, not 504. It departs from
// the maintainer's ruling and lives in its own file so that ruling can drop it whole.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DETAIL, isPending, MS, settle, trickleBody, until } from "./deadline.helpers.ts";
import { BODY_CASES } from "./deadlineBody.helpers.ts";
import { assertProblem } from "./helpers.ts";

describe("choice 5: a body that never finishes is 408 timeout", () => {
  for (const k of BODY_CASES) {
    it(`${k.name}: 408 timeout`, async (t) => {
      const s = await k.setup(t);
      const body = trickleBody();
      const p = k.send(s, body);
      assert.equal(await isPending(p), true, "waiting for the body");
      await until(() => body.waiting, "the body read");
      await s.c.advance(MS);
      const res = await settle(p);
      assert.notEqual(
        typeof res,
        "symbol",
        "the request answered at the deadline (it is still waiting)",
      );
      const b = await assertProblem(res as Response, 408, "timeout");
      // Nothing was written, so the 408 does not carry the 504's "writes may have landed" sentence.
      assert.notEqual(b.detail, DETAIL);
    });
  }
});

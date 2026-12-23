// A request body that never finishes (#240, the request deadline record, section 4): the read ends at the deadline, the source is
// cancelled and nothing is written. The status is asserted in deadlineBody408.test.ts, so these cells hold
// under 408 and under 504.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bodyTimeout } from "../src/deadline.ts";
import {
  answeredAfter,
  deployed,
  isPending,
  MS,
  optsOf,
  settle,
  streamRequest,
  trickleBody,
  until,
} from "./deadline.helpers.ts";
import { BODY_CASES, WRITES } from "./deadlineBody.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";

describe("a body that never finishes ends the request at the deadline", () => {
  for (const k of BODY_CASES) {
    it(`${k.name}: a timeout refusal, the source cancelled, no write issued`, async (t) => {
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
      const r = res as Response;
      // Whichever status the ruling picks, every body path answers it through the one function (#240).
      assert.equal(r.status, bodyTimeout().status, "the body timeout's status");
      await assertProblem(r, r.status, "timeout");
      assert.equal(body.cancelled, true, "the reader was cancelled");
      const writes = s.slow.calls
        .filter((c) => WRITES.includes(c.method))
        .map((c) => `${c.store}.${c.method}`);
      assert.deepEqual(writes, [], "no write was issued");
    });
  }

  it("a body that finishes just before the deadline gets the normal answer, and the verb ran with the live signal", async (t) => {
    const s = await deployed(t);
    const body = trickleBody();
    const p = s.r.core.fetch(
      streamRequest("POST", `${BASE}/act/k:v`, body.body, { "content-type": "text/plain" }),
      {},
      `${BASE}/act/k:v`,
    );
    await until(() => body.waiting, "the body read");
    await s.c.advance(MS - 1);
    await body.finish();
    const res = await answeredAfter(p);
    assert.equal(res.status, 200);
    const sig = optsOf(s.r.stub).signal;
    assert.ok(sig instanceof AbortSignal, "the runner call got the signal");
    // Ended by the answer, not by the deadline.
    assert.equal(
      (sig.reason as Error | undefined)?.name,
      "AbortError",
      "the signal was live until the answer",
    );
  });
});

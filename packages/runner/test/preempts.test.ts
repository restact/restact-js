// ADR 0010 section 7: the core advertises composition only for a driver that ends a running invocation at the deadline.
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeRunner } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

test("createPool().preempts is true and createRunner().preempts is false", async () => {
  const pool = await makePool();
  const runner = await makeRunner();
  try {
    assert.equal((pool as unknown as { preempts?: boolean }).preempts, true);
    assert.equal((runner as unknown as { preempts?: boolean }).preempts, false);
  } finally {
    await pool.close();
    await runner.close();
  }
});

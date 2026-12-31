// The Node pool preempts, so createCore takes it without trustedVerbs. On Deno and Bun the pool's slots are child
// processes that are killed at the deadline, so it preempts there too; that is checked on the real runtimes in the
// runner's smokes (test/smoke/pool-preempts.ts), because a faked runtime would start the wrong kind of slot.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { makeCore } from "./helpers.ts";

describe("the pool's preempts report", () => {
  it("is true on Node, and createCore takes the pool without trustedVerbs", async () => {
    const pool = await makePool();
    try {
      assert.equal((pool as unknown as { preempts?: unknown }).preempts, true);
      assert.doesNotThrow(() => makeCore({ runner: pool as never }));
    } finally {
      await pool.close();
    }
  });
});

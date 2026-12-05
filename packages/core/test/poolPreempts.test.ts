// The Node pool preempts, so createCore takes it without trustedVerbs; on Deno and Bun it cannot (#487), so it reports
// preempts: false and createCore refuses it unless every verb is the host's own (#524). The runtimes are faked by
// the globals the pool can see, so this runs on Node alone.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { makeCore } from "./helpers.ts";

type Poolish = Awaited<ReturnType<typeof makePool>>;

async function onRuntime<T>(
  rt: "node" | "deno" | "bun",
  fn: (pool: Poolish) => T | Promise<T>,
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const versions = process.versions as Record<string, unknown>;
  const had = { Deno: "Deno" in g, Bun: "Bun" in g, bun: "bun" in versions };
  if (rt === "deno") g.Deno = { version: { deno: "2.0.0" } };
  if (rt === "bun") {
    g.Bun = { version: "1.2.0" };
    Object.defineProperty(versions, "bun", { value: "1.2.0", configurable: true });
  }
  let pool: Poolish | undefined;
  try {
    pool = await makePool();
    return await fn(pool);
  } finally {
    if (!had.Deno) delete g.Deno;
    if (!had.Bun) delete g.Bun;
    if (!had.bun) delete versions.bun;
    await pool?.close();
  }
}

const preempts = (p: Poolish) => (p as unknown as { preempts?: unknown }).preempts;

describe("the pool's preempts report", () => {
  it("is true on Node, and createCore takes the pool without trustedVerbs", async () => {
    await onRuntime("node", (pool) => {
      assert.equal(preempts(pool), true);
      assert.doesNotThrow(() => makeCore({ runner: pool as never }));
    });
  });

  for (const rt of ["deno", "bun"] as const) {
    it(`is false on ${rt}, and createCore refuses it unless trustedVerbs is true`, async () => {
      await onRuntime(rt, (pool) => {
        assert.equal(preempts(pool), false);
        for (const over of [{}, { trustedVerbs: false }]) {
          assert.throws(
            () => makeCore({ runner: pool as never, ...over }),
            (e: unknown) => e instanceof TypeError && /cannot preempt/.test(e.message),
          );
        }
        assert.doesNotThrow(() => makeCore({ runner: pool as never, trustedVerbs: true }));
      });
    });
  }
});

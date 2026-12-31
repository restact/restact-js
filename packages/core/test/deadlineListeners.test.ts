// How many abort listeners one request puts on its signal (#240). Node warns (`MaxListenersExceededWarning`) past 10
// on one AbortSignal, and the tree shares one. The pool adds one per job, and once the signal has been read the core's
// `gate` one per pending asynchronous store call and the body read one that it removes before the verb runs. A tree 8
// frames deep (the composition depth limit) parks every ancestor in a pool job, so the most at once is the leaf's own
// gate plus the jobs of all 8 frames.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { after, before, describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { ObjectStore } from "../src/index.ts";
import { calls } from "./compose.helpers.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { put } from "./invoke.helpers.ts";
import { asyncStore, run } from "./object.helpers.ts";

type Pool = Awaited<ReturnType<typeof makePool>>;
const DEPTH = 8; // MAX_DEPTH in core invoke.ts: frames at depth 0 to 7
const LIMIT = 10; // Node's default max listeners per event target
const TIMING_MS = 120_000; // a loaded machine must not turn the chain into a 504

describe("abort listeners on one request's signal", () => {
  let pool: Pool;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());

  it("a chain composed to the depth limit with a store call at the leaf stays within Node's listener limit", async () => {
    // The leaf's read, and every other read, with the listener count at the moment the (async) store call is pending.
    const seen: { path: string; n: number }[] = [];
    const counting = (inner: ObjectStore): ObjectStore => ({
      ...asyncStore(inner),
      getObject: async (p, ...rest: unknown[]) => {
        const signal = (rest.at(-1) as { signal?: AbortSignal } | undefined)?.signal;
        // The core's gate attaches its listener once this call has returned its promise: look after that.
        await new Promise((r) => setImmediate(r));
        if (signal) seen.push({ path: p, n: getEventListeners(signal, "abort").length });
        return inner.getObject(p);
      },
    });
    const warnings: string[] = [];
    const onWarning = (w: Error) => {
      if (w.name === "MaxListenersExceededWarning") warnings.push(w.message);
    };
    process.on("warning", onWarning);
    try {
      const r = rig({ runner: pool as never, objects: counting, requestTimeoutMs: TIMING_MS });
      await seed(r.inner, "/a/b", { policy: { read: ["public"] }, members: { s: "leaf" } });
      const route = (i: number) => (i === DEPTH - 1 ? "a/b:v" : `m/c${i}:v`);
      for (let i = DEPTH - 1; i >= 0; i--) {
        const last = i === DEPTH - 1;
        await put(r, route(i), {
          src: verb(last ? "return obj.get('s')" : `return compose('${route(i + 1)}', '')`),
          // Each frame's own wall (2 s by default) spans the cold worker starts of the frames below it.
          query: [last ? "" : calls(route(i + 1)), "wall_ms=30000"].filter(Boolean).join("&"),
        });
      }
      seen.length = 0;
      const out = await run(r, route(0));
      assert.equal(out.status, 200, `the chain ran to its leaf: ${JSON.stringify(out)}`);
      assert.ok(
        seen.some((s) => s.path.replace(/^\//, "") === "a/b"),
        `the store saw the leaf's read (saw ${JSON.stringify(seen)})`,
      );
      const most = Math.max(...seen.map((s) => s.n));
      // 9 on this branch: the 8 frames' pool jobs and the leaf's gate. One more listener per frame would pass 10.
      assert.ok(
        most <= LIMIT,
        `${most} abort listeners at once on one request's signal (limit ${LIMIT})`,
      );
      // Let any warning Node emits for this signal surface before the assertion.
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(warnings, [], "Node warned about too many listeners");
    } finally {
      process.off("warning", onWarning);
    }
  });
});

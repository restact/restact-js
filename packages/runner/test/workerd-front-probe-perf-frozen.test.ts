// W5c (W5 decisions section 7, ruling 28, #319): frozen means both clocks are unchanged: one that advances is enough to say the clock moves.
// performance.now is frozen here and Date.now is real. One process per file, since the probe is memoized per isolate.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { FakeRpcTarget, fakeNamespace, loadFront } from "./workerd-front-helpers.ts";

const ADVANCED =
  "the clock advanced during 5 ms of synchronous work, so nothing here ends a loop (self-hosted workerd or wrangler dev); for untrusted verbs use createExternalDriver from @restact/runner/workerd/external, or run this driver on hosted Cloudflare";
const base = () => ({
  executor: fakeNamespace().ns,
  RpcTarget: FakeRpcTarget,
  waitUntil: () => {},
  uncontained: true,
  budget: false,
});

test("a frozen performance.now with a live Date.now is not frozen", async () => {
  let perfReads = 0;
  const perf = mock.method(globalThis.performance, "now", () => {
    perfReads++;
    return 1000;
  });
  try {
    const create = await loadFront();
    const d = create(base());
    // The intercept fired: the probe read the frozen clock.
    assert.ok(perfReads > 0, "the probe never read performance.now");
    assert.equal(d.preempts, false);
    assert.equal(d.preemptsReason, ADVANCED);
  } finally {
    perf.mock.restore();
  }
});

// #843: at module scope workerd's Date.now() reads 0, a second signal that does not rest on random values being refused.
// One process per file: the probe is memoized per isolate.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { FakeRpcTarget, fakeNamespace, loadFront, TENANT_KEY } from "./workerd-front-helpers.ts";

const SCOPE =
  "createWorkerdDriver: build the driver inside a request handler, not at module scope: the clock stands still there, so the driver cannot tell whether a loop can be ended.";
const ADVANCED =
  "the clock advanced during 5 ms of synchronous work, so nothing here ends a loop (self-hosted workerd or wrangler dev); for untrusted verbs use createExternalDriver from @restact/runner/workerd/external, or run this driver on hosted Cloudflare";
const base = () => ({
  executor: fakeNamespace().ns,
  RpcTarget: FakeRpcTarget,
  waitUntil: () => {},
  uncontained: true,
  budget: false,
});
const optionSets = () => [
  base(),
  { ...base(), uncontained: false, externallyContained: true, tenantKey: TENANT_KEY },
];
const refusal = (e: unknown) => e instanceof TypeError && e.message === SCOPE;

test("Date.now() of 0 or less is a TypeError though random values work, and nothing is cached", async () => {
  const create = await loadFront();
  for (const at of [0, -1]) {
    const perf = mock.method(globalThis.performance, "now", () => 0);
    const date = mock.method(Date, "now", () => at);
    try {
      for (const o of optionSets()) assert.throws(() => create(o), refusal, `Date.now() of ${at}`);
      assert.ok(date.mock.callCount() > 0, "Date.now was never read");
    } finally {
      perf.mock.restore();
      date.mock.restore();
    }
  }
  const d = create(base());
  assert.equal(d.preempts, false);
  assert.equal(d.preemptsReason, ADVANCED);
});

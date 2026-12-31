// #843: workerd refuses random values outside a request, where its clock also stands still, so the probe would call a
// local workerd preempting. One process per file: the probe is memoized per isolate.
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

test("a platform that refuses random values gets a TypeError, and nothing is cached", async () => {
  const create = await loadFront();
  // As at module scope: no random values, and clocks that stand still at a plausible time.
  const random = mock.method(globalThis.crypto, "getRandomValues", () => {
    throw new Error("Disallowed operation called within global scope.");
  });
  const perf = mock.method(globalThis.performance, "now", () => 1000);
  const date = mock.method(Date, "now", () => 1_700_000_000_000);
  try {
    for (const o of optionSets()) assert.throws(() => create(o), refusal);
    assert.ok(random.mock.callCount() > 0, "getRandomValues was never asked");
  } finally {
    random.mock.restore();
    perf.mock.restore();
    date.mock.restore();
  }
  // A frozen answer kept from the refused build would show here as preempts true.
  const d = create(base());
  assert.equal(d.preempts, false);
  assert.equal(d.preemptsReason, ADVANCED);
});

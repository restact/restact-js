// W5c (W5 decisions section 7, ruling 28, #319): on Node the clock advances during the probe, so the driver reports why it cannot end a loop.
// One process per file: the probe is memoized per isolate, so this file is the only one that probes the real clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeRpcTarget, fakeNamespace, loadFront, TENANT_KEY } from "./workerd-front-helpers.ts";

const ADVANCED =
  "the clock advanced during 5 ms of synchronous work, so nothing here ends a loop (self-hosted workerd or wrangler dev, #319); run untrusted verbs on hosted Cloudflare or the Node process executor";
const base = () => ({
  executor: fakeNamespace().ns,
  RpcTarget: FakeRpcTarget,
  uncontained: true,
  budget: false,
});

test("a real clock advances during the probe: preempts is false with the advanced-clock reason", async () => {
  const create = await loadFront();
  const d = create(base());
  assert.equal(d.preempts, false);
  assert.equal(d.preemptsReason, ADVANCED);
});

test("the reason is the same for a hosted-platform statement: the clock decides, not the option", async () => {
  const create = await loadFront();
  const d = create({
    ...base(),
    uncontained: false,
    externallyContained: true,
    tenantKey: TENANT_KEY,
  });
  assert.equal(d.preempts, false);
  assert.equal(d.preemptsReason, ADVANCED);
});

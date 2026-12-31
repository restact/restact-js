// W5c (W5 decisions section 7, ruling 28, #319): on Node the clock advances during the probe, so the driver reports why it cannot end a loop.
// One process per file: the probe is memoized per isolate, so this file is the only one that probes the real clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeRpcTarget, fakeNamespace, loadFront, TENANT_KEY } from "./workerd-front-helpers.ts";

const ADVANCED =
  "the clock advanced during 5 ms of synchronous work, so nothing here ends a loop (self-hosted workerd or wrangler dev); for untrusted verbs use createExternalDriver from @restact/runner/workerd/external, or run this driver on hosted Cloudflare";
const base = () => ({
  executor: fakeNamespace().ns,
  RpcTarget: FakeRpcTarget,
  waitUntil: () => {},
  uncontained: true,
  budget: false,
});

test("a real clock advances during the probe: preempts is false with the advanced-clock reason", async () => {
  const create = await loadFront();
  const d = create(base());
  assert.equal(d.preempts, false);
  assert.equal(d.preemptsReason, ADVANCED);
});

// The open gate must leave the clock as the only judge: a caller's say-so is not evidence that a loop can be ended.
test("on an advancing clock no option forces preempts true or removes the reason", async () => {
  const create = await loadFront();
  for (const extra of [
    { preempts: true },
    { preemptsReason: undefined },
    { gateOpen: true },
    { GATE_OPEN: true },
    { assumePreempts: true },
    { clockFrozen: true },
    { frozen: true },
    { freshIsolatePerCall: true },
    { uncontained: false, externallyContained: true, tenantKey: TENANT_KEY, preempts: true },
  ]) {
    const d = create({ ...base(), ...extra });
    assert.equal(d.preempts, false, JSON.stringify(extra));
    assert.equal(d.preemptsReason, ADVANCED, JSON.stringify(extra));
  }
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

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  FakeRpcTarget,
  fakeNamespace,
  levels,
  loadFront,
  NAMES,
  TENANT,
} from "./workerd-front-helpers.ts";

// The probe runs at the first driver and is memoized per isolate, so the frozen clock is installed before it.
test("the probe saw a frozen clock: anonymous stays L1 whatever the options say; identified tenants are unchanged", async () => {
  let reads = 0;
  const perf = mock.method(globalThis.performance, "now", () => {
    reads++;
    return 1000;
  });
  const date = mock.method(Date, "now", () => {
    reads++;
    return 1_700_000_000_000;
  });
  try {
    const create = await loadFront();
    create({
      executor: fakeNamespace().ns,
      RpcTarget: FakeRpcTarget,
      waitUntil: () => {},
      uncontained: true,
      budget: false,
    });
    // The intercept fired: a probe that never read the clock would leave the mocks unused.
    assert.ok(reads > 0, "the probe read no clock");
  } finally {
    perf.mock.restore();
    date.mock.restore();
  }
  for (const extra of [{}, { freshIsolatePerCall: true }]) {
    const r = await levels(extra);
    assert.deepEqual(r.levels, ["L1"], JSON.stringify(extra));
    assert.deepEqual(r.slots, NAMES("anon", "L1", 4), JSON.stringify(extra));
  }
  const a = await levels({}, TENANT);
  assert.deepEqual(a.levels, ["L2"]);
  assert.deepEqual(a.slots, NAMES(TENANT, "L2", 2));
  const b = await levels({ freshIsolatePerCall: true }, TENANT);
  assert.deepEqual(b.levels, ["L1"]);
  assert.deepEqual(b.slots, NAMES(TENANT, "L1", 2));
});

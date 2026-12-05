import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  type AdmitArg,
  FakeRpcTarget,
  fakeNamespace,
  IN,
  loadFront,
  mk,
  SRC,
  TENANT,
} from "./workerd-front-helpers.ts";

const opts = (o: Record<string, unknown> = {}) => ({ deadlineMs: 5000, ...o });
const NAMES = (tenant: string, level: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${tenant}:${level}:${i}`);

// One call per slot is not enough to see every start slot, so many calls; the slot a call lands on is random.
async function levels(extra: Record<string, unknown>, tenant?: string) {
  const { driver, fake } = await mk({}, extra);
  for (let i = 0; i < 80; i++) {
    const o = await driver.invoke(
      SRC,
      IN,
      opts(tenant ? { tree: { token: "t" + i, tenant } } : {}),
    );
    assert.equal(o.ok, true, JSON.stringify(o));
  }
  const admits = fake.ops("tryAdmit");
  assert.ok(admits.length > 0, "no tryAdmit reached the namespace");
  return {
    slots: [...new Set(admits.map((t) => t.slot))].sort(),
    levels: [...new Set(admits.map((t) => (t.arg as AdmitArg).level))],
  };
}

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

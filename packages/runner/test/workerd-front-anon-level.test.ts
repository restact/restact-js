import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  type AdmitArg,
  FakeRpcTarget,
  fakeNamespace,
  IN,
  levels,
  loadFront,
  mk,
  NAMES,
  opts,
  SRC,
  TENANT,
  withTree,
} from "./workerd-front-helpers.ts";

// The real clock advances during the probe, so this process is the advanced-clock case (local workerd, wrangler dev, Node).
// The probe is memoized per isolate, so the frozen clock has its own file.
test("the probe saw the clock advance: every anonymous call is admitted at L2, with or without freshIsolatePerCall", async () => {
  for (const extra of [{}, { freshIsolatePerCall: true }]) {
    const r = await levels(extra);
    assert.deepEqual(r.levels, ["L2"], JSON.stringify(extra) + ": the level sent to the executor");
    assert.deepEqual(r.slots, NAMES("anon", "L2", 4), JSON.stringify(extra));
  }
});

test("anonymous calls carry L2 to the executor even under freshIsolatePerCall", async () => {
  const { driver, fake } = await mk({}, { freshIsolatePerCall: true });
  assert.equal((await driver.invoke(SRC, IN, opts())).ok, true);
  const sent = fake.ops("tryAdmit").map((t) => (t.arg as AdmitArg).level);
  assert.ok(sent.length > 0, "no tryAdmit reached the namespace");
  assert.ok(
    sent.every((l) => l === "L2"),
    sent.join(","),
  );
});

// L1 retires the isolate, which ends a local workerd, so no tenant reaches L1 on an advancing clock (#483, #314).
test("identified tenants stay at L2 on an advancing clock, with or without freshIsolatePerCall", async () => {
  const a = await levels({}, TENANT);
  assert.deepEqual(a.levels, ["L2"]);
  assert.deepEqual(a.slots, NAMES(TENANT, "L2", 2));
  const b = await levels({ freshIsolatePerCall: true }, TENANT);
  assert.deepEqual(b.levels, ["L2"]);
  assert.deepEqual(b.slots, NAMES(TENANT, "L2", 2));
});

test("the probe is read once per isolate: a second driver does not move the level", async () => {
  await mk(); // runs the probe on the advancing clock before the mocks go in
  const create = await loadFront();
  const p = mock.method(globalThis.performance, "now", () => 1000); // would read frozen if probed again
  const d = mock.method(Date, "now", () => 1_700_000_000_000);
  try {
    const fake = fakeNamespace();
    const driver = withTree(
      create({
        executor: fake.ns,
        RpcTarget: FakeRpcTarget,
        waitUntil: () => {},
        uncontained: true,
        budget: false,
      }),
    );
    assert.equal((await driver.invoke(SRC, IN, opts())).ok, true);
    const first = fake.ops("tryAdmit")[0];
    assert.ok(first, "no tryAdmit reached the namespace");
    assert.equal((first.arg as AdmitArg).level, "L2");
  } finally {
    p.mock.restore();
    d.mock.restore();
  }
});

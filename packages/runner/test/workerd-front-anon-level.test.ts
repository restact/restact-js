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

// The real clock advances during the probe, so this process is the advanced-clock case (local workerd, wrangler dev, Node).
// The probe is memoized per isolate, so the frozen clock has its own file.
test("the probe saw the clock advance: every anonymous call is admitted at L2, with or without freshIsolatePerCall", async () => {
  for (const extra of [{}, { freshIsolatePerCall: true }]) {
    const r = await levels(extra);
    assert.deepEqual(r.levels, ["L2"], JSON.stringify(extra) + ": the level sent to the executor");
    assert.deepEqual(r.slots, NAMES("anon", "L2", 4), JSON.stringify(extra));
  }
});

test("anonymous L2 slots never get a retire: the executor is told L2, which is the level that builds no retire hook", async () => {
  // durable.ts builds retire only for level L1; a call that carried L1 would end a local workerd.
  const { driver, fake } = await mk({}, { freshIsolatePerCall: true });
  assert.equal((await driver.invoke(SRC, IN, opts())).ok, true);
  const sent = fake.ops("tryAdmit").map((t) => (t.arg as AdmitArg).level);
  assert.ok(sent.length > 0, "no tryAdmit reached the namespace");
  assert.ok(
    sent.every((l) => l === "L2"),
    sent.join(","),
  );
});

test("identified tenants are unchanged on an advancing clock: L2, or L1 under freshIsolatePerCall", async () => {
  const a = await levels({}, TENANT);
  assert.deepEqual(a.levels, ["L2"]);
  assert.deepEqual(a.slots, NAMES(TENANT, "L2", 2));
  const b = await levels({ freshIsolatePerCall: true }, TENANT);
  assert.deepEqual(b.levels, ["L1"]);
  assert.deepEqual(b.slots, NAMES(TENANT, "L1", 2));
});

test("the probe is read once per isolate: a second driver does not move the level", async () => {
  const create = await loadFront();
  const p = mock.method(globalThis.performance, "now", () => 1000); // would read frozen if probed again
  const d = mock.method(Date, "now", () => 1_700_000_000_000);
  try {
    const fake = fakeNamespace();
    const driver = create({
      executor: fake.ns,
      RpcTarget: FakeRpcTarget,
      uncontained: true,
      budget: false,
    });
    assert.equal((await driver.invoke(SRC, IN, opts())).ok, true);
    const first = fake.ops("tryAdmit")[0];
    assert.ok(first, "no tryAdmit reached the namespace");
    assert.equal((first.arg as AdmitArg).level, "L2");
  } finally {
    p.mock.restore();
    d.mock.restore();
  }
});

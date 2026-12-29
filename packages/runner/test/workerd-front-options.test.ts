// W5c (ADR 0026 sections 9 and 11; W5 decisions sections 1 and 7, #314): the options of createWorkerdDriver, its refusals,
// the flags the core reads, and the clock probe. Construction is synchronous and does no I/O.
//
// The probe runs once per isolate and is memoized, so the frozen-clock case is first in this file: it installs the
// frozen clock before the module is imported and before any driver is built. The cases with a real clock are in
// workerd-front-probe-advanced.test.ts and workerd-front-probe-perf-frozen.test.ts, one process each.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { inspect } from "node:util";
import {
  type Create,
  FakeRpcTarget,
  fakeBudgetNamespace,
  fakeNamespace,
  loadFront,
  TENANT_KEY,
} from "./workerd-front-helpers.ts";

const NEITHER =
  "createWorkerdDriver: set externallyContained: true on Cloudflare's hosted platform. On self-hosted workerd it asserts only that your sandbox keeps an escape off the machine, and never keeps callers in this process apart; untrusted verbs there belong on createExternalDriver from @restact/runner/workerd/external, and trusted code sets uncontained: true.";
const BOTH =
  "createWorkerdDriver: set externallyContained or uncontained, not both: on Cloudflare's hosted platform drop uncontained; for trusted code drop externallyContained.";
const NO_BUDGET =
  "createWorkerdDriver: set budget: { childSecondsPerDay, namespace } to cap a day's child time, or budget: false to run without the breaker.";

const base = () => ({
  executor: fakeNamespace().ns,
  RpcTarget: FakeRpcTarget,
  waitUntil: () => {},
  uncontained: true,
  budget: false,
});
// The budget namespace a valid option set carries: the BUDGET binding, a Durable Object namespace.
const BUDGET_NS = fakeBudgetNamespace().ns;
const without = (k: string) => {
  const o: Record<string, unknown> = base();
  delete o[k];
  return o;
};

// ADR 0026 section 11 (ruling 25): the hosted job has passed, so a frozen clock and a containment statement are enough.
const reports = (d: { preempts?: boolean; preemptsReason?: string }, what: string) => {
  assert.equal(d.preempts, true, what);
  assert.equal(d.preemptsReason, undefined, what);
};
const hosted = () => ({
  ...base(),
  uncontained: false,
  externallyContained: true,
  tenantKey: TENANT_KEY,
});

test("a frozen clock reports preempts true with no reason, probed once per isolate", async () => {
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
    const d1 = create(hosted());
    // The intercept fired: a probe that never read the clock would leave both mocks unused.
    assert.ok(
      reads > 0 && perf.mock.callCount() > 0 && date.mock.callCount() > 0,
      "the probe read no clock",
    );
    reports(d1, "externallyContained");
    const afterFirst = reads;
    reports(create(base()), "uncontained");
    assert.equal(reads, afterFirst, "a second driver in the isolate probed again");
  } finally {
    perf.mock.restore();
    date.mock.restore();
  }
});

test("on a frozen clock no option turns preempts off or leaves a reason", async () => {
  const create = await loadFront();
  for (const extra of [
    { preempts: false },
    { preemptsReason: "injected" },
    { gateOpen: false },
    { GATE_OPEN: false },
    { assumePreempts: false },
    { clockFrozen: false },
    { freshIsolatePerCall: true },
    { slots: { identified: 1, anonymous: 1 } },
    { maxTicks: 1, wasmMaxMemoryBytes: 8 * 1024 * 1024 },
    { budget: { childSecondsPerDay: 1, namespace: BUDGET_NS } },
  ]) {
    for (const o of [base(), hosted()]) reports(create({ ...o, ...extra }), JSON.stringify(extra));
  }
});

test("neither containment statement is a TypeError with the hosted-platform text", async () => {
  const create = await loadFront();
  for (const o of [
    without("uncontained"),
    { ...base(), uncontained: false },
    { ...base(), uncontained: false, externallyContained: false },
  ]) {
    assert.throws(
      () => create(o),
      (e: unknown) => e instanceof TypeError && e.message === NEITHER,
    );
  }
});

test("both containment statements is a TypeError naming both", async () => {
  const create = await loadFront();
  assert.throws(
    () => create({ ...base(), externallyContained: true, uncontained: true }),
    (e: unknown) => e instanceof TypeError && e.message === BOTH,
  );
});

test("no budget is a TypeError that offers budget: false", async () => {
  const create = await loadFront();
  assert.throws(
    () => create(without("budget")),
    (e: unknown) => e instanceof TypeError && e.message === NO_BUDGET,
  );
});

// The decisions fix three texts; the rest is a refusal that names the option, so a fix is findable.
const BAD: [string, Record<string, unknown>][] = [
  ["externallyContained", { uncontained: false, externallyContained: "true" }],
  ["externallyContained", { uncontained: false, externallyContained: 1 }],
  ["uncontained", { uncontained: "yes" }],
  ["executor", { executor: undefined }],
  ["executor", { executor: null }],
  ["RpcTarget", { RpcTarget: undefined }],
  ["RpcTarget", { RpcTarget: {} }],
  ["waitUntil", { waitUntil: undefined }],
  ["waitUntil", { waitUntil: {} }],
  ["budget", { budget: null }],
  ["budget", { budget: true }],
  ["budget", { budget: {} }],
  ["budget", { budget: { childSecondsPerDay: 0 } }],
  ["budget", { budget: { childSecondsPerDay: -5 } }],
  ["budget", { budget: { childSecondsPerDay: Number.POSITIVE_INFINITY } }],
  ["budget", { budget: { childSecondsPerDay: Number.NaN } }],
  ["budget", { budget: { childSecondsPerDay: "3600" } }],
  // ADR 0026 section 10 (#317): the figure needs the namespace that counts it, and a whole number of seconds.
  ["budget.namespace", { budget: { childSecondsPerDay: 3600 } }],
  ["budget.namespace", { budget: { childSecondsPerDay: 3600, namespace: undefined } }],
  ["budget.namespace", { budget: { childSecondsPerDay: 3600, namespace: null } }],
  ["budget.namespace", { budget: { childSecondsPerDay: 3600, namespace: "BUDGET" } }],
  ["budget.namespace", { budget: { childSecondsPerDay: 3600, namespace: {} } }],
  [
    "budget.namespace",
    { budget: { childSecondsPerDay: 3600, namespace: { idFromName: BUDGET_NS.idFromName } } },
  ],
  ["budget.namespace", { budget: { childSecondsPerDay: 3600, namespace: { get: BUDGET_NS.get } } }],
  ["childSecondsPerDay", { budget: { childSecondsPerDay: 1.5, namespace: BUDGET_NS } }],
  ["childSecondsPerDay", { budget: { childSecondsPerDay: 0, namespace: BUDGET_NS } }],
  ["childSecondsPerDay", { budget: { childSecondsPerDay: -1, namespace: BUDGET_NS } }],
  ["childSecondsPerDay", { budget: { childSecondsPerDay: 2 ** 31, namespace: BUDGET_NS } }],
  [
    "childSecondsPerDay",
    { budget: { childSecondsPerDay: Number.MAX_SAFE_INTEGER, namespace: BUDGET_NS } },
  ],
  ["childSecondsPerDay", { budget: { childSecondsPerDay: Number.NaN, namespace: BUDGET_NS } }],
  ["slots", { slots: 4 }],
  ["slots", { slots: { identified: 0 } }],
  ["slots", { slots: { identified: 17 } }],
  ["slots", { slots: { anonymous: 0 } }],
  ["slots", { slots: { anonymous: 17 } }],
  ["slots", { slots: { identified: 1.5 } }],
  ["slots", { slots: { anonymous: "4" } }],
  ["freshIsolatePerCall", { freshIsolatePerCall: "yes" }],
  ["maxTicks", { maxTicks: 0 }],
  ["maxTicks", { maxTicks: 1.5 }],
  ["wasmMaxMemoryBytes", { wasmMaxMemoryBytes: 10 }],
  ["wasmMaxMemoryBytes", { wasmMaxMemoryBytes: 2 ** 40 }],
];
for (const [name, patch] of BAD) {
  test(`a bad ${name} refuses at construction: ${inspect(patch)}`, async () => {
    const create = await loadFront();
    // The two numeric limits refuse with a RangeError; every other option is a TypeError.
    const expected = name === "maxTicks" || name === "wasmMaxMemoryBytes" ? RangeError : TypeError;
    assert.throws(
      () => create({ ...base(), ...patch }),
      (e: unknown) => e instanceof expected && e.message.includes(name),
    );
  });
}

test("valid option sets construct synchronously and touch the namespace not at all", async () => {
  const create: Create = await loadFront();
  const bud = fakeBudgetNamespace();
  const sets: Record<string, unknown>[] = [
    {},
    { uncontained: false, externallyContained: true, tenantKey: TENANT_KEY },
    { budget: { childSecondsPerDay: 3600, namespace: bud.ns } },
    { budget: { childSecondsPerDay: 1, namespace: bud.ns } },
    { budget: { childSecondsPerDay: 2 ** 31 - 1, namespace: bud.ns } },
    { slots: { identified: 1, anonymous: 16 } },
    { slots: { identified: 16, anonymous: 1 } },
    { slots: { identified: 3 } },
    { freshIsolatePerCall: true },
    { maxTicks: 10_000, wasmMaxMemoryBytes: 8 * 1024 * 1024, onEvent: () => {} },
  ];
  for (const s of sets) {
    const fake = fakeNamespace();
    const d = create({ ...base(), executor: fake.ns, ...s });
    assert.ok(!(d instanceof Promise), JSON.stringify(s));
    assert.deepEqual(fake.log, [], `construction reached the namespace: ${JSON.stringify(s)}`);
    assert.deepEqual(
      bud.log,
      [],
      `construction reached the budget namespace: ${JSON.stringify(s)}`,
    );
  }
});

test("the driver advertises what the core reads (section 1)", async () => {
  const d = (await loadFront())(base());
  assert.equal(d.asyncImports, true);
  assert.equal(d.httpFrames, true);
  assert.equal(d.heapCap, true);
  // ADR 0026 section 6: top level beside preempts, since invoke.ts reads ctx.runner.preempts.
  assert.equal(d.fuelClamp, true);
  assert.equal(d.memoryLimitBytes, undefined);
  assert.equal(typeof d.validate, "function");
  assert.equal(typeof d.invoke, "function");
  assert.equal(typeof d.close, "function");
  assert.ok(d.wasmVerbs);
  assert.equal(typeof d.wasmVerbs.compile, "function");
  assert.equal(typeof d.wasmVerbs.invoke, "function");
  // The core types the pin as a string (WasmVerbDriver.pin) and the Node pool reports the pinned pair's sha256.
  assert.match(String(d.wasmVerbs.pin), /^[0-9a-f]{64}$/);
  assert.equal(typeof d.wasmVerbs.pin, "string");
  assert.ok(
    Number.isSafeInteger(d.wasmVerbs.maxComponentBytes) && d.wasmVerbs.maxComponentBytes > 0,
  );
  assert.ok(Number.isSafeInteger(d.wasmVerbs.maxMemoryBytes) && d.wasmVerbs.maxMemoryBytes > 0);
  assert.equal(d.preempts, true);
  assert.equal(d.preemptsReason, undefined);
});

test("wasmMaxMemoryBytes sets the memory ceiling the driver reports", async () => {
  const d = (await loadFront())({ ...base(), wasmMaxMemoryBytes: 8 * 1024 * 1024 });
  assert.equal(d.wasmVerbs.maxMemoryBytes, 8 * 1024 * 1024);
});

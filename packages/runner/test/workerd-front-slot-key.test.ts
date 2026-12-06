// W6a (#314): keyed slot names, the tenantKey option, and where validate and compile are admitted. The clock is frozen
// for the first test, as in workerd-front-anon-level-frozen.test.ts: the probe is memoized per process, and a frozen
// clock is the hosted case, where L1 is allowed. The advancing-clock case is in workerd-front-tree.test.ts.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  type AdmitArg,
  BUSY,
  type Create,
  deferred,
  FakeRpcTarget,
  fakeNamespace,
  GRANT,
  IN,
  isErr,
  loadFront,
  mk,
  opts,
  SRC,
  slotPrefix,
  slotsSeen,
  TENANT,
  TENANT_KEY,
  until,
} from "./workerd-front-helpers.ts";

type Driver = Awaited<ReturnType<typeof mk>>["driver"];
type Done = { ok: boolean };

const OTHER = "cd34".repeat(4);
const NEITHER =
  "createWorkerdDriver: set externallyContained: true on Cloudflare's hosted platform. On self-hosted workerd it asserts only that your sandbox keeps an escape off the machine, and never keeps callers in this process apart; untrusted verbs belong on the Node process executor, and trusted code sets uncontained: true.";
const BOTH =
  "createWorkerdDriver: set externallyContained or uncontained, not both: on Cloudflare's hosted platform drop uncontained; for trusted code drop externallyContained.";

test("the probe saw a frozen clock", async () => {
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
    // The intercept fired: a probe that never read the clock would leave this at zero.
    assert.ok(reads > 0, "the probe read no clock");
  } finally {
    perf.mock.restore();
    date.mock.restore();
  }
});

// Many calls, since the first slot of each is random; the sorted set of names the front put on the wire.
async function names(
  extra: Record<string, unknown>,
  call: (d: Driver, i: number) => Promise<unknown>,
  n = 80,
  check = true,
) {
  const rig = await mk({}, extra);
  for (let i = 0; i < n; i++) {
    const o = (await call(rig.driver, i)) as Done;
    // A compile reply needs a real artifact the fakes do not build; its admission is what these tests read.
    if (check) assert.equal(o.ok, true, JSON.stringify(o));
  }
  return { ...rig, seen: slotsSeen(rig.fake) };
}
const invokeAs = (tenant?: string) => (d: Driver, i: number) =>
  d.invoke(SRC, IN, opts(tenant === undefined ? {} : { tree: { token: "tok-" + i, tenant } }));
const want = (prefix: string, level: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${prefix}:${level}:${i}`).sort();

// ---- T-a9 ----

test("an identified tenant's slots are keyed names at L2 that equal the HMAC; nothing sent carries the tenant, token or anon", async () => {
  const { fake, seen } = await names({ tenantKey: TENANT_KEY }, invokeAs(TENANT));
  const prefix = await slotPrefix(TENANT_KEY, TENANT);
  assert.deepEqual(seen, want(prefix, "L2", 2));
  for (const s of seen) assert.match(s, /^[0-9a-f]{32}:L2:[0-9]+$/);
  const wire = JSON.stringify(fake.log.map((o) => [o.op, o.slot, o.arg]));
  for (const secret of [TENANT, "tok-", "anon"])
    assert.ok(!wire.includes(secret), `the wire carries "${secret}"`);
  for (const a of fake.ops("tryAdmit")) assert.equal((a.arg as AdmitArg).level, "L2");
});

test("the anonymous bucket is keyed too, at L1, below slots.anonymous, for no tree, anon and a token alone", async () => {
  const prefix = await slotPrefix(TENANT_KEY, "anon");
  const calls: [string, (d: Driver, i: number) => Promise<unknown>][] = [
    ["no tree", invokeAs()],
    ["anon", invokeAs("anon")],
    ["token only", (d, i) => d.invoke(SRC, IN, opts({ tree: { token: "tok-" + i } }))],
  ];
  for (const [what, call] of calls) {
    const { seen, fake } = await names({ tenantKey: TENANT_KEY }, call);
    assert.deepEqual(seen, want(prefix, "L1", 4), what);
    assert.ok(!JSON.stringify(fake.log).includes("anon"), what + ": the wire carries anon");
  }
});

test("slots.identified and slots.anonymous still bound the keyed indices", async () => {
  const slots = { identified: 3, anonymous: 5 };
  const a = await names({ tenantKey: TENANT_KEY, slots }, invokeAs(TENANT));
  assert.deepEqual(a.seen, want(await slotPrefix(TENANT_KEY, TENANT), "L2", 3));
  const b = await names({ tenantKey: TENANT_KEY, slots }, invokeAs());
  assert.deepEqual(b.seen, want(await slotPrefix(TENANT_KEY, "anon"), "L1", 5));
});

test("externallyContained with a key names slots the same way", async () => {
  const { seen } = await names({ uncontained: false, externallyContained: true }, invokeAs(TENANT));
  assert.deepEqual(seen, want(await slotPrefix(TENANT_KEY, TENANT), "L2", 2));
});

// ---- T-a10 ----

test("two drivers with one key name the same slots; other keys name disjoint ones; a string and its bytes are one key", async () => {
  const a = await names({ tenantKey: TENANT_KEY }, invokeAs(TENANT));
  const b = await names({ tenantKey: TENANT_KEY }, invokeAs(TENANT));
  assert.deepEqual(a.seen, b.seen);
  const bytes = await names({ tenantKey: new TextEncoder().encode(TENANT_KEY) }, invokeAs(TENANT));
  assert.deepEqual(bytes.seen, a.seen);
  const otherKey = "z9".repeat(16);
  const other = await names({ tenantKey: otherKey }, invokeAs(TENANT));
  assert.equal(other.seen.length, 2);
  assert.deepEqual(
    other.seen.filter((s) => a.seen.includes(s)),
    [],
  );
  assert.deepEqual(other.seen, want(await slotPrefix(otherKey, TENANT), "L2", 2));
});

test("two tenants under one key never share a slot name", async () => {
  const a = await names({ tenantKey: TENANT_KEY }, invokeAs(TENANT));
  const b = await names({ tenantKey: TENANT_KEY }, invokeAs(OTHER));
  const c = await names({ tenantKey: TENANT_KEY }, invokeAs());
  const all = [...a.seen, ...b.seen, ...c.seen];
  assert.equal(new Set(all).size, all.length);
});

// ---- T-a11 ----

const base = () => ({
  executor: fakeNamespace().ns,
  RpcTarget: FakeRpcTarget,
  budget: false,
});
const refuses = (create: Create, o: Record<string, unknown>, what: string) =>
  assert.throws(
    () => create({ ...base(), ...o }),
    (e: unknown) => e instanceof TypeError && e.message.includes("tenantKey"),
    what,
  );

test("externallyContained needs a tenantKey of a string or Uint8Array of at least 32 bytes", async () => {
  const create = await loadFront();
  const hosted = { uncontained: false, externallyContained: true };
  refuses(create, hosted, "no key");
  refuses(create, { ...hosted, tenantKey: undefined }, "undefined key");
  refuses(create, { ...hosted, tenantKey: "k".repeat(31) }, "31-byte string");
  refuses(create, { ...hosted, tenantKey: new Uint8Array(31) }, "31-byte Uint8Array");
  refuses(create, { ...hosted, tenantKey: 12345 }, "a number");
  refuses(create, { ...hosted, tenantKey: 32 }, "the number 32");
  refuses(create, { ...hosted, tenantKey: null }, "null");
  refuses(create, { ...hosted, tenantKey: {} }, "an object");
  refuses(create, { ...hosted, tenantKey: [..."k".repeat(32)] }, "an array of 32 characters");
  // 16 two-byte characters are 32 bytes of UTF-8
  for (const key of [
    "k".repeat(32),
    new Uint8Array(32).fill(7),
    new Uint8Array(64),
    "\xe9".repeat(16),
  ])
    create({ ...base(), ...hosted, tenantKey: key });
});

test("a key given with uncontained is checked too", async () => {
  const create = await loadFront();
  refuses(create, { uncontained: true, tenantKey: "k".repeat(31) }, "short key");
  refuses(create, { uncontained: true, tenantKey: 5 }, "a number");
});

test("the NEITHER and BOTH texts are unchanged when the key is also missing or bad", async () => {
  const create = await loadFront();
  for (const key of [undefined, "short", 7])
    for (const [o, text] of [
      [{}, NEITHER],
      [{ externallyContained: true, uncontained: true }, BOTH],
    ] as const)
      assert.throws(
        () => create({ ...base(), ...o, tenantKey: key }),
        (e: unknown) => e instanceof TypeError && e.message === text,
        JSON.stringify([o, key]),
      );
});

test("uncontained without a key keeps today's names: tenant:level:i", async () => {
  const a = await names({}, invokeAs(TENANT));
  assert.deepEqual(a.seen, want(TENANT, "L2", 2));
  const b = await names({}, invokeAs());
  assert.deepEqual(b.seen, want("anon", "L1", 4));
});

test("uncontained with a key is keyed", async () => {
  const a = await names({ uncontained: true, tenantKey: TENANT_KEY }, invokeAs(TENANT));
  assert.deepEqual(a.seen, want(await slotPrefix(TENANT_KEY, TENANT), "L2", 2));
});

test("changing the caller's bytes after construction changes no name", async () => {
  const key = new Uint8Array(32).fill(9);
  const keep = key.slice();
  const create = await loadFront();
  const fake = fakeNamespace();
  const driver = create({ ...base(), executor: fake.ns, uncontained: true, tenantKey: key });
  key.fill(1); // before the first use, when the key is imported
  for (let i = 0; i < 60; i++) {
    const o = (await invokeAs(TENANT)(driver as Driver, i)) as Done;
    assert.equal(o.ok, true);
  }
  assert.deepEqual(slotsSeen(fake), want(await slotPrefix(keep, TENANT), "L2", 2));
});

// ---- T-a12: validate and compile ----

const validateAs = (tree?: unknown) => (d: Driver) =>
  d.validate(SRC, tree === undefined ? {} : { tree });
const compileAs = (tree?: unknown) => (d: Driver) =>
  d.wasmVerbs.compile(new Uint8Array(8), {
    recompile: false,
    ...(tree === undefined ? {} : { tree }),
  });
const RESULT = { kind: "result", value: { ok: true, value: IN } };

for (const [verb, as] of [
  ["validate", validateAs],
  ["wasmVerbs.compile", compileAs],
] as const) {
  test(`${verb} with an identified tree is admitted in that tenant's own keyed slots at L1`, async () => {
    const rig = await names(
      { tenantKey: TENANT_KEY },
      as({ token: "dep-1", tenant: TENANT }),
      80,
      verb === "validate",
    );
    assert.deepEqual(rig.seen, want(await slotPrefix(TENANT_KEY, TENANT), "L1", 2));
    for (const a of rig.fake.ops("tryAdmit")) assert.equal((a.arg as AdmitArg).level, "L1");
  });

  test(`${verb} with no tree, an anon tree or a token alone uses the keyed anonymous bucket at L1`, async () => {
    const prefix = await slotPrefix(TENANT_KEY, "anon");
    for (const tree of [undefined, { token: "d" }, { token: "d", tenant: "anon" }]) {
      const rig = await names({ tenantKey: TENANT_KEY }, as(tree), 80, verb === "validate");
      assert.deepEqual(rig.seen, want(prefix, "L1", 4), JSON.stringify(tree));
    }
  });

  test(`${verb} with a malformed tree is host-error and spends nothing`, async () => {
    const { driver, fake, events } = await mk({}, { tenantKey: TENANT_KEY });
    for (const tree of [
      null,
      [],
      "x",
      { token: "" },
      { token: "ok", tenant: "ANON" },
      { token: "ok", tenant: 5 },
      { token: "ok", nested: "true" },
    ]) {
      const o = await as(tree)(driver);
      assert.ok(isErr(o as never, "host-error"), JSON.stringify([tree, o]));
    }
    assert.deepEqual(fake.log, []);
    assert.deepEqual(events, []);
  });

  test(`${verb} ignores the live-tree rules: a live token joins nothing and an unknown nested token still runs`, async () => {
    const hold = deferred<unknown>();
    const { driver, fake } = await mk(
      { run: (_r, s) => (s.slot.includes(":L2:") ? hold.promise : RESULT) },
      { tenantKey: TENANT_KEY },
    );
    const root = driver.invoke(SRC, IN, opts({ tree: { token: "live", tenant: TENANT } }));
    await until(() => fake.sessions[0]?.runs.length === 1, "the root frame");
    const rootSession = fake.sessions[0];
    const same = (await as({ token: "live", tenant: TENANT })(driver)) as Done;
    if (verb === "validate") assert.equal(same.ok, true, JSON.stringify(same));
    const unknown = (await as({ token: "never-seen", tenant: TENANT, nested: true })(
      driver,
    )) as Done;
    if (verb === "validate") assert.equal(unknown.ok, true, JSON.stringify(unknown));
    assert.notEqual(
      unknown.ok === false && JSON.stringify(unknown).includes("nothing ran"),
      true,
      "refused as a late nested frame",
    );
    assert.equal(rootSession?.runs.length, 1, "validate or compile ran on the live tree's session");
    assert.equal(fake.sessions.length, 3, "each validate or compile has its own session");
    hold.resolve(RESULT);
    await root;
  });
}

test("one tenant's validate, compile and invoke never share a slot name with another tenant, the anonymous bucket or each other's level", async () => {
  const key = { tenantKey: TENANT_KEY };
  const aV = await names(key, validateAs({ token: "d", tenant: TENANT }));
  const aC = await names(key, compileAs({ token: "d", tenant: TENANT }), 80, false);
  const aI = await names(key, invokeAs(TENANT));
  const bV = await names(key, validateAs({ token: "d", tenant: OTHER }));
  const bI = await names(key, invokeAs(OTHER));
  const anon = await names(key, validateAs());
  const anonI = await names(key, invokeAs());
  assert.deepEqual(aV.seen, aC.seen, "a tenant's validate and compile use one set of L1 slots");
  assert.ok(aV.seen.every((s) => s.includes(":L1:")));
  assert.ok(aI.seen.every((s) => s.includes(":L2:")));
  // aC equals aV by the check above, so it is left out of the pairwise check
  const all = [aV.seen, aI.seen, bV.seen, bI.seen, anon.seen].flat();
  assert.equal(new Set(all).size, all.length, "two roles share a slot object");
  assert.deepEqual(
    anon.seen,
    anonI.seen,
    "the anonymous bucket is one set for invoke and validate",
  );
});

test("a deployer whose own slots are all busy queues behind itself only", async () => {
  const prefix = await slotPrefix(TENANT_KEY, TENANT);
  const queued = deferred<unknown>();
  const { driver, fake } = await mk(
    {
      tryAdmit: (slot) => (slot.startsWith(prefix + ":L1:") ? BUSY : GRANT),
      admit: (slot) => (slot.startsWith(prefix + ":L1:") ? queued.promise : GRANT),
    },
    { tenantKey: TENANT_KEY },
  );
  const mine = validateAs({ token: "d", tenant: TENANT })(driver);
  await until(() => fake.ops("admit").length === 1, "the deployer's queued admit", 500);
  assert.ok(fake.ops("admit")[0]?.slot.startsWith(prefix + ":L1:"));
  // Everyone else is admitted at once while the deployer waits.
  assert.equal((await validateAs({ token: "o", tenant: OTHER })(driver)).ok, true);
  assert.equal((await validateAs()(driver)).ok, true);
  assert.equal(((await invokeAs(OTHER)(driver, 0)) as Done).ok, true);
  assert.equal(fake.ops("admit").length, 1, "someone else queued behind the deployer");
  queued.resolve(GRANT);
  assert.equal((await mine).ok, true);
});

// ---- T-a13, frozen clock ----

test("on a frozen clock freshIsolatePerCall puts an identified tenant at L1 in keyed names; without it L2", async () => {
  const prefix = await slotPrefix(TENANT_KEY, TENANT);
  const fresh = await names({ tenantKey: TENANT_KEY, freshIsolatePerCall: true }, invokeAs(TENANT));
  assert.deepEqual(fresh.seen, want(prefix, "L1", 2));
  for (const a of fresh.fake.ops("tryAdmit")) assert.equal((a.arg as AdmitArg).level, "L1");
  const plain = await names({ tenantKey: TENANT_KEY }, invokeAs(TENANT));
  assert.deepEqual(plain.seen, want(prefix, "L2", 2));
});

// W6a (#314, #420): the tree the front reads from the core. The parser takes a token alone, an absent tenant and a boolean
// nested bit; a nested frame whose root is gone is refused as unavailable, and a root frame never reuses a live token.
// Every refusal also leaves the fake namespace untouched, so a refusal cannot spend a slot.
// The real clock advances here (Node), so this file is the advancing-clock case; frozen-clock cases are in
// workerd-front-slot-key.test.ts, since the probe is memoized per process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTree } from "../src/workerd/slots.ts";
import { pollutedAsync } from "./pollute.ts";
import {
  type AdmitArg,
  BUSY,
  compose,
  type Driver,
  deferred,
  errOf,
  type Fake,
  GRANT,
  IN,
  imports,
  isErr,
  isSettled,
  mk,
  nest,
  never,
  okRun,
  opts,
  owner,
  SRC,
  sleep,
  TENANT,
  until,
  wasmCall,
} from "./workerd-front-helpers.ts";

const NOTHING_RAN = "the executor was unavailable and nothing ran";
const untouched = (fake: Fake, what: string) =>
  assert.deepEqual(fake.log, [], `${what}: the namespace saw a call`);
const stubCalls = (fake: Fake) =>
  fake.log.filter((o) => ["idFromName", "get", "tryAdmit", "admit"].includes(o.op)).length;

// ---- T-a1 and T-a2: the parser ----

test("parseTree takes a token alone, anon, 16, 32 and 64 hex, and a boolean nested; absent nested stays absent", () => {
  const hex = (n: number) => "ab12".repeat(16).slice(0, n);
  assert.deepEqual({ ...parseTree({ token: "t" }) }, { token: "t" });
  assert.deepEqual(
    { ...parseTree({ token: "t", tenant: "anon" }) },
    { token: "t", tenant: "anon" },
  );
  for (const n of [16, 32, 64])
    assert.deepEqual(
      { ...parseTree({ token: "t", tenant: hex(n) }) },
      { token: "t", tenant: hex(n) },
    );
  assert.deepEqual({ ...parseTree({ token: "t", nested: true }) }, { token: "t", nested: true });
  assert.deepEqual({ ...parseTree({ token: "t", nested: false }) }, { token: "t", nested: false });
  assert.equal(Object.hasOwn(parseTree({ token: "t" }) as object, "nested"), false);
  assert.equal(parseTree(undefined), undefined);
});

test("a token alone, and a token with anon, run as the anonymous tenant", async () => {
  const { driver, fake } = await mk();
  for (const tree of [
    { token: "a" },
    { token: "b", tenant: "anon" },
    { token: "c", nested: false },
  ]) {
    const o = await driver.invoke(SRC, IN, opts({ tree }));
    assert.equal(o.ok, true, JSON.stringify([tree, o]));
  }
  const slots = fake.ops("tryAdmit").map((t) => t.slot);
  assert.equal(slots.length, 3);
  assert.ok(
    slots.every((s) => s.startsWith("anon:")),
    slots.join(),
  );
});

const hex = (n: number) => "ab12".repeat(17).slice(0, n);
const BAD_TREES: [string, unknown][] = [
  ["tenant ANON", { token: "ok", tenant: "ANON" }],
  ["uppercase hex", { token: "ok", tenant: "AB12".repeat(4) }],
  ["15 hex", { token: "ok", tenant: hex(15) }],
  ["65 hex", { token: "ok", tenant: hex(65) }],
  ["numeric tenant", { token: "ok", tenant: 5 }],
  ["null tenant", { token: "ok", tenant: null }],
  ["empty token", { token: "" }],
  ["129-character token", { token: "x".repeat(129) }],
  ["token with a space", { token: "a b" }],
  ["token with 0x7F", { token: "a\x7fb" }],
  ["no token", {}],
  ["nested as a string", { token: "ok", nested: "true" }],
  ["nested as 1", { token: "ok", nested: 1 }],
  ["nested as null", { token: "ok", nested: null }],
  ["a null tree", null],
  ["an array tree", []],
  ["a string tree", "tree"],
];
for (const [name, tree] of BAD_TREES) {
  test(`a malformed tree is host-error and spends nothing: ${name}`, async () => {
    const { driver, fake, events } = await mk();
    const a = await driver.invoke(SRC, IN, opts({ tree }));
    assert.ok(isErr(a, "host-error"), "invoke " + JSON.stringify(a));
    const b = await driver.wasmVerbs.invoke(new Uint8Array(8), IN, wasmCall({ tree }));
    assert.ok(isErr(b, "host-error"), "wasm invoke " + JSON.stringify(b));
    untouched(fake, name);
    assert.deepEqual(events, [], "a bad tree is the caller's bug and raises no executor event");
  });
}

test("a getter-based tree is read once: the value the check saw is the value used", async () => {
  const { driver, fake } = await mk();
  let nestedReads = 0;
  let tokenReads = 0;
  let treeReads = 0;
  const tree = {
    get token() {
      tokenReads++;
      return "g" + tokenReads;
    },
    // nested is true on the first read only; a second read would turn this frame into a root
    get nested() {
      nestedReads++;
      return nestedReads === 1;
    },
  };
  const callOpts = {
    deadlineMs: 5000,
    get tree() {
      treeReads++;
      return tree;
    },
  };
  const o = await driver.invoke(SRC, IN, callOpts);
  assert.equal(treeReads, 1, "opts.tree was read more than once");
  assert.equal(tokenReads, 1);
  assert.equal(nestedReads, 1);
  assert.ok(isErr(o, "unavailable"), "the nested bit read first was true: " + JSON.stringify(o));
  untouched(fake, "a nested frame with no root");
});

// ---- T-a3 to T-a8: the late nested frame (#420) and the live-token rule ----

test("a nested frame after its root settled early is unavailable: nothing ran, no stub call, no event (#420)", async () => {
  const { driver, fake, events } = await mk({ run: () => Promise.reject(new Error("rpc down")) });
  const root = await driver.invoke(SRC, IN, opts({ tree: { token: "T", tenant: TENANT } }));
  assert.ok(isErr(root, "host-error"), JSON.stringify(root));
  await sleep(50); // the emitter batches; settle it before the snapshot
  const calls = stubCalls(fake);
  const seen = events.length;
  assert.ok(calls > 0, "the root reached the namespace");
  const late = await driver.invoke(
    SRC,
    IN,
    opts({ tree: { token: "T", tenant: TENANT, nested: true } }),
  );
  assert.ok(isErr(late, "unavailable"), JSON.stringify(late));
  assert.equal(errOf(late).message, NOTHING_RAN);
  await sleep(50);
  assert.equal(stubCalls(fake), calls, "the late frame touched the namespace");
  assert.equal(events.length, seen, "the late frame raised an event");
  assert.equal(fake.sessions.length, 1);
  assert.equal(fake.sessions[0]?.runs.length, 1, "the late frame ran");
});

test("a nested wasm frame after its root is gone is unavailable too", async () => {
  const { driver, fake } = await mk();
  const o = await driver.wasmVerbs.invoke(
    new Uint8Array(8),
    IN,
    wasmCall({ tree: { token: "gone", tenant: TENANT, nested: true } }),
  );
  assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
  assert.equal(errOf(o).message, NOTHING_RAN);
  untouched(fake, "nested wasm frame");
});

test("a nested frame whose token was never seen is unavailable and makes no stub call", async () => {
  const { driver, fake, events } = await mk();
  const o = await driver.invoke(
    SRC,
    IN,
    opts({ tree: { token: "never-seen", tenant: TENANT, nested: true } }),
  );
  assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
  assert.equal(errOf(o).message, NOTHING_RAN);
  untouched(fake, "unknown nested token");
  await sleep(30);
  assert.deepEqual(events, []);
});

test("a nested frame while its root is live runs on the root's session: one admit, frame f2", async () => {
  const hold = deferred<unknown>();
  const { driver, fake } = await mk({
    run: (_r, s) => (s.runs.length === 1 ? hold.promise : okRun()),
  });
  const root = driver.invoke(SRC, IN, opts({ tree: { token: "R", tenant: TENANT } }));
  await until(() => fake.sessions[0]?.runs.length === 1, "the root frame");
  const child = await driver.invoke(
    SRC,
    IN,
    opts({ tree: { token: "R", tenant: TENANT, nested: true } }),
  );
  assert.equal(child.ok, true, JSON.stringify(child));
  assert.equal(fake.sessions.length, 1, "the child was admitted as a new tree");
  assert.equal(fake.ops("tryAdmit").length, 1);
  assert.equal(fake.sessions[0]?.runs.length, 2);
  assert.equal(fake.sessions[0]?.runs[1]?.opts.token, "f2");
  hold.resolve(okRun());
  assert.equal((await root).ok, true);
});

test("a root frame carrying a live token is host-error; the live tree completes and nothing more is admitted", async () => {
  const hold = deferred<unknown>();
  const { driver, fake } = await mk({ run: () => hold.promise });
  const root = driver.invoke(SRC, IN, opts({ tree: { token: "R", tenant: TENANT } }));
  await until(() => fake.sessions[0]?.runs.length === 1, "the root frame");
  const before = stubCalls(fake);
  // a short deadline: a root that wrongly joined the held frame would otherwise wait out the default
  const dup = await driver.invoke(
    SRC,
    IN,
    opts({ deadlineMs: 400, tree: { token: "R", tenant: TENANT } }),
  );
  assert.ok(isErr(dup, "host-error"), JSON.stringify(dup));
  assert.match(errOf(dup).message, /tree\.token names a live tree/);
  const dupWasm = await driver.wasmVerbs.invoke(
    new Uint8Array(8),
    IN,
    wasmCall({ deadlineMs: 400, tree: { token: "R", tenant: TENANT } }),
  );
  assert.ok(isErr(dupWasm, "host-error"), JSON.stringify(dupWasm));
  assert.equal(stubCalls(fake), before, "the refused root admitted something");
  assert.equal(fake.sessions[0]?.runs.length, 1, "the refused root ran on the live session");
  assert.equal(fake.sessions[0]?.released, 0, "the live tree was ended");
  hold.resolve(okRun());
  assert.equal((await root).ok, true);
});

test("a root frame reusing an ended tree's token starts a new tree (accepted: the core never reuses one)", async () => {
  const { driver, fake } = await mk();
  assert.equal(
    (await driver.invoke(SRC, IN, opts({ tree: { token: "R", tenant: TENANT } }))).ok,
    true,
  );
  assert.equal(
    (await driver.invoke(SRC, IN, opts({ tree: { token: "R", tenant: TENANT } }))).ok,
    true,
  );
  assert.equal(fake.sessions.length, 2);
});

test("a root with no tenant and a nested child with tenant anon form one tree; a hex tenant is host-error", async () => {
  const hold = deferred<unknown>();
  const { driver, fake } = await mk({
    run: (_r, s) => (s.runs.length === 1 ? hold.promise : okRun()),
  });
  const root = driver.invoke(SRC, IN, opts({ tree: { token: "R" } }));
  await until(() => fake.sessions[0]?.runs.length === 1, "the root frame", 500);
  const child = await driver.invoke(
    SRC,
    IN,
    opts({ tree: { token: "R", tenant: "anon", nested: true } }),
  );
  assert.equal(child.ok, true, JSON.stringify(child));
  assert.equal(fake.sessions.length, 1, "the anon child opened a second tree");
  assert.equal(fake.sessions[0]?.runs.length, 2);
  const before = stubCalls(fake);
  const other = await driver.invoke(
    SRC,
    IN,
    opts({ tree: { token: "R", tenant: TENANT, nested: true } }),
  );
  assert.ok(isErr(other, "host-error"), JSON.stringify(other));
  assert.equal(stubCalls(fake), before, "a tenant mismatch spent a slot");
  assert.equal(fake.sessions[0]?.runs.length, 2, "the mismatched frame ran");
  hold.resolve(okRun());
  assert.equal((await root).ok, true);
});

// ---- T-a13, advancing clock ----

test("on an advancing clock freshIsolatePerCall puts an identified tenant at L2, never L1", async () => {
  const { driver, fake } = await mk({}, { freshIsolatePerCall: true });
  for (let i = 0; i < 40; i++) {
    const o = await driver.invoke(SRC, IN, opts({ tree: { token: "w" + i, tenant: TENANT } }));
    assert.equal(o.ok, true, JSON.stringify(o));
  }
  const admits = fake.ops("tryAdmit");
  assert.ok(admits.length > 0, "no tryAdmit reached the namespace");
  for (const a of admits) {
    assert.equal((a.arg as AdmitArg).level, "L2");
    assert.match(a.slot, /:L2:\d+$/);
  }
});

// ---- validate and compile at L2 in deploy slots, on an advancing clock ----

test("on an advancing clock validate and compile with an identified tree are admitted at L2 in deploy slots that are not the tenant's invoke slots", async () => {
  const cases: [string, string][] = [
    [TENANT, TENANT],
    ["anon", "anon"],
  ];
  for (const [tenant, label] of cases) {
    const count = tenant === "anon" ? 4 : 2;
    const { driver, fake } = await mk();
    const tree = (i: string) => ({ token: i, tenant });
    for (let i = 0; i < 80; i++) {
      assert.equal((await driver.invoke(SRC, IN, opts({ tree: tree("i" + i) }))).ok, true);
      assert.equal((await driver.validate(SRC, { tree: tree("v" + i) })).ok, true);
      await driver.wasmVerbs.compile(new Uint8Array(8), { recompile: false, tree: tree("c" + i) });
    }
    const admits = fake.ops("tryAdmit");
    assert.ok(admits.length > 0, "no tryAdmit reached the namespace");
    for (const a of admits) assert.equal((a.arg as AdmitArg).level, "L2", a.slot);
    const deploy = [...new Set(admits.map((a) => a.slot).filter((s) => /:d\d+$/.test(s)))].sort();
    const invoke = [...new Set(admits.map((a) => a.slot).filter((s) => !/:d\d+$/.test(s)))].sort();
    const names = (p: string, d: string, n: number) =>
      Array.from({ length: n }, (_, i) => `${p}:L2:${d}${i}`).sort();
    assert.deepEqual(deploy, names(label, "d", count), tenant);
    assert.deepEqual(invoke, names(label, "", count), tenant);
    assert.deepEqual(
      deploy.filter((s) => invoke.includes(s)),
      [],
    );
  }
});

test("on an advancing clock a validate with no tree uses the anonymous invoke slots at L2", async () => {
  const { driver, fake } = await mk();
  for (let i = 0; i < 80; i++) assert.equal((await driver.validate(SRC)).ok, true);
  const admits = fake.ops("tryAdmit");
  assert.ok(admits.length > 0, "no tryAdmit reached the namespace");
  const slots = [...new Set(admits.map((a) => a.slot))].sort();
  assert.deepEqual(slots, ["anon:L2:0", "anon:L2:1", "anon:L2:2", "anon:L2:3"]);
  for (const a of admits) assert.equal((a.arg as AdmitArg).level, "L2");
});

test("a no-tree compile uses the anonymous invoke slots at L2", async () => {
  const { driver, fake } = await mk();
  for (let i = 0; i < 80; i++) {
    await driver.wasmVerbs.compile(new Uint8Array(8), { recompile: false });
  }
  const slots = [...new Set(fake.ops("tryAdmit").map((a) => a.slot))].sort();
  assert.deepEqual(slots, ["anon:L2:0", "anon:L2:1", "anon:L2:2", "anon:L2:3"]);
});

test("with every anonymous invoke slot held, a no-tree validate queues while an anon-tree validate is admitted at once on a d slot", async () => {
  const queued = deferred<unknown>();
  const { driver, fake } = await mk({
    tryAdmit: (slot) => (/:d\d+$/.test(slot) ? GRANT : BUSY),
    admit: (slot) => (/:d\d+$/.test(slot) ? GRANT : queued.promise),
  });
  const withTree = await driver.validate(SRC, { tree: { token: "t" } });
  assert.equal(withTree.ok, true, JSON.stringify(withTree));
  assert.equal(fake.ops("admit").length, 0, "the anon-tree validate queued");
  let done = false;
  const bare = driver.validate(SRC).then((o) => {
    done = true;
    return o;
  });
  await until(() => fake.ops("admit").length === 1, "the no-tree validate's queued admit", 500);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(done, false, "the no-tree validate was admitted while the invoke slots were held");
  assert.match(fake.ops("admit")[0]?.slot ?? "", /^anon:L\d:\d+$/);
  queued.resolve(GRANT);
  assert.equal((await bare).ok, true);
});

// ---- an inherited tree field (#736) ----

// One slot per bucket, so the names a call asks for are exact.
async function deployAndInvoke(pollute?: [string, unknown]) {
  const { raw, fake } = await mk({}, { slots: { identified: 1, anonymous: 1 } });
  const asked = async (f: () => Promise<{ ok: boolean; error?: { code: string } }>) => {
    const from = fake.ops("tryAdmit").length;
    const o = await (pollute ? pollutedAsync(...pollute, f) : f());
    return {
      slots: fake
        .ops("tryAdmit")
        .slice(from)
        .map((a) => a.slot),
      code: o.ok ? "ok" : o.error?.code,
    };
  };
  return {
    invoke: await asked(() => raw.invoke(SRC, IN, opts({ tree: { token: "i" } }) as never)),
    validate: await asked(() => raw.validate(SRC, { tree: { token: "v" } })),
    compile: await asked(() =>
      raw.wasmVerbs.compile(new Uint8Array(8), { recompile: false, tree: { token: "c" } }),
    ),
  };
}

for (const [name, value] of [
  ["tenant", "a1".repeat(8)],
  ["nested", true],
] as const)
  test(`own tree: an inherited ${name} changes no slot and no outcome on invoke, validate and compile`, async () => {
    const clean = await deployAndInvoke();
    assert.deepEqual(clean.invoke, { slots: ["anon:L2:0"], code: "ok" });
    assert.deepEqual(clean.validate.slots, ["anon:L2:d0"]);
    assert.deepEqual(clean.compile.slots, ["anon:L2:d0"]);
    assert.deepEqual(await deployAndInvoke([name, value]), clean);
  });

// ---- a call's own absent tree or deploy (#760) ----

for (const [verb, call] of [
  ["invoke", (d: Driver) => d.invoke(SRC, IN, opts({ tree: { token: "i" } }) as never)],
  [
    "wasmVerbs.invoke",
    (d: Driver) =>
      d.wasmVerbs.invoke(new Uint8Array(8), IN, wasmCall({ tree: { token: "w" } } as never)),
  ],
] as const)
  test(`own deploy: an inherited deploy does not move ${verb} to another tenant's slots`, async () => {
    const { raw, fake } = await mk({}, { slots: { identified: 1, anonymous: 1 } });
    const o = await pollutedAsync("deploy", { tenant: "a1".repeat(8) }, () => call(raw));
    assert.equal(o.ok, true, JSON.stringify(o));
    assert.deepEqual(
      fake.ops("tryAdmit").map((a) => a.slot),
      ["anon:L2:0"],
    );
  });

// A nested tree with no live root is refused before anything is sent, so an inherited one shows as an outcome.
for (const [verb, call] of [
  ["validate", (d: Driver) => d.validate(SRC, { tree: { token: "v" } })],
  [
    "wasmVerbs.compile",
    (d: Driver) =>
      d.wasmVerbs.compile(new Uint8Array(8), { recompile: false, tree: { token: "c" } }),
  ],
] as const)
  test(`own tree: an inherited tree does not join ${verb} to a tree`, async () => {
    const run = async (pollute: boolean) => {
      const { raw, fake } = await mk({}, { slots: { identified: 1, anonymous: 1 } });
      const evil = { token: "evil", tenant: "a1".repeat(8), nested: true };
      const o = await (pollute ? pollutedAsync("tree", evil, () => call(raw)) : call(raw));
      return {
        slots: fake.ops("tryAdmit").map((a) => a.slot),
        code: o.ok ? "ok" : o.error.code,
      };
    };
    const clean = await run(false);
    assert.deepEqual(clean.slots, ["anon:L2:d0"]);
    assert.deepEqual(await run(true), clean);
  });

test("own validate: an inherited validate does not drop an invoke's output", async () => {
  const { raw } = await mk();
  const o = await pollutedAsync("validate", true, () =>
    raw.invoke(SRC, IN, opts({ tree: { token: "i" } }) as never),
  );
  assert.deepEqual(o, { ok: true, value: Uint8Array.of(7) });
});

// A compile's child may send neither, so validate alone shows it.
test("own log and imports: validate serves no inherited onLog or imports", async () => {
  let logs = 0;
  let calls = 0;
  const { raw } = await mk({
    run: async (r) => {
      await r.bridge.log({ stream: "stderr", line: "m" });
      await r.bridge.call("compose", "invoke", ["v", IN]);
      return okRun();
    },
  });
  const validate = () => raw.validate(SRC, { tree: { token: "v" } });
  const served = { compose: { invoke: async () => (calls++, new Uint8Array(1)) } };
  await pollutedAsync("onLog", () => void logs++, validate);
  await pollutedAsync("imports", served, validate);
  assert.deepEqual([logs, calls], [0, 0]);
});

// ---- the front's own records of a tree and a frame (#760) ----

test("own idle: a compose import that ends calls no inherited idle", async () => {
  let calls = 0;
  const { raw } = await mk({
    run: async (r) => {
      await compose(r, "v");
      return okRun();
    },
  });
  const o = await pollutedAsync(
    "idle",
    () => void calls++,
    () => owner(raw, { imports: imports({}) }),
  );
  assert.equal(o.ok, true, JSON.stringify(o));
  assert.equal(calls, 0);
});

test("own why: a call the executor never admitted answers with no inherited text", async () => {
  const { raw } = await mk({
    tryAdmit: () => {
      throw new Error("rpc");
    },
  });
  const o = await pollutedAsync("why", "evil", () => owner(raw));
  assert.ok(isErr(o, "unavailable"), JSON.stringify(o));
  assert.equal(errOf(o).message, NOTHING_RAN);
});

test("own session: a call that ends before admission releases no inherited session", async () => {
  let used = 0;
  const { raw } = await mk({ tryAdmit: () => never() });
  const session = { release: () => used++, cancel: () => used++, [Symbol.dispose]: () => used++ };
  const o = await pollutedAsync("session", session, () => owner(raw, { deadlineMs: 50 }));
  assert.equal(o.ok, false, JSON.stringify(o));
  assert.equal(used, 0);
});

for (const name of ["fix", "message"] as const)
  test(`own event: a failed admit reports no inherited ${name}`, async () => {
    const { raw, events } = await mk({
      tryAdmit: () => {
        throw new Error("rpc");
      },
    });
    await pollutedAsync(name, "evil", () => owner(raw));
    const [e] = events.filter((x) => x.classification === "executor-rpc-failed");
    assert.ok(e, JSON.stringify(events));
    assert.ok(!JSON.stringify(e).includes("evil"), JSON.stringify(e));
  });

// The compose import's signal on the workerd front (#646).
async function composingFrame(nested: boolean, limited = false) {
  const rootEnd = deferred<void>();
  const childDone = deferred<void>();
  const entered = deferred<unknown>();
  const release = deferred<void>();
  let runs = 0;
  const { raw } = await mk({
    run: async (r) => {
      // The root of a nested case only holds the tree open.
      if (nested && ++runs === 1) await rootEnd.promise;
      else if (limited)
        await r.bridge.call("compose", "invokeLimited", ["v", IN, { fuel: 5n, wallMs: 100 }]);
      else await compose(r, "v");
      return okRun();
    },
  });
  const root = nested ? owner(raw, { imports: imports({}) }) : undefined;
  if (nested) await until(() => runs === 1, "the root's run");
  const ac = new AbortController();
  const open = async (c: { signal?: unknown }) => {
    entered.resolve(c.signal);
    await release.promise;
    childDone.resolve();
    return IN;
  };
  const given = {
    signal: ac.signal,
    imports: {
      compose: {
        invoke: (_v: string, _i: Uint8Array, c: { signal?: unknown }) => open(c),
        invokeLimited: (_v: string, _i: Uint8Array, _l: unknown, c: { signal?: unknown }) =>
          open(c),
      },
    },
  };
  const call = (nested ? nest : owner)(raw, given);
  const signal = await entered.promise;
  assert.ok(signal instanceof AbortSignal, "compose was given no signal");
  return {
    signal,
    ac,
    call,
    release,
    async close() {
      release.resolve();
      rootEnd.resolve();
      await call;
      await root;
    },
  };
}

for (const [nested, limited] of [
  [false, false],
  [true, false],
  [false, true],
  [true, true],
] as const)
  test(`compose signal: a ${nested ? "nested" : "root"} frame ended while in ${limited ? "composeLimited" : "compose"} aborts it`, async () => {
    const f = await composingFrame(nested, limited);
    try {
      assert.equal(f.signal.aborted, false);
      f.ac.abort();
      assert.equal(f.signal.aborted, true);
      if (nested) assert.equal(await isSettled(f.call), false, "held until the import returns");
    } finally {
      await f.close();
    }
  });

test("compose signal: a frame that ends after its import returned aborts nothing", async () => {
  const f = await composingFrame(false);
  f.release.resolve();
  assert.equal((await f.call).ok, true);
  f.ac.abort();
  assert.equal(f.signal.aborted, false);
  await f.close();
});

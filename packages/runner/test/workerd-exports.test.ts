// What the exported workerd entries hold and how defineExecutor
// refuses a wrong setup. Fakes stand in for cloudflare:workers and the loader, so every case runs on Node 22 and no
// wasm runs. The executor script is loaded by a variable specifier, so its absence fails on one named assertion.
// biome-ignore-all lint/suspicious/noExplicitAny: the fake loader, the fake bases and the forged bundles are loose on purpose
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ENV_REFUSAL } from "../src/workerd/executor.ts";
import type { ExecutorBundles } from "../src/workerd/executor-script.ts";
import { WIRE_VERSION } from "../src/workerd/wireVersion.ts";
import { ensureGen, fileUrl, PKG } from "./helpers.ts";
import {
  type Bundle,
  cloneBundle,
  loadBundle,
  loadIntegrity,
  loadScan,
} from "./workerd-ship-helpers.ts";

// Compile-time only: the generated namespaces must be assignable to ExecutorBundles as they are, so a host can pass
// `import * as js from "@restact/runner/workerd/js-child"` without a cast. `pnpm typecheck` is what fails.
type JsNs = typeof import("../gen/workerd/js-child.js");
type WrNs = typeof import("../gen/workerd/wr-child.js");
type CcNs = typeof import("../gen/workerd/cc-child.js");
export const namespacesFit = (js: JsNs, wr: WrNs, cc: CcNs): ExecutorBundles => ({ js, wr, cc });

const KINDS = ["js", "wr", "cc"] as const;
const SCRIPT = join(PKG, "src", "workerd", "executor-script.ts");

type Define = (o: Record<string, unknown>) => new (ctx: unknown, env: unknown) => any;
async function loadDefine(): Promise<Define> {
  assert.ok(existsSync(SCRIPT), "src/workerd/executor-script.ts is missing");
  const ns = (await import(fileUrl(SCRIPT))) as Record<string, unknown>;
  assert.equal(
    typeof ns.defineExecutor,
    "function",
    "executor-script.ts must export defineExecutor",
  );
  return ns.defineExecutor as Define;
}
async function loadKind(kind: string): Promise<Bundle> {
  ensureGen();
  return (await import(fileUrl(PKG, "gen", "workerd", `${kind}-child.js`))) as Bundle;
}
async function namespaces() {
  const [js, wr, cc] = await Promise.all(KINDS.map(loadKind));
  return { js, wr, cc } as Record<(typeof KINDS)[number], Bundle>;
}

class FakeBase {
  ctx: unknown;
  env: unknown;
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}
class FakeRpc {}

// Only what the executor touches. A child that is started stays pending until the test ends it.
function fakeLoader() {
  const gets: string[] = [];
  const codes: unknown[] = [];
  const children: { done(v: unknown): void }[] = [];
  return {
    gets,
    codes,
    children,
    loader: {
      get(id: string, code: unknown) {
        gets.push(id);
        codes.push(code);
        return {
          getEntrypoint() {
            return {
              run() {
                return new Promise((res) => children.push({ done: res }));
              },
            };
          },
        };
      },
    },
  };
}
const ADMIT = { slot: "acme:L2:0", level: "L2", wire: WIRE_VERSION, kind: "js" };
const bridge = {
  call: () => ({ k: "ok" }),
  log: () => undefined,
  poll: () => ({ stop: false, k: 256 }),
};
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

// A frame the executor must refuse: one that reaches the loader instead would leave its child pending for good, so the
// wait ends on either. The bound covers a real bundle check.
async function refusedRun<T>(run: Promise<T>, fake: { gets: string[] }, why: string): Promise<T> {
  const before = fake.gets.length;
  let settled = false;
  const done = () => {
    settled = true;
  };
  run.then(done, done);
  const giveUp = performance.now() + 20_000;
  while (!settled && fake.gets.length === before && performance.now() < giveUp) await settle();
  assert.equal(fake.gets.length, before, why);
  assert.ok(settled, "the run never settled");
  return run;
}

// ---------------------------------------------------------------------------------------------------------------------
// What each entry exports

test("executor-script.ts exports defineExecutor and nothing else as a value", async () => {
  assert.ok(existsSync(SCRIPT), "src/workerd/executor-script.ts is missing");
  const ns = (await import(fileUrl(SCRIPT))) as Record<string, unknown>;
  assert.deepEqual(Object.keys(ns).sort(), ["defineExecutor"]);
});

test("index.ts exports createWorkerdDriver and defineBudget and nothing else as a value", async () => {
  const ns = (await import("../src/workerd/index.ts")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(ns).sort(), ["createWorkerdDriver", "defineBudget"]);
});

for (const kind of KINDS) {
  test(`gen/workerd/${kind}-child.js exports the four bundle names and imports nothing`, async () => {
    const ns = await loadKind(kind);
    assert.deepEqual(Object.keys(ns).sort(), [
      "compatibilityDate",
      "cores",
      "mainModule",
      "modules",
    ]);
    const scan = await loadScan();
    const text = readFileSync(join(PKG, "gen", "workerd", `${kind}-child.js`), "utf8");
    // The cloudflare:workers import inside a module is a string in `modules`, loaded only in the child isolate.
    assert.deepEqual(scan(text).specs, []);
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Refusals, at the executor script's module scope, with fixed texts

const BASES = "defineExecutor: pass DurableObject and RpcTarget from cloudflare:workers";
const BUNDLES =
  "defineExecutor: bundles maps js, wr or cc to the module @restact/runner/workerd/<kind>-child; import each kind you run";

test("defineExecutor refuses a missing or non-function DurableObject or RpcTarget with a TypeError", async () => {
  const define = await loadDefine();
  const { js } = await namespaces();
  // No options at all must give the fixed text too, not the engine's destructuring message.
  for (const none of [undefined, null])
    assert.throws(
      () => (define as (o?: unknown) => unknown)(none),
      (e: unknown) => e instanceof TypeError && e.message === BASES,
      `options ${String(none)}`,
    );
  for (const bad of [undefined, null, {}, "DurableObject", 1]) {
    for (const o of [
      { DurableObject: bad, RpcTarget: FakeRpc, bundles: { js } },
      { DurableObject: FakeBase, RpcTarget: bad, bundles: { js } },
    ])
      assert.throws(
        () => define(o),
        (e: unknown) => e instanceof TypeError && e.message === BASES,
        `base ${String(bad)}`,
      );
  }
});

test("defineExecutor refuses a bundles map that is not an object, is empty, has an unknown key or a non-object value", async () => {
  const define = await loadDefine();
  const { js } = await namespaces();
  const sentinel = "SECRET_HOST_VALUE";
  const bad: unknown[] = [
    undefined,
    null,
    "js",
    1,
    {},
    { [sentinel]: js },
    { js, [sentinel]: js },
    { js: null },
    { js: undefined },
    { js: sentinel },
    { js: 1 },
    { js, wr: sentinel },
  ];
  for (const bundles of bad)
    assert.throws(
      () => define({ DurableObject: FakeBase, RpcTarget: FakeRpc, bundles }),
      (e: unknown) => {
        assert.ok(e instanceof TypeError, `not a TypeError: ${String(e)}`);
        assert.equal(e.message, BUNDLES);
        // The text is fixed: a host's key or value never reaches an error message.
        assert.ok(!e.message.includes(sentinel));
        return true;
      },
      `bundles case ${bad.indexOf(bundles)}`,
    );
});

// ---------------------------------------------------------------------------------------------------------------------
// The class it builds

test("the built class constructs with LOADER alone, refuses any other binding, and admits at L2", async () => {
  const define = await loadDefine();
  const ns = await namespaces();
  const Cls = define({ DurableObject: FakeBase, RpcTarget: FakeRpc, bundles: ns });
  const fake = fakeLoader();
  const exec = new Cls({}, { LOADER: fake.loader });
  assert.equal(
    Object.getPrototypeOf(Cls.prototype),
    FakeBase.prototype,
    "the class does not extend the injected DurableObject",
  );
  // An env that carries a secret or a second binding is refused at construction, by the executor's own text.
  for (const env of [{ LOADER: fake.loader, X: 1 }, { X: 1 }, {}])
    assert.throws(
      () => new Cls({}, env),
      (e: unknown) => e instanceof Error && e.message === ENV_REFUSAL,
    );
  const r = await exec.tryAdmit(ADMIT);
  assert.equal(r.status, "admitted", JSON.stringify(r));
  r.session.release();
  assert.deepEqual(fake.gets, [], "an admit alone must not load a child");
});

test("a bundle with one module string changed is refused at admit with the fixed text, twice", async () => {
  const define = await loadDefine();
  const ns = await namespaces();
  const edited = cloneBundle(await loadBundle());
  const marker = "TAMPERED_MODULE_BYTES";
  edited.modules[edited.mainModule] += `\n// ${marker}`;
  const Cls = define({
    DurableObject: FakeBase,
    RpcTarget: FakeRpc,
    bundles: { ...ns, js: edited },
  });
  const fake = fakeLoader();
  const exec = new Cls({}, { LOADER: fake.loader });
  for (let i = 0; i < 2; i++) {
    const r = await exec.tryAdmit(ADMIT);
    assert.equal(r.status, "unavailable", `admit ${i}: ${JSON.stringify(r)}`);
    assert.match(r.message, /child bundle failed its integrity check/);
    assert.ok(!r.message.includes(marker), "the refusal leaked bundle bytes");
    assert.equal(r.session, undefined);
  }
  assert.deepEqual(fake.gets, [], "a refused bundle must never reach the loader");
});

test("a damaged compiler or wasm runner is refused at its first use alone; js is served (#854)", async () => {
  const define = await loadDefine();
  const ns = await namespaces();
  const marker = "TAMPERED_NESTED_BYTES";
  for (const kind of ["wr", "cc"] as const) {
    const edited = cloneBundle({ ...ns[kind] });
    edited.modules[edited.mainModule] += `\n// ${marker}`;
    const Cls = define({
      DurableObject: FakeBase,
      RpcTarget: FakeRpc,
      bundles: { ...ns, [kind]: edited },
    });
    const fake = fakeLoader();
    const exec = new Cls({}, { LOADER: fake.loader });
    const admitted = await exec.tryAdmit(ADMIT);
    assert.equal(admitted.status, "admitted", kind + ": " + JSON.stringify(admitted));
    const s = admitted.session;

    const r: any = await refusedRun(
      s.run(new Uint8Array([1]), bridge, 1000, kind, { token: "n" }),
      fake,
      `a damaged ${kind} bundle reached LOADER.get`,
    );
    assert.equal(r.code, "unavailable", JSON.stringify(r));
    assert.equal(r.reason, "bundle-refused", JSON.stringify(r));
    assert.ok(!JSON.stringify(r).includes(marker), "the refusal leaked bundle bytes");

    const js = s.run(new Uint8Array([1]), bridge, 1000, "js", { token: "j" });
    await settle();
    assert.equal(fake.gets.length, 1);
    assert.equal(typeof ((await (fake.codes[0] as () => Promise<unknown>)()) as object), "object");
    fake.children[0]?.done(new Uint8Array());
    assert.equal((await js).kind, "result");
    s.release();

    // As a root it is refused at admit, like a damaged js.
    const root = await exec.tryAdmit({ ...ADMIT, kind });
    assert.equal(root.status, "unavailable", JSON.stringify(root));
    assert.match(root.message, /child bundle failed its integrity check/);
    assert.ok(!root.message.includes(marker));
  }
});

test("an executor reads no bundle but the kinds its calls need (#854)", async () => {
  const define = await loadDefine();
  const ns = await namespaces();
  const reads = new Set<string>();
  const watched = Object.fromEntries(
    Object.entries(ns).map(([name, b]) => [
      name,
      new Proxy(cloneBundle({ ...b }), {
        get(t, p, r) {
          reads.add(name);
          return Reflect.get(t, p, r);
        },
      }),
    ]),
  );
  const Cls = define({ DurableObject: FakeBase, RpcTarget: FakeRpc, bundles: watched });
  const exec = new Cls({}, { LOADER: fakeLoader().loader });
  assert.equal((await exec.tryAdmit(ADMIT)).status, "admitted");
  assert.deepEqual([...reads], ["js"]);
});

test("a kind the host left out is admitted and then unavailable as a child that did not start", async () => {
  const define = await loadDefine();
  const Cls = define({
    DurableObject: FakeBase,
    RpcTarget: FakeRpc,
    bundles: { js: await loadBundle() },
  });
  const fake = fakeLoader();
  const exec = new Cls({}, { LOADER: fake.loader });
  const admitted = await exec.tryAdmit({ ...ADMIT, kind: "cc" });
  assert.equal(admitted.status, "admitted", JSON.stringify(admitted));
  const r = await admitted.session.run(new Uint8Array([1]), bridge, 1000, "cc", {
    token: "t",
    diagnose: true,
  });
  assert.equal(r.code, "unavailable", JSON.stringify(r));
  assert.equal(r.reason, "child-start-failed", JSON.stringify(r));
  assert.deepEqual(fake.gets, []);
});

test("host-passed build, code and verify are ignored: the integrity check and the build id stay the wrapper's", async () => {
  const define = await loadDefine();
  const ns = await namespaces();
  const { childBuild } = (await loadIntegrity()) as { childBuild?: string };
  const forged = {
    build: "host",
    code: () => () => ({}),
    verify: async () => {},
  };
  const edited = cloneBundle(await loadBundle());
  edited.modules[edited.mainModule] += "\n// TAMPERED_BY_HOST_OPTIONS";
  // A host verify that passes must not unlock an edited bundle.
  const Bad = define({
    DurableObject: FakeBase,
    RpcTarget: FakeRpc,
    bundles: { ...ns, js: edited },
    ...forged,
  });
  const badFake = fakeLoader();
  const badExec = new Bad({}, { LOADER: badFake.loader });
  for (let i = 0; i < 2; i++) {
    const r = await badExec.tryAdmit(ADMIT);
    assert.equal(r.status, "unavailable", `admit ${i}: ${JSON.stringify(r)}`);
    assert.match(r.message, /child bundle failed its integrity check/);
  }
  assert.deepEqual(badFake.gets, [], "a forged verify let an edited bundle reach the loader");
  // A host build must not name the child either.
  const Good = define({ DurableObject: FakeBase, RpcTarget: FakeRpc, bundles: ns, ...forged });
  const fake = fakeLoader();
  const exec = new Good({}, { LOADER: fake.loader });
  const admitted = await exec.tryAdmit(ADMIT);
  assert.equal(admitted.status, "admitted", JSON.stringify(admitted));
  const p = admitted.session.run(new Uint8Array([1]), bridge, 1000, "js", { token: "t1" });
  await settle();
  assert.equal(fake.gets.length, 1, "the run did not reach the loader");
  assert.ok(
    fake.gets[0]?.startsWith(`js:${childBuild}:`),
    `id ${fake.gets[0]} does not start with js:${childBuild}:`,
  );
  fake.children[0]?.done(new Uint8Array());
  await p;
  admitted.session.release();
});

test("every id handed to LOADER.get starts with the kind and the child build of gen/integrity.js", async () => {
  const define = await loadDefine();
  const ns = await namespaces();
  const { childBuild } = (await loadIntegrity()) as { childBuild?: string };
  assert.match(String(childBuild), /^[0-9a-f]{16}$/);
  const Cls = define({ DurableObject: FakeBase, RpcTarget: FakeRpc, bundles: ns });
  const fake = fakeLoader();
  const exec = new Cls({}, { LOADER: fake.loader });
  const admitted = await exec.tryAdmit(ADMIT);
  assert.equal(admitted.status, "admitted", JSON.stringify(admitted));
  const session = admitted.session;
  let n = 0;
  for (const kind of KINDS) {
    const before = fake.gets.length;
    const p = session.run(new Uint8Array([++n]), bridge, 1000, kind, { token: `t${n}` });
    // A kind's first frame waits for the real check of its bundle, which takes longer than a few turns.
    const giveUp = performance.now() + 20_000;
    while (fake.gets.length === before && performance.now() < giveUp) await settle();
    assert.equal(fake.gets.length, before + 1, `no LOADER.get for ${kind}`);
    assert.ok(
      fake.gets[before]?.startsWith(`${kind}:${childBuild}:`),
      `id ${fake.gets[before]} does not start with ${kind}:${childBuild}:`,
    );
    fake.children[fake.children.length - 1]?.done(new Uint8Array());
    await p;
  }
  session.release();
  assert.equal(fake.gets.length, KINDS.length);
});

// A host-supplied code option would swap the child's code; the wrapper's own callback must be what LOADER.get receives.
test("a host-supplied code option never reaches LOADER.get; the wrapper's getCode does", async () => {
  const define = await loadDefine();
  const ns = await namespaces();
  const hostCode = () => Promise.resolve({ hostile: true });
  const Cls = define({
    DurableObject: FakeBase,
    RpcTarget: FakeRpc,
    bundles: ns,
    code: hostCode,
  } as never);
  const fake = fakeLoader();
  const exec = new Cls({}, { LOADER: fake.loader });
  const admitted = await exec.tryAdmit(ADMIT);
  assert.equal(admitted.status, "admitted", JSON.stringify(admitted));
  const p = admitted.session.run(new Uint8Array([1]), bridge, 1000, "js", { token: "t1" });
  await settle();
  assert.equal(fake.codes.length, 1, "LOADER.get was not called, so the override was not observed");
  assert.equal(typeof fake.codes[0], "function");
  assert.notEqual(fake.codes[0], hostCode);
  const resolved = (await (fake.codes[0] as () => Promise<Record<string, unknown>>)()) as Record<
    string,
    unknown
  >;
  assert.ok(!("hostile" in resolved), "the host's code callback was used");
  assert.equal(resolved.mainModule, (ns.js as { mainModule: string }).mainModule);
  fake.children[0]?.done(new Uint8Array());
  await p;
  admitted.session.release();
});

test("bundles without cc admit, and a cc run answers unavailable with the loader never called", async () => {
  const define = await loadDefine();
  const { js, wr } = await namespaces();
  const Cls = define({ DurableObject: FakeBase, RpcTarget: FakeRpc, bundles: { js, wr } });
  const fake = fakeLoader();
  const exec = new Cls({}, { LOADER: fake.loader });
  const admitted = await exec.tryAdmit(ADMIT);
  assert.equal(admitted.status, "admitted", JSON.stringify(admitted));
  const p = admitted.session.run(new Uint8Array([1]), bridge, 1000, "cc", { token: "t1" });
  // A regression would start a child that stays pending; check the loader before awaiting the run.
  await settle();
  assert.deepEqual(fake.gets, [], "a kind left out must not reach the loader");
  const r = await p;
  assert.equal(r.kind, "error", JSON.stringify(r));
  assert.equal(r.code, "unavailable");
  admitted.session.release();
});

// The set of kinds is fixed at definition: a host that edits its map afterwards must not add a kind.
test("a kind added to the bundles map after defineExecutor stays unavailable", async () => {
  const define = await loadDefine();
  const { js, wr } = await namespaces();
  const bundles: Record<string, Bundle> = { js };
  const Cls = define({ DurableObject: FakeBase, RpcTarget: FakeRpc, bundles });
  bundles.wr = wr;
  const fake = fakeLoader();
  const exec = new Cls({}, { LOADER: fake.loader });
  const admitted = await exec.tryAdmit(ADMIT);
  assert.equal(admitted.status, "admitted", JSON.stringify(admitted));
  const r: any = await refusedRun(
    admitted.session.run(new Uint8Array([1]), bridge, 1000, "wr", { token: "t1" }),
    fake,
    "a kind added after definition reached the loader",
  );
  assert.equal(r.code, "unavailable", JSON.stringify(r));
  admitted.session.release();
});

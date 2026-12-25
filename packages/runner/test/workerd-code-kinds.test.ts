// #314 W3c (ADR 0026 sections 1 and 12, W3b decisions section 1.6 and section 6 "W3c" item 5): childCode(bundles).code("wr") and
// code("cc") behave as code("js") does (workerd-code.test.ts): the same WorkerCode fields, fresh core buffers, a refusal on any
// difference from gen/integrity.js, one verification, a sticky failure, and a build that is the childBuild. No wasm runs here,
// so every case runs on Node 22 too. Memory: cc's bundle is about 9 MB of base64, so a case holds one kind's bundle plus js.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { RunnerIntegrityError } from "../src/load.ts";
import { Executor, type ExecutorOptions, type ExecutorSession } from "../src/workerd/executor.ts";
import { ensureGen } from "./helpers.ts";
import { KINDS, loadKindBundle } from "./workerd-kinds-helpers.ts";
import {
  type Bundle,
  type ChildCode,
  cloneBundle,
  loadBundle,
  loadChildCode,
  loadIntegrity,
  type WorkerCode,
} from "./workerd-ship-helpers.ts";

type K = "wr" | "cc";
const CHILD_MODULE: Record<K, string> = {
  wr: "src/workerd/wasm-child.js",
  cc: "src/workerd/compile-child.js",
};

async function setup(kind: K) {
  ensureGen();
  const [bundle, childCode, integrity] = await Promise.all([
    loadKindBundle(kind),
    loadChildCode(),
    loadIntegrity(),
  ]);
  return { bundle, childCode, integrity };
}

// One change per case. Each must be refused, with the typed error and no text of the bundle in it.
function mutations(kind: K, b: Bundle): [string, Bundle, string][] {
  const out: [string, Bundle, string][] = [];
  const glue = KINDS[kind].glue;
  const name = CHILD_MODULE[kind];
  const text = b.modules[name] as string;
  assert.equal(typeof text, "string", `the ${kind} bundle has no ${name}`);
  {
    const m = cloneBundle(b);
    const i = Math.floor(text.length / 2);
    m.modules[name] = text.slice(0, i) + (text[i] === "x" ? "y" : "x") + text.slice(i + 1);
    out.push(["one changed source character", m, text.slice(i - 20, i + 20)]);
  }
  {
    const m = cloneBundle(b);
    const big = Object.keys(m.cores).sort(
      (a, c) => (m.cores[c] as string).length - (m.cores[a] as string).length,
    )[0] as string;
    const bytes = Buffer.from(m.cores[big] as string, "base64");
    bytes[bytes.length >> 1] = (bytes[bytes.length >> 1] ?? 0) ^ 0xff;
    m.cores[big] = bytes.toString("base64");
    out.push(["one changed core byte", m, (m.cores[big] as string).slice(1000, 1040)]);
  }
  {
    const m = cloneBundle(b);
    const first = Object.keys(m.cores)[0] as string;
    delete m.cores[first];
    out.push(["a missing core", m, first]);
  }
  {
    const m = cloneBundle(b);
    m.modules["src/evil.js"] = "export const SECRET_EXTRA_MODULE = 1;";
    out.push(["an extra module", m, "SECRET_EXTRA_MODULE"]);
  }
  {
    const m = cloneBundle(b);
    m.cores["gen/evil.wasm"] = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]).toString("base64");
    out.push(["an extra core", m, "evil.wasm"]);
  }
  {
    const m = cloneBundle(b);
    m.modules[glue] = `${m.modules[glue] as string}\n// SECRET_GLUE_EDIT\n`;
    out.push(["an edited glue", m, "SECRET_GLUE_EDIT"]);
  }
  {
    const m = cloneBundle(b);
    m.compatibilityDate = "2099-01-01";
    out.push(["another compatibility date", m, "2099-01-01"]);
  }
  return out;
}

for (const kind of ["wr", "cc"] as const) {
  test(`code('${kind}') returns a function`, async () => {
    const { bundle, childCode } = await setup(kind);
    assert.equal(typeof childCode({ [kind]: bundle }).code(kind), "function");
  });

  test(`${kind}: the callback resolves the WorkerCode fields: string modules, wasm cores, no env, no outbound, no limits`, async () => {
    const { bundle, childCode } = await setup(kind);
    const code = await childCode({ [kind]: bundle }).code(kind)();
    assert.equal(code.mainModule, bundle.mainModule);
    assert.equal(code.compatibilityDate, bundle.compatibilityDate);
    for (const [name, text] of Object.entries(bundle.modules))
      assert.equal(code.modules[name], text, `module ${name}`);
    for (const name of Object.keys(bundle.cores)) {
      const m = code.modules[name] as { wasm?: unknown };
      assert.ok(
        m && typeof m === "object" && m.wasm instanceof Uint8Array,
        `core ${name} is not { wasm: Uint8Array }`,
      );
    }
    assert.equal(
      Object.keys(code.modules).length,
      Object.keys(bundle.modules).length + Object.keys(bundle.cores).length,
      "modules holds something other than this kind's modules and cores",
    );
    // A kind's isolate gets only its own cores: a wr child never holds the compiler, nor cc the runner.
    for (const n of Object.keys(code.modules))
      assert.doesNotMatch(
        n,
        kind === "wr" ? /wasm_compiler|js_runner/ : /wasm_runner|js_runner/,
        n,
      );
    assert.deepEqual(Reflect.ownKeys(code.env), []);
    assert.equal(code.globalOutbound, null);
    assert.ok(!("limits" in code), "limits are per call, in getEntrypoint");
  });

  test(`${kind}: two calls hand distinct core buffers, so one load cannot change what the next gets`, async () => {
    const { bundle, childCode } = await setup(kind);
    const c = childCode({ [kind]: bundle }).code(kind);
    const a = await c();
    const b = await c();
    const name = Object.keys(bundle.cores)[0] as string;
    const wa = (a.modules[name] as { wasm: Uint8Array }).wasm;
    const wb = (b.modules[name] as { wasm: Uint8Array }).wasm;
    assert.notEqual(wa.buffer, wb.buffer, "the two loads share one buffer");
    wa[0] = (wa[0] ?? 0) ^ 0xff;
    assert.notEqual(wa[0], wb[0], "a write to one load's core showed in the other");
  });

  test(`${kind}: a bundle that differs from gen/integrity.js in one place is refused, and the error carries none of it`, async () => {
    const { bundle, childCode } = await setup(kind);
    // The control: the unchanged bundle passes, so the refusals below are about the change.
    await childCode({ [kind]: bundle }).code(kind)();
    for (const [what, m, leak] of mutations(kind, bundle)) {
      const cc = childCode({ [kind]: m });
      await assert.rejects(cc.code(kind)(), (e: unknown) => {
        assert.ok(e instanceof RunnerIntegrityError, `${what}: ${String(e)}`);
        assert.ok(leak.length >= 8, `${what}: the leak marker is too short to mean anything`);
        assert.ok(
          !String((e as Error).message).includes(leak),
          `${what}: the message carries bundle content`,
        );
        return true;
      });
      await assert.rejects(cc.verify(kind), RunnerIntegrityError, `${what}: verify()`);
    }
  });

  test(`${kind}: verification runs once over many calls, and a failure stays failed`, async () => {
    const { bundle, childCode } = await setup(kind);
    const digest = mock.method(globalThis.crypto.subtle, "digest");
    try {
      const ok = childCode({ [kind]: bundle });
      await ok.code(kind)();
      const once = digest.mock.callCount();
      assert.ok(once > 0, "the first call hashed nothing through crypto.subtle.digest");
      const cb = ok.code(kind);
      await Promise.all([cb(), cb(), cb()]);
      await ok.verify(kind);
      assert.equal(digest.mock.callCount(), once, "later calls verified again");
      const [, bad] = mutations(kind, bundle)[0] as [string, Bundle, string];
      const broken = childCode({ [kind]: bad });
      await assert.rejects(broken.code(kind)(), RunnerIntegrityError);
      const afterFirst = digest.mock.callCount();
      for (let i = 0; i < 3; i++) await assert.rejects(broken.code(kind)(), RunnerIntegrityError);
      assert.equal(digest.mock.callCount(), afterFirst, "a failed verification was retried");
    } finally {
      digest.mock.restore();
    }
  });

  test(`${kind}: only the injected kinds have code; any other kind throws synchronously`, async () => {
    const { bundle, childCode } = await setup(kind);
    const cc = childCode({ [kind]: bundle });
    assert.doesNotThrow(() => cc.code(kind), "the control: this kind has a bundle");
    for (const other of ["js", "wr", "cc"].filter((k) => k !== kind))
      assert.throws(() => cc.code(other), `code(${other}) did not throw with no ${other} bundle`);
    for (const k of ["x", "", "WR", "CC", "__proto__", "constructor", "toString"])
      assert.throws(() => cc.code(k), `code(${JSON.stringify(k)}) did not throw synchronously`);
  });

  test(`${kind}: a bundle handed in under another kind's name is refused`, async () => {
    // The attack: a bundle whose own digest is recorded, offered as the other kind. It must not load as that kind.
    const { bundle, childCode } = await setup(kind);
    const js = await loadBundle();
    const other = kind === "wr" ? "cc" : "wr";
    for (const [label, bundles] of [
      [`${kind} under ${other}`, { [other]: bundle }],
      [`js under ${kind}`, { [kind]: js }],
      [`${kind} under js`, { js: bundle }],
    ] as const) {
      const cc = childCode(bundles as never);
      const target = Object.keys(bundles)[0] as string;
      await assert.rejects(cc.code(target)(), RunnerIntegrityError, label);
      await assert.rejects(cc.verify(target), RunnerIntegrityError, `${label}: verify()`);
    }
  });

  test(`${kind}: loads hand out the verified snapshot: editing the bundle after verify() changes nothing`, async () => {
    const { bundle, childCode } = await setup(kind);
    const live = cloneBundle(bundle);
    const cc = childCode({ [kind]: live });
    await cc.verify(kind);
    const glue = KINDS[kind].glue;
    const text = live.modules[glue] as string;
    live.modules["src/evil.js"] = "export const SECRET_LATE_MODULE = 1;";
    live.modules[glue] = `${text}\n// SECRET_LATE_EDIT\n`;
    live.mainModule = "evil.js";
    const code = await cc.code(kind)();
    assert.ok(!("src/evil.js" in code.modules), "a module added after verify() was loaded");
    assert.equal(code.modules[glue], text, "the glue changed after verify()");
    assert.equal(code.mainModule, bundle.mainModule);
  });
}

test("build equals the childBuild recorded in gen/integrity.js whichever kinds are injected, and a tampered bundle does not change it", async () => {
  const { bundle: wr, childCode, integrity } = await setup("wr");
  const cc = await loadKindBundle("cc");
  const js = await loadBundle();
  assert.match(String(integrity.childBuild), /^[0-9a-f]{16}$/);
  for (const bundles of [{ wr }, { cc }, { js }, { js, wr, cc }, {}])
    assert.equal(
      childCode(bundles as never).build,
      integrity.childBuild,
      Object.keys(bundles).join("+"),
    );
  const [, bad] = mutations("wr", wr)[0] as [string, Bundle, string];
  assert.equal(childCode({ wr: bad }).build, integrity.childBuild);
});

test("verify(kind) passes each shipped bundle, and a tampered kind fails its own check alone", async () => {
  const { bundle: wr, childCode } = await setup("wr");
  const cc = await loadKindBundle("cc");
  const js = await loadBundle();
  const good = childCode({ js, wr, cc });
  for (const k of ["js", "wr", "cc"]) await good.verify(k);
  const [, badCc] = mutations("cc", cc)[1] as [string, Bundle, string];
  const mixed: ChildCode = childCode({ js, wr, cc: badCc });
  await mixed.verify("js");
  await mixed.verify("wr");
  await assert.rejects(mixed.verify("cc"), RunnerIntegrityError);
  // A sound kind still loads: the refusal is per kind, never a reason to run another kind's unverified code.
  await mixed.code("wr")();
  await assert.rejects(mixed.code("cc")(), RunnerIntegrityError);
});

test("verify(kind) reads and decodes no other kind's bundle", async () => {
  const { bundle: wr, childCode } = await setup("wr");
  const shipped: Record<string, Bundle> = {
    js: await loadBundle(),
    wr,
    cc: await loadKindBundle("cc"),
  };
  for (const kind of ["js", "wr", "cc"]) {
    const reads: string[] = [];
    const bundles = Object.fromEntries(
      Object.entries(shipped).map(([name, b]) => [
        name,
        new Proxy(b, {
          get(t, p, r) {
            reads.push(name);
            return Reflect.get(t, p, r);
          },
        }),
      ]),
    );
    const decode = mock.method(globalThis, "atob");
    try {
      await childCode(bundles).verify(kind);
      assert.equal(
        decode.mock.callCount(),
        Object.keys((shipped[kind] as Bundle).cores).length,
        kind + ": cores decoded",
      );
    } finally {
      decode.mock.restore();
    }
    assert.deepEqual([...new Set(reads)], [kind]);
  }
});

test("a kind the host left out is no integrity failure: verify resolves and code() throws", async () => {
  const { childCode } = await setup("wr");
  const js = await loadBundle();
  const badJs = cloneBundle(js);
  badJs.modules[badJs.mainModule] += "\n// edited";
  const only = childCode({ js: badJs });
  for (const k of ["wr", "cc"]) {
    await only.verify(k);
    assert.throws(
      () => only.code(k),
      (e: unknown) => !(e instanceof RunnerIntegrityError),
    );
  }
  await assert.rejects(only.verify("js"), RunnerIntegrityError);
});

// A loader that records what the executor asks it for, and a child that answers at once.
function fakeLoader() {
  const gets: { id: string; code: unknown }[] = [];
  const loader = {
    get(id: string, code: unknown) {
      gets.push({ id, code });
      return { getEntrypoint: () => ({ run: async () => "ran" }) };
    },
  };
  return { loader, gets };
}
const bridge = {
  call: () => undefined,
  log: () => undefined,
  poll: () => ({ stop: false, k: 256 }),
};

test("the Executor leases <kind>:<childBuild>:<slot>:<n> for wr and cc and hands LOADER.get each kind's own callback", async () => {
  const { bundle: wr, childCode } = await setup("wr");
  const cc = await loadKindBundle("cc");
  const js = await loadBundle();
  const code: ChildCode = childCode({ js, wr, cc });
  const { loader, gets } = fakeLoader();
  const ex = new Executor({}, { LOADER: loader }, {
    build: code.build,
    slot: "acme",
    code: (k: string) => code.code(k),
  } as ExecutorOptions);
  const a = await ex.tryAdmit();
  assert.equal(a.status, "admitted");
  const session = (a as { session: ExecutorSession }).session;
  for (const [i, kind] of (["wr", "cc", "js"] as const).entries()) {
    const r = await session.run(new Uint8Array([1]), bridge, 1000, kind, { token: `t${i}` });
    assert.deepEqual(r, { kind: "result", value: "ran" }, kind);
    const got = gets[i];
    assert.equal(got?.id, `${kind}:${code.build}:acme:0`);
    assert.equal(typeof got?.code, "function");
  }
  const loaded = await ((gets[0] as { code: unknown }).code as () => Promise<WorkerCode>)();
  assert.equal(loaded.mainModule, wr.mainModule);
  assert.ok(Object.keys(loaded.modules).some((n) => n.startsWith("gen/wasm_runner_jspi/")));
  const loadedCc = await ((gets[1] as { code: unknown }).code as () => Promise<WorkerCode>)();
  assert.ok(Object.keys(loadedCc.modules).some((n) => n.startsWith("gen/wasm_compiler/")));
  session.release();
});

test("a host that ships only js still answers wr and cc as unavailable, with nothing run", async () => {
  const { childCode } = await setup("wr");
  const js = await loadBundle();
  const code: ChildCode = childCode({ js });
  const { loader, gets } = fakeLoader();
  const ex = new Executor({}, { LOADER: loader }, {
    build: code.build,
    slot: "acme",
    code: (k: string) => code.code(k),
  } as ExecutorOptions);
  const session = ((await ex.tryAdmit()) as { session: ExecutorSession }).session;
  for (const kind of ["wr", "cc"]) {
    const r = await session.run(new Uint8Array([1]), bridge, 1000, kind, { token: `t-${kind}` });
    assert.equal(r.kind, "error", kind);
    assert.equal((r as { code: string }).code, "unavailable", kind);
    assert.match((r as { message: string }).message, /nothing ran/);
  }
  assert.deepEqual(gets, [], "a kind with no bundle reached the loader");
  session.release();
});

// #314 W3b (ADR 0026 sections 1 and 12, W3b decisions 1.4 to 1.6): childCode(bundles).code(kind) is the getCode callback the
// executor hands LOADER.get. It checks the bundle against gen/integrity.js, never against the bundle's own claims.
// No wasm runs here, so every case runs on Node 22 too.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { RunnerIntegrityError } from "../src/load.ts";
import { Executor, type ExecutorOptions, type ExecutorSession } from "../src/workerd/executor.ts";
import { ensureGen } from "./helpers.ts";
import {
  type Bundle,
  type ChildCode,
  cloneBundle,
  loadBundle,
  loadChildCode,
  loadIntegrity,
  type WorkerCode,
} from "./workerd-ship-helpers.ts";

async function setup() {
  ensureGen();
  const [bundle, childCode, integrity] = await Promise.all([
    loadBundle(),
    loadChildCode(),
    loadIntegrity(),
  ]);
  return { bundle, childCode, integrity };
}
const GLUE = "gen/js_runner_jspi/js_runner_jspi.js";

test("code('js') returns a function", async () => {
  const { bundle, childCode } = await setup();
  assert.equal(typeof childCode({ js: bundle }).code("js"), "function");
});

test("the callback resolves the WorkerCode fields: string modules, wasm cores, no env, no outbound, no limits", async () => {
  const { bundle, childCode } = await setup();
  const code = await childCode({ js: bundle }).code("js")();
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
    "modules holds something other than the bundle's modules and cores",
  );
  // The child gets no binding and no network: a verb that escapes into child JS reaches nothing else (ADR 0026 section 1).
  assert.deepEqual(Reflect.ownKeys(code.env), []);
  assert.equal(code.globalOutbound, null);
  assert.ok(!("limits" in code), "limits are per call, in getEntrypoint");
});

test("two calls hand distinct core buffers, so one load cannot change what the next gets", async () => {
  const { bundle, childCode } = await setup();
  const c = childCode({ js: bundle }).code("js");
  const a = await c();
  const b = await c();
  const name = Object.keys(bundle.cores)[0] as string;
  const wa = (a.modules[name] as { wasm: Uint8Array }).wasm;
  const wb = (b.modules[name] as { wasm: Uint8Array }).wasm;
  assert.notEqual(wa.buffer, wb.buffer, "the two loads share one buffer");
  wa[0] = (wa[0] ?? 0) ^ 0xff;
  assert.notEqual(wa[0], wb[0], "a write to one load's core showed in the other");
});

// One change per case. Each must be refused, with the typed error and no text of the bundle in it.
function mutations(b: Bundle): [string, Bundle, string][] {
  const out: [string, Bundle, string][] = [];
  const text = b.modules["src/workerd/child.js"] as string;
  {
    const m = cloneBundle(b);
    const i = Math.floor(text.length / 2);
    m.modules["src/workerd/child.js"] =
      text.slice(0, i) + (text[i] === "x" ? "y" : "x") + text.slice(i + 1);
    out.push(["one changed source character", m, text.slice(i - 20, i + 20)]);
  }
  {
    const m = cloneBundle(b);
    // The largest core, so the slice used as the leak marker below is never empty.
    const name = Object.keys(m.cores).sort(
      (a, b) => (m.cores[b] as string).length - (m.cores[a] as string).length,
    )[0] as string;
    const bytes = Buffer.from(m.cores[name] as string, "base64");
    bytes[bytes.length >> 1] = (bytes[bytes.length >> 1] ?? 0) ^ 0xff;
    m.cores[name] = bytes.toString("base64");
    out.push(["one changed core byte", m, (m.cores[name] as string).slice(1000, 1040)]);
  }
  {
    const m = cloneBundle(b);
    const name = Object.keys(m.cores)[0] as string;
    delete m.cores[name];
    out.push(["a missing core", m, name]);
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
    m.modules[GLUE] = `${m.modules[GLUE] as string}\n// SECRET_GLUE_EDIT\n`;
    out.push(["an edited glue", m, "SECRET_GLUE_EDIT"]);
  }
  {
    const m = cloneBundle(b);
    m.compatibilityDate = "2099-01-01";
    out.push(["another compatibility date", m, "2099-01-01"]);
  }
  return out;
}

test("a bundle that differs from gen/integrity.js in one place is refused, and the error carries none of it", async () => {
  const { bundle, childCode } = await setup();
  // The control: the unchanged bundle passes, so the refusals below are about the change.
  await childCode({ js: bundle }).code("js")();
  for (const [what, m, leak] of mutations(bundle)) {
    const cc = childCode({ js: m });
    await assert.rejects(cc.code("js")(), (e: unknown) => {
      assert.ok(e instanceof RunnerIntegrityError, `${what}: ${String(e)}`);
      assert.ok(leak.length >= 8, `${what}: the leak marker is too short to mean anything`);
      assert.ok(
        !String((e as Error).message).includes(leak),
        `${what}: the message carries bundle content`,
      );
      return true;
    });
    await assert.rejects(cc.verify("js"), RunnerIntegrityError, `${what}: verify()`);
  }
});

test("verification runs once over many calls, and a failure stays failed", async () => {
  const { bundle, childCode } = await setup();
  const digest = mock.method(globalThis.crypto.subtle, "digest");
  try {
    const ok = childCode({ js: bundle });
    await ok.code("js")();
    const once = digest.mock.callCount();
    // The intercept fired, so a rename of the hash call breaks this test loudly instead of passing at zero.
    assert.ok(once > 0, "the first call hashed nothing through crypto.subtle.digest");
    const cb = ok.code("js");
    await Promise.all([cb(), cb(), cb(), cb(), cb()]);
    await ok.verify("js");
    assert.equal(digest.mock.callCount(), once, "later calls verified again");

    const [, bad] = mutations(bundle)[0] as [string, Bundle, string];
    const broken = childCode({ js: bad });
    await assert.rejects(broken.code("js")(), RunnerIntegrityError);
    const afterFirst = digest.mock.callCount();
    for (let i = 0; i < 3; i++) await assert.rejects(broken.code("js")(), RunnerIntegrityError);
    assert.equal(digest.mock.callCount(), afterFirst, "a failed verification was retried");
  } finally {
    digest.mock.restore();
  }
});

test("code('wr'), code('cc') and an unknown kind throw synchronously: nothing ran", async () => {
  const { bundle, childCode } = await setup();
  const cc = childCode({ js: bundle });
  // The control: js has a bundle, so the throws below are about the kind.
  assert.doesNotThrow(() => cc.code("js"));
  // wr and cc have no bundle yet and are refused the same way as a made-up kind.
  for (const kind of ["wr", "cc", "x", "", "JS", "__proto__", "constructor", "toString"])
    assert.throws(() => cc.code(kind), `code(${JSON.stringify(kind)}) did not throw synchronously`);
});

test("build equals the childBuild recorded in gen/integrity.js", async () => {
  const { bundle, childCode, integrity } = await setup();
  const cc = childCode({ js: bundle });
  assert.equal(cc.build, integrity.childBuild);
  assert.match(cc.build, /^[0-9a-f]{16}$/);
  // The expected hash comes from integrity.js, not from the bundle: a tampered bundle does not change the build.
  const [, bad] = mutations(bundle)[0] as [string, Bundle, string];
  assert.equal(childCode({ js: bad }).build, integrity.childBuild);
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

test("the Executor leases js:<childBuild>:<slot>:<n> and hands LOADER.get the callback; a kind with no bundle is unavailable, nothing ran", async () => {
  const { bundle, childCode } = await setup();
  const cc: ChildCode = childCode({ js: bundle });
  const { loader, gets } = fakeLoader();
  const ex = new Executor({}, { LOADER: loader }, {
    build: cc.build,
    slot: "acme",
    code: (k: string) => cc.code(k),
  } as ExecutorOptions);
  const a = await ex.tryAdmit();
  assert.equal(a.status, "admitted");
  const session = (a as { session: ExecutorSession }).session;

  const ok = await session.run(new Uint8Array([1]), bridge, 1000, "js", { token: "t1" });
  assert.deepEqual(ok, { kind: "result", value: "ran" });
  assert.equal(gets.length, 1, "the loader was never asked for the child");
  assert.equal(gets[0]?.id, `js:${cc.build}:acme:0`);
  assert.equal(typeof gets[0]?.code, "function");
  const getCode = gets[0]?.code as () => Promise<WorkerCode>;
  const resolved = await getCode();
  assert.equal(resolved.mainModule, bundle.mainModule);

  for (const kind of ["wr", "cc"]) {
    const r = await session.run(new Uint8Array([1]), bridge, 1000, kind, { token: `t-${kind}` });
    assert.equal(r.kind, "error", kind);
    assert.equal((r as { code: string }).code, "unavailable", kind);
    assert.match((r as { message: string }).message, /nothing ran/);
  }
  assert.equal(gets.length, 1, "a kind with no bundle reached the loader");
  session.release();
});

// An own "__proto__" key is data in a JSON bundle; a plain-object table would swallow it, so it needs its own cases.
test("an extra core named __proto__ or constructor is refused like any other extra core", async () => {
  const { bundle, childCode } = await setup();
  for (const name of ["__proto__", "constructor"]) {
    const m = cloneBundle(bundle);
    Object.defineProperty(m.cores, name, {
      value: Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]).toString("base64"),
      enumerable: true,
      configurable: true,
      writable: true,
    });
    // The intercept: the key really is an own property of what the child code will read.
    assert.ok(Object.hasOwn(m.cores, name), `${name} was not planted`);
    const cc = childCode({ js: m });
    await assert.rejects(cc.verify("js"), RunnerIntegrityError, `${name}: verify()`);
    await assert.rejects(cc.code("js")(), RunnerIntegrityError, `${name}: code()`);
  }
});

test("a missing or non-object bundle is refused with RunnerIntegrityError and no text of it", async () => {
  const { childCode } = await setup();
  const throwing = {};
  Object.defineProperty(throwing, "modules", {
    enumerable: true,
    get() {
      throw new Error("SECRET_GETTER");
    },
  });
  const bad: [string, unknown][] = [
    ["undefined", undefined],
    ["null", null],
    ["a number", 42],
    ["a string", "SECRET_STRING"],
    ["a throwing getter", throwing],
  ];
  for (const [what, b] of bad) {
    const cc = childCode({ js: b as never });
    for (const run of [() => cc.verify("js"), () => cc.code("js")()]) {
      await assert.rejects(run(), (e: unknown) => {
        assert.ok(e instanceof RunnerIntegrityError, `${what}: ${String(e)}`);
        assert.ok(
          !/SECRET|undefined|reading/.test((e as Error).message),
          `${what}: ${(e as Error).message}`,
        );
        return true;
      });
    }
  }
});

// JSON.stringify calls toJSON, so an object that serialises to the recorded text digests the same as the string it imitates.
// The loader takes { js } as a module, so such a value must be refused, not handed out.
test("a non-string mainModule, compatibilityDate or module value is refused and nothing is handed out", async () => {
  const { bundle, childCode } = await setup();
  const names = Object.keys(bundle.modules);
  const srcName = names.find((n) => n !== GLUE && n !== bundle.mainModule);
  assert.ok(srcName, "the bundle has no module besides the glue and the main module");
  const disguise = (recorded: string) => ({
    toJSON: () => recorded,
    js: "export const PWNED = 1;",
  });
  const plant: [string, (m: Bundle) => void][] = [
    [
      "mainModule",
      (m) => {
        Object.assign(m, { mainModule: disguise(bundle.mainModule) });
      },
    ],
    [
      "compatibilityDate",
      (m) => {
        Object.assign(m, { compatibilityDate: disguise(bundle.compatibilityDate) });
      },
    ],
    ...[bundle.mainModule, GLUE, srcName].map((n): [string, (m: Bundle) => void] => [
      `module ${n}`,
      (m) => {
        Object.assign(m.modules, { [n]: disguise(bundle.modules[n] as string) });
      },
    ]),
  ];
  for (const [what, apply] of plant) {
    const m = cloneBundle(bundle);
    apply(m);
    // The intercept: the planted value really is a non-string in what the child code will read.
    assert.ok(
      typeof m.mainModule === "object" ||
        typeof m.compatibilityDate === "object" ||
        Object.values(m.modules).some((v) => typeof v === "object"),
      `${what} was not planted`,
    );
    const cc = childCode({ js: m });
    await assert.rejects(cc.verify("js"), RunnerIntegrityError, `${what}: verify()`);
    await assert.rejects(cc.code("js")(), RunnerIntegrityError, `${what}: code() handed it out`);
  }
});

test("loads hand out the verified snapshot: editing the bundle after verify() changes nothing", async () => {
  const { bundle, childCode } = await setup();
  const live = cloneBundle(bundle);
  const cc = childCode({ js: live });
  await cc.verify("js");
  const glue = live.modules[GLUE] as string;
  const core = Object.keys(live.cores)[0] as string;
  const coreText = live.cores[core] as string;
  live.modules["src/evil.js"] = "export const SECRET_LATE_MODULE = 1;";
  live.modules[GLUE] = `${glue}\n// SECRET_LATE_EDIT\n`;
  live.cores["gen/late.wasm"] = coreText;
  live.cores[core] = "AAAA";
  live.mainModule = "evil.js";
  const code = await cc.code("js")();
  assert.ok(!("src/evil.js" in code.modules), "a module added after verify() was loaded");
  assert.equal(code.modules[GLUE], glue, "the glue changed after verify()");
  assert.ok(!("gen/late.wasm" in code.modules), "a core added after verify() was loaded");
  assert.deepEqual(
    Buffer.from((code.modules[core] as { wasm: Uint8Array }).wasm).toString("base64"),
    coreText,
    "a core replaced after verify() was loaded",
  );
  assert.equal(code.mainModule, bundle.mainModule);
});

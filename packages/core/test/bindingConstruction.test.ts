// ADR 0027 sections 1, 6 and 11: the options, their defaults, the store-pair checks and what discovery reports.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { createCore, memoryStore, type VerbStore } from "../src/index.ts";
import { problem, strictRig } from "./binding.helpers.ts";
import { aliceOperator } from "./dataPlane.helpers.ts";
import { deploy, discovery, rig } from "./deploy.helpers.ts";
import { BASE, fakeProvider, stubRunner } from "./helpers.ts";

const preempting = () => ({ ...stubRunner(), preempts: true });
const opts = (o: Record<string, unknown> = {}) => o as never;

// A store with one member hidden, as a host's own store without it would be.
function without<T extends object>(store: T, key: string): T {
  return new Proxy(store, {
    get(t, k) {
      if (k === key) return undefined;
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
    has: (t, k) => k !== key && Reflect.has(t, k),
  });
}

// A memory pair with one member of either store hidden; `anchors` still names the objects the core receives, so
// the member is the only thing wrong with the pair.
function pairWithout(hide: { objects?: string; verbs?: string }) {
  const m = memoryStore();
  const objects = hide.objects ? without(m.objects, hide.objects) : m.objects;
  const verbs = new Proxy(hide.verbs ? without(m.verbs, hide.verbs) : m.verbs, {
    get(t, k) {
      // hiding `anchors` must really hide it; otherwise it names the objects the core receives
      if (k === "anchors") return hide.verbs === "anchors" ? undefined : objects;
      const v = Reflect.get(t, k);
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as VerbStore;
  return { objects, verbs, artifacts: m.artifacts };
}

const build = (over: Record<string, unknown> = {}, provider = fakeProvider()) =>
  createCore({
    basePath: BASE,
    runner: preempting(),
    etagKey: "binding-key-padded-to-32-bytes-or-more",
    principal: provider,
    ...memoryStore(),
    ...(over as object),
  } as never);

afterEach(() => mock.restoreAll());

describe("objectBinding: defaults (ADR 0027 section 1)", () => {
  it("is strict with a configured provider: a deploy with no anchor is 409 object-binding", async () => {
    const r = strictRig();
    await problem(await deploy(r, "pets:feed", { as: "alice" }), 409, "object-binding");
  });

  it("is implicit with no authentication: a deploy needs no anchor", async () => {
    const r = rig({ configured: false, noAnchors: true });
    const res = await deploy(r, "pets:feed");
    assert.equal(res.status, 201, await res.clone().text());
  });

  it("an explicit strict with no authentication needs the anchor to exist, and nothing more", async () => {
    const r = rig({ configured: false, noAnchors: true, objectBinding: "strict" });
    await problem(await deploy(r, "pets:feed"), 409, "object-binding");
    assert.equal((await r.call("PUT", "/pets", { body: {} })).status, 201);
    assert.equal((await deploy(r, "pets:feed")).status, 201);
  });

  it("an explicit implicit with a configured provider binds nothing", async () => {
    mock.method(console, "warn", () => {});
    const r = rig({ noAnchors: true, objectBinding: "implicit" });
    assert.equal((await deploy(r, "pets:feed", { as: "alice" })).status, 201);
  });
});

describe("objectBinding: the warning on an explicit implicit (ADR 0027 section 1)", () => {
  const bindingWarnings = (w: ReturnType<typeof mock.method>) =>
    w.mock.calls.filter((c) => /objectBinding/.test(String(c.arguments[0])));

  it("logs one warning that names the option when a configured provider runs implicit", () => {
    const w = mock.method(console, "warn", () => {});
    build({ objectBinding: "implicit" });
    assert.equal(bindingWarnings(w).length, 1);
    assert.match(String(bindingWarnings(w)[0]?.arguments[0]), /strict/);
  });

  it("logs nothing for the strict default, an explicit strict, or implicit with no authentication", () => {
    const w = mock.method(console, "warn", () => {});
    build();
    build({ objectBinding: "strict" });
    build({ objectBinding: "implicit" }, fakeProvider(undefined, { configured: false }));
    build({}, fakeProvider(undefined, { configured: false }));
    assert.equal(bindingWarnings(w).length, 0);
  });
});

describe("objectBinding and operator: option validation (ADR 0027 section 1)", () => {
  for (const bad of ["loose", "", "STRICT", 1, true, null, {}]) {
    it(`refuses objectBinding ${JSON.stringify(bad)} with a TypeError naming the option`, () => {
      assert.throws(
        () => build({ objectBinding: bad }),
        (e: unknown) => e instanceof TypeError && /objectBinding/.test(e.message),
      );
    });
  }
  for (const bad of ["yes", 5, {}, true, null]) {
    it(`refuses an operator of ${JSON.stringify(bad)} with a TypeError naming the option`, () => {
      assert.throws(
        () => build({ operator: bad }),
        (e: unknown) => e instanceof TypeError && /operator/.test(e.message),
      );
    });
  }
  it("accepts both strings and a function", () => {
    mock.method(console, "warn", () => {});
    assert.doesNotThrow(() => build({ objectBinding: "strict" }));
    assert.doesNotThrow(() => build({ objectBinding: "implicit" }));
    assert.doesNotThrow(() => build({ operator: aliceOperator }));
  });
});

describe("strict checks the store pair at construction (ADR 0027 section 6 to 8)", () => {
  const missing: [string, { objects?: string; verbs?: string }][] = [
    ["putBound", { verbs: "putBound" }],
    ["anchors", { verbs: "anchors" }],
    ["anchored", { verbs: "anchored" }],
    ["foreignBelow", { objects: "foreignBelow" }],
  ];
  for (const [member, hide] of missing) {
    it(`a pair without ${member} is a TypeError naming it and the opt-out, by default and when strict is explicit`, () => {
      for (const over of [{}, { objectBinding: "strict" }]) {
        assert.throws(
          () => build({ ...pairWithout(hide), ...over }),
          (e: unknown) =>
            e instanceof TypeError &&
            new RegExp(member).test(e.message) &&
            /objectBinding.*implicit|implicit/.test(e.message),
          `${member} ${JSON.stringify(over)}`,
        );
      }
    });
    it(`the same pair constructs under objectBinding "implicit"`, () => {
      mock.method(console, "warn", () => {});
      assert.doesNotThrow(() => build({ ...pairWithout(hide), objectBinding: "implicit" }));
    });
  }

  it("a pair whose anchors is another store is a TypeError naming anchors", () => {
    const a = memoryStore();
    const b = memoryStore();
    assert.throws(
      () => build({ objects: b.objects, verbs: a.verbs, artifacts: a.artifacts }),
      (e: unknown) => e instanceof TypeError && /anchors/.test(e.message),
    );
  });

  it("the memory pair, as memoryStore returns it, constructs under strict", () => {
    assert.doesNotThrow(() => build({ objectBinding: "strict" }));
  });

  it("an unconfigured provider needs no foreignBelow (the guard applies with authentication)", () => {
    assert.doesNotThrow(() =>
      build(
        { ...pairWithout({ objects: "foreignBelow" }), objectBinding: "strict" },
        fakeProvider(undefined, { configured: false }),
      ),
    );
  });
});

describe("discovery reports the binding mode (ADR 0027 section 11)", () => {
  const service = async (r: ReturnType<typeof rig>) =>
    ((await (await discovery(r, "alice")).json()) as { service: Record<string, unknown> }).service;
  const features = (s: Record<string, unknown>) => s.features as string[];

  it("strict with a provider: objectBinding strict, object-binding and ancestor-creation-guard", async () => {
    const s = await service(strictRig());
    assert.equal(s.objectBinding, "strict");
    assert.ok(features(s).includes("object-binding"));
    assert.ok(features(s).includes("ancestor-creation-guard"));
  });

  it("strict with no authentication: object-binding without the guard", async () => {
    const s = await service(rig({ configured: false, objectBinding: "strict" }));
    assert.equal(s.objectBinding, "strict");
    assert.ok(features(s).includes("object-binding"));
    assert.ok(!features(s).includes("ancestor-creation-guard"));
  });

  it("implicit carries neither token, and objectBinding is absent or implicit", async () => {
    mock.method(console, "warn", () => {});
    for (const r of [rig({ objectBinding: "implicit" }), rig({ configured: false })]) {
      const s = await service(r);
      assert.ok(s.objectBinding === undefined || s.objectBinding === "implicit");
      assert.ok(!features(s).includes("object-binding"));
      assert.ok(!features(s).includes("ancestor-creation-guard"));
    }
  });
});

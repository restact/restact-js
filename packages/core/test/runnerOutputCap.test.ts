// The output cap a driver enforces is advertised for the verbs it holds, and nothing else about the driver is
// (ADR 0024 section 3; draft, "capabilities": a server SHOULD advertise the limits it enforces).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { deploy, discovery, entryFor, member } from "./deploy.helpers.ts";
import { stubRunner } from "./helpers.ts";
import { deployWasm, fakeWasm, fixture, WASM } from "./wasm.helpers.ts";

const CAP = 67_108_850;

type Caps = Record<string, unknown>;

// A preempting driver with components; `extra` is defined on it, so a getter stays a getter.
const runnerWith = (extra: PropertyDescriptorMap) =>
  Object.defineProperties(
    Object.assign(stubRunner(), {
      preempts: true,
      httpFrames: true,
      heapCap: true,
      wasmVerbs: fakeWasm(),
    }),
    extra,
  );
const capOf = (value: unknown) => ({ maxOutputBytes: { value, enumerable: true } });

// One component verb and one script verb, both listed for alice.
async function deployed(r: ReturnType<typeof rig>) {
  assert.equal((await deployWasm(r, "a:w")).status, 201);
  assert.equal((await deploy(r, "a:s", { as: "alice" })).status, 201);
  return r;
}
const rigWith = (extra: PropertyDescriptorMap) =>
  deployed(rig({ httpVerbs: {}, runner: runnerWith(extra) }));

async function capsIn(r: ReturnType<typeof rig>, route: string): Promise<Caps> {
  const e = await entryFor(r, route, "alice");
  assert.ok(e, `${route} is listed`);
  return member(e, "capabilities") as Caps;
}
async function documentOf(r: ReturnType<typeof rig>) {
  const res = await discovery(r, "alice");
  assert.equal(res.status, 200);
  return (await res.json()) as { service: { defaultCapabilities: Caps }; verbs: unknown[] };
}
const metaCaps = async (r: ReturnType<typeof rig>, route: string): Promise<Caps> => {
  const res = await r.call("GET", `/${route}/meta`, { as: "alice" });
  assert.equal(res.status, 200);
  return ((await res.json()) as { verb: { capabilities: Caps } }).verb.capabilities;
};

describe("9c.03 a component verb advertises the driver's maxOutputBytes", () => {
  for (const cap of [1, CAP, Number.MAX_SAFE_INTEGER]) {
    it(`${cap}: in discovery, in /meta and in the deploy answer`, async () => {
      const r = rig({ httpVerbs: {}, runner: runnerWith(capOf(cap)) });
      const res = await deployWasm(r, "a:w");
      assert.equal(res.status, 201);
      const answer = (await res.json()) as { verb: { capabilities: Caps } };
      assert.equal(answer.verb.capabilities.maxOutputBytes, cap, "the deploy answer");
      assert.equal((await capsIn(r, "a:w")).maxOutputBytes, cap, "discovery");
      assert.equal((await metaCaps(r, "a:w")).maxOutputBytes, cap, "meta");
    });
  }

  it("reads the driver's member once, so a value that changes later is not advertised", async () => {
    let reads = 0;
    const r = await rigWith({ maxOutputBytes: { get: () => (++reads === 1 ? CAP : 7) } });
    assert.equal((await capsIn(r, "a:w")).maxOutputBytes, CAP);
    assert.equal((await metaCaps(r, "a:w")).maxOutputBytes, CAP);
    assert.equal(reads, 1);
  });

  it("puts no other fact of the driver in a document", async () => {
    const r = await rigWith({
      ...capOf(CAP),
      memoryLimitBytes: { value: 939_524_123, enumerable: true },
      containment: { value: { preset: "sentinel-preset" }, enumerable: true },
    });
    const text = JSON.stringify([await documentOf(r), await metaCaps(r, "a:w")]);
    for (const fact of ["939524123", "sentinel-preset", "memoryLimitBytes", "containment"]) {
      assert.ok(!text.includes(fact), fact);
    }
  });
});

describe("9c.04 the cap is a component verb's alone", () => {
  it("is on no script verb and not in defaultCapabilities", async () => {
    const r = await rigWith(capOf(CAP));
    assert.equal("maxOutputBytes" in (await capsIn(r, "a:s")), false);
    assert.equal("maxOutputBytes" in (await metaCaps(r, "a:s")), false);
    assert.equal("maxOutputBytes" in (await documentOf(r)).service.defaultCapabilities, false);
  });
});

describe("9c.05 the Node pool, which has no maxOutputBytes, changes nothing", {
  timeout: 120_000,
}, () => {
  it("gives the same capabilities for a component, a script and the service", async () => {
    const pool = await makePool();
    try {
      const r = rig({ httpVerbs: {}, runner: pool as never });
      const res = await deploy(r, "a:w", {
        as: "alice",
        ct: WASM,
        src: fixture("http-handler"),
        query: "http=true",
      });
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal((await deploy(r, "a:s", { as: "alice" })).status, 201);
      const got = {
        component: await capsIn(r, "a:w"),
        script: await capsIn(r, "a:s"),
        service: (await documentOf(r)).service.defaultCapabilities,
      };
      assert.deepEqual(got, {
        component: {
          maxMemoryBytes: 33_554_432,
          interfaces: ["rest-act:plugin/request", "rest-act:plugin/response"],
        },
        script: {
          interfaces: ["rest-act:plugin/compose", "rest-act:plugin/host", "rest-act:plugin/object"],
        },
        service: {
          networkAccess: "none",
          maxDurationSeconds: 2,
          maxMemoryBytes: 25_165_824,
          maxInputBytes: 12_582_912,
        },
      });
    } finally {
      await pool.close();
    }
  });
});

describe("9c.06 a maxOutputBytes that is no positive safe integer is left out", () => {
  const bad: [string, PropertyDescriptorMap][] = [
    ["0", capOf(0)],
    ["a negative number", capOf(-1)],
    ["a fraction", capOf(1.5)],
    ["NaN", capOf(Number.NaN)],
    ["Infinity", capOf(Number.POSITIVE_INFINITY)],
    ["2 ** 53", capOf(2 ** 53)],
    ["a string", capOf(String(CAP))],
    ["null", capOf(null)],
    ["an object with a valueOf", capOf({ valueOf: () => CAP })],
  ];
  for (const [name, extra] of bad) {
    it(`${name}: the documents are served without it`, async () => {
      const r = await rigWith(extra);
      assert.equal("maxOutputBytes" in (await capsIn(r, "a:w")), false);
      assert.equal("maxOutputBytes" in (await metaCaps(r, "a:w")), false);
    });
  }

  it("a getter that throws: the core constructs and serves the documents without it", async () => {
    let reads = 0;
    const r = await rigWith({
      maxOutputBytes: {
        get: () => {
          reads++;
          throw new Error("hostile getter");
        },
      },
    });
    assert.equal("maxOutputBytes" in (await capsIn(r, "a:w")), false);
    assert.equal("maxOutputBytes" in (await metaCaps(r, "a:w")), false);
    assert.equal(reads, 1, "the core read the member, once");
  });
});

describe("9c.07 a stored record's own maxOutputBytes is not advertised", () => {
  for (const [name, extra, shown] of [
    ["a driver with no cap", {}, undefined],
    ["a driver with a cap", capOf(CAP), CAP],
  ] as [string, PropertyDescriptorMap, number | undefined][]) {
    it(`${name}: shows ${shown ?? "none"}`, async () => {
      let planted = 0;
      const plant = <R extends { declarations: unknown }>(rec: R): R => {
        planted++;
        const declarations = rec.declarations as Caps;
        const capabilities = { ...(declarations.capabilities as Caps), maxOutputBytes: 5 };
        return { ...rec, declarations: { ...declarations, capabilities } };
      };
      const r = rig({
        httpVerbs: {},
        runner: runnerWith(extra),
        // Both writes a deploy can take: putBound under strict binding, put otherwise.
        verbs: (inner) => ({
          ...inner,
          put: (rec, version, o) => inner.put?.(plant(rec), version, o) ?? false,
          putBound: (rec, version, anchor, o) =>
            inner.putBound?.(plant(rec), version, anchor, o) ?? false,
        }),
      });
      await deployed(r);
      assert.equal(planted, 2, "both records were stored with the member");
      assert.equal((await capsIn(r, "a:w")).maxOutputBytes, shown);
      assert.equal((await capsIn(r, "a:s")).maxOutputBytes, undefined);
    });
  }
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { composeRig } from "./compose.helpers.ts";
import { isPrivate, varyHas } from "./dataPlane.helpers.ts";
import {
  deploy,
  discovery,
  entryFor,
  listing,
  member,
  putPolicy,
  rig,
  routeOf,
} from "./deploy.helpers.ts";
import { DISCOVERY, get, makeCore } from "./helpers.ts";

type Doc = {
  service: Record<string, unknown>;
  verbs: { route: string; verb: Record<string, unknown> }[];
};
const doc = async (r: ReturnType<typeof rig>, who?: string | null) =>
  (await (await discovery(r, who)).json()) as Doc;

describe("discovery: caching (draft Per-caller listing)", () => {
  it("Varies on Authorization and on every identity field the provider reads, for every caller", async () => {
    const r = rig({ identityFields: ["cookie"] });
    for (const who of [null, "alice"]) {
      for (const method of ["GET", "HEAD"]) {
        const res = await discovery(r, who, method);
        assert.equal(res.status, 200);
        assert.ok(varyHas(res, "authorization"), `${method} ${who}: authorization`);
        assert.ok(varyHas(res, "cookie"), `${method} ${who}: cookie`);
      }
    }
  });

  it("marks a response computed for an authenticated caller Cache-Control: private", async () => {
    const r = rig();
    await deploy(r, "pets/fido:noise", { as: "alice" });
    for (const method of ["GET", "HEAD"]) {
      assert.ok(isPrivate(await discovery(r, "alice", method)), method);
    }
  });

  it("answers JSON", async () => {
    const res = await discovery(rig(), "alice");
    assert.match(res.headers.get("content-type") ?? "", /^application\/(restact\+)?json/);
  });
});

describe("discovery: the service object (draft Discovery)", () => {
  it("carries version, features, consistency and defaultCapabilities, and objectBinding only if not implicit", async () => {
    const { service } = await doc(rig(), "alice");
    assert.equal(typeof service.version, "string");
    assert.ok(Array.isArray(service.features));
    assert.equal(service.consistency, "conditional", "the memory ObjectStore's level, never more");
    assert.equal(typeof service.defaultCapabilities, "object");
    assert.ok(service.objectBinding === undefined || service.objectBinding === "implicit");
  });

  it('version is "0.1.0", the companion extension version restactd sends (draft l.1796)', async () => {
    assert.equal((await doc(rig(), "alice")).service.version, "0.1.0");
  });

  it("advertises typed-values and object-policy while the ObjectStore is writable, and not when it is read-only (draft l.272-274, l.811, l.838)", async () => {
    const on = (await doc(rig())).service.features as string[];
    for (const t of ["typed-values", "object-policy"]) assert.ok(on.includes(t), t);
    const ro = rig({
      objects: (o: ObjectStore) => ({
        consistency: o.consistency,
        atomicConditional: o.atomicConditional,
        getObject: o.getObject.bind(o),
      }),
    });
    const off = (await doc(ro)).service.features as string[];
    for (const t of ["typed-values", "object-policy", "data-plane"]) assert.ok(!off.includes(t), t);
  });

  it("a verb may require typed-values", async () => {
    const r = rig();
    const res = await deploy(r, "a:b", { as: "alice", query: "requires=typed-values" });
    assert.equal(res.status, 201);
  });

  it("does not depend on the caller", async () => {
    const r = rig();
    await deploy(r, "pets/fido:noise", { as: "alice" });
    const [a, b, anon] = await Promise.all([doc(r, "alice"), doc(r, "bob"), doc(r, null)]);
    assert.equal(typeof a.service.version, "string");
    assert.deepEqual(a.service, b.service);
    assert.deepEqual(a.service, anon.service);
  });

  it("advertises deploy and code management only while the registry is writable (ADR 0005)", async () => {
    const writable = (await doc(rig())).service.features as string[];
    for (const t of ["code-management", "verb-reference-deployment", "data-plane"]) {
      assert.ok(writable.includes(t), t);
    }
    const ro = rig({
      verbs: (v) => ({
        atomicConditional: true,
        list: v.list.bind(v),
        candidates: (...a) => v.candidates(...a),
        get: v.get.bind(v),
      }),
    });
    const features = (await doc(ro)).service.features as string[];
    assert.ok(!features.includes("code-management"));
    assert.ok(!features.includes("verb-reference-deployment"));
  });

  it("does not advertise what it refuses", async () => {
    const f = (await doc(rig())).service.features as string[];
    // composition only for a runner with asyncImports and preempts, and the default stub lacks asyncImports (ADR 0010); deny rules 400 (ADR 0006); verb-schemas parameters are unrecognized
    for (const t of ["composition", "policy-deny-rules", "verb-schemas", "verb-private-default"]) {
      assert.ok(!f.includes(t), t);
    }
  });

  // ADR 0019 rule 5: no discovery token reads trustedVerbs.
  it("is the same document with trustedVerbs absent, false and true on a preempting runner", async () => {
    const bodies: string[] = [];
    for (const extra of [{}, { trustedVerbs: false }, { trustedVerbs: true }]) {
      const core = makeCore(extra);
      const res = await core.fetch(get(DISCOVERY), {}, DISCOVERY);
      assert.equal(res.status, 200);
      bodies.push(await res.text());
    }
    assert.ok(bodies[0] !== undefined && bodies[0].length > 2, "a document was read");
    assert.equal(bodies[1], bodies[0]);
    assert.equal(bodies[2], bodies[0]);
  });

  it("advertises composition only with preempts: trustedVerbs does not stand in for it (ADR 0010)", async () => {
    const featuresOf = async (flags: { asyncImports: boolean; preempts: boolean }) =>
      (await doc(composeRig({ flags }))).service.features as string[];
    // The control: the same rig with a preempting runner does list it, so the absence below is not vacuous.
    assert.ok((await featuresOf({ asyncImports: true, preempts: true })).includes("composition"));
    // composeRig opts a non-preempting runner into trustedVerbs: true to construct.
    assert.ok(!(await featuresOf({ asyncImports: true, preempts: false })).includes("composition"));
  });

  it("states no compute limit, as the core sets none per verb (draft l.1137)", async () => {
    const caps = (await doc(rig())).service.defaultCapabilities as Record<string, unknown>;
    assert.equal("maxComputeUnits" in caps, false);
  });
});

describe("discovery: the verbs array", () => {
  it("lists a deployed verb with its route, name, kind and declared capabilities, and no prefix", async () => {
    const r = rig();
    await deploy(r, "animals/dogs/fido:noise", { as: "alice", kind: "function" });
    await deploy(r, ":rootping", { as: "alice" });
    const { verbs } = await doc(r, "alice");
    assert.deepEqual(verbs.map(routeOf).sort(), [":rootping", "animals/dogs/fido:noise"]);
    // a route names a verb, not a URL, and never carries the base path (draft l.484-487)
    for (const e of verbs) assert.ok(!e.route.includes("restact"), e.route);
    const e = verbs.find((v) => routeOf(v) === "animals/dogs/fido:noise");
    assert.equal(e?.verb.name, "noise");
    assert.equal(e?.verb.kind, "function");
    assert.equal(member(e, "callGraph"), undefined, "no call graph was declared");
  });

  // #52 (ADR 0010 section 7): the plain rig advertises no composition and no HTTP verbs, so a verb is granted the host
  // and object interfaces (ADR 0014). Every verb carries the list, whoever may see it.
  it("gives every verb capabilities.interfaces: host and object where nothing else is advertised, and no world or grants", async () => {
    const r = rig();
    await deploy(r, "a:v", { as: "alice" });
    await deploy(r, "f:fn", { as: "alice", kind: "function" });
    for (const route of ["a:v", "f:fn"]) {
      const e = await entryFor(r, route, "alice");
      const caps = member(e, "capabilities") as { interfaces?: unknown } | undefined;
      assert.deepEqual(caps?.interfaces, ["rest-act:plugin/host", "rest-act:plugin/object"], route);
      assert.equal(member(e, "world"), undefined);
      assert.equal(member(e, "grants"), undefined);
    }
  });

  it("is empty when nothing is deployed", async () => {
    assert.deepEqual((await doc(rig(), "alice")).verbs, []);
  });

  it("lists a verb only to a caller its read or execute action admits, or its owner", async () => {
    const r = rig();
    const v = "/pets/fido:noise";
    await deploy(r, "pets/fido:noise", { as: "alice" });
    // read and execute both owner-only: hidden from everyone else
    await putPolicy(r, v, { read: ["owner"], execute: ["owner"] });
    assert.equal((await entryFor(r, "pets/fido:noise", "alice"))?.route !== undefined, true);
    assert.equal(await entryFor(r, "pets/fido:noise", "bob"), undefined);
    assert.equal(await entryFor(r, "pets/fido:noise", null), undefined);
    // execute alone admits bob
    await putPolicy(r, v, { execute: ["sub:bob"] });
    assert.ok(await entryFor(r, "pets/fido:noise", "bob"));
    assert.equal(await entryFor(r, "pets/fido:noise", "carol"), undefined);
    // read alone admits carol; the owner always sees it
    await putPolicy(r, v, { read: ["sub:carol"], execute: ["owner"] });
    assert.ok(await entryFor(r, "pets/fido:noise", "carol"));
    assert.equal(await entryFor(r, "pets/fido:noise", "bob"), undefined);
    assert.ok(await entryFor(r, "pets/fido:noise", "alice"));
  });

  it("is decided against current state: a narrowed policy takes effect on the next request", async () => {
    const r = rig();
    await deploy(r, "pets/fido:noise", { as: "alice" });
    assert.ok(await entryFor(r, "pets/fido:noise", "bob"), "public by default");
    await putPolicy(r, "/pets/fido:noise", { read: ["owner"], execute: ["owner"] });
    assert.equal(await entryFor(r, "pets/fido:noise", "bob"), undefined);
  });

  it("a refused deploy adds no entry", async () => {
    const r = rig();
    await deploy(r, "pets/fido:noise", { as: "alice", query: "fuel=1" });
    assert.deepEqual(await listing(r, "alice"), []);
  });

  it("an owner-hidden verb is not disclosed by name anywhere in the document to another caller", async () => {
    const r = rig();
    await deploy(r, "secret/plans:launch", { as: "alice", query: "description=hush" });
    await putPolicy(r, "/secret/plans:launch", { read: ["owner"], execute: ["owner"] });
    const own = JSON.stringify(await (await discovery(r, "alice")).json());
    assert.match(own, /launch/, "control: the owner sees it");
    const text = JSON.stringify(await (await discovery(r, "bob")).json());
    assert.doesNotMatch(text, /secret|launch|hush/);
  });
});

describe("discovery: refusals", () => {
  it("a credential that fails verification is refused 401, with a challenge", async () => {
    const { fakeProvider, makeCore, get } = await import("./helpers.ts");
    const core = makeCore({
      principal: fakeProvider(() => ({ refuse: "unauthorized" as const })),
    });
    const res = await core.fetch(
      get("/restact/.well-known/restact"),
      {},
      "/restact/.well-known/restact",
    );
    assert.equal(res.status, 401);
    assert.ok(res.headers.get("www-authenticate"));
  });
});

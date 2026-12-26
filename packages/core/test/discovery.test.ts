import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { calls, composeRig } from "./compose.helpers.ts";
import { aliceOperator, isPrivate, varyHas } from "./dataPlane.helpers.ts";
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
import {
  assertImplications,
  dep,
  expectComposition,
  expectObject,
  expectQuery,
  features,
  hostRig,
  NEVER,
  OBJECT_TOKENS,
  queryTokens,
  RUNNERS,
  refused,
  SECTION2,
  STORE_KINDS,
  TOKENS,
  VERBS_KINDS,
} from "./grants.helpers.ts";
import { DISCOVERY, get, keepStrict, makeCore } from "./helpers.ts";
import { put, putRaw, verbProblem } from "./invoke.helpers.ts";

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
  it("carries version, features, consistency and defaultCapabilities, and objectBinding strict", async () => {
    const { service } = await doc(rig(), "alice");
    assert.equal(typeof service.version, "string");
    assert.ok(Array.isArray(service.features));
    assert.equal(service.consistency, "conditional", "the memory ObjectStore's level, never more");
    assert.equal(typeof service.defaultCapabilities, "object");
    // ADR 0027 section 11: the configured default rig is strict
    assert.equal(service.objectBinding, "strict");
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
    for (const t of [
      "code-management",
      "verb-reference-deployment",
      "verb-owned-by-caller",
      "data-plane",
      "verb-schemas",
    ]) {
      assert.ok(writable.includes(t), t);
    }
    const ro = rig({
      verbs: (v) =>
        keepStrict(
          {
            atomicConditional: true,
            list: v.list.bind(v),
            candidates: (...a) => v.candidates(...a),
            get: v.get.bind(v),
          },
          v,
        ),
    });
    const features = (await doc(ro)).service.features as string[];
    assert.ok(!features.includes("code-management"));
    assert.ok(!features.includes("verb-reference-deployment"));
    assert.ok(!features.includes("verb-owned-by-caller"));
    assert.ok(!features.includes("verb-schemas"));
  });

  it("does not advertise what it refuses", async () => {
    const f = (await doc(rig())).service.features as string[];
    // composition only for a runner with asyncImports and preempts, and the default stub lacks asyncImports (ADR 0010); deny rules 400 (ADR 0006)
    for (const t of ["composition", "policy-deny-rules"]) {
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

  it("advertises no composition for a runner that says composes: false, whatever else it reports", async () => {
    const featuresOf = async (flags: { composes?: boolean }) =>
      (await doc(composeRig({ flags: { asyncImports: true, preempts: true, ...flags } }))).service
        .features as string[];
    assert.ok(
      (await featuresOf({})).includes("composition"),
      "control: the same runner without the flag",
    );
    assert.ok((await featuresOf({ composes: true })).includes("composition"));
    assert.ok(!(await featuresOf({ composes: false })).includes("composition"));
  });

  it("states no compute limit, as the core sets none per verb (draft l.1137)", async () => {
    const caps = (await doc(rig())).service.defaultCapabilities as Record<string, unknown>;
    assert.equal("maxComputeUnits" in caps, false);
  });
});

describe("discovery: the verbs array", () => {
  it("lists a deployed verb with its route, name, kind and declared capabilities, and no prefix", async () => {
    const r = rig({ operator: aliceOperator });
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
    await deploy(r, "pets/fido:noise", { as: "alice", query: "exec=public" });
    assert.ok(await entryFor(r, "pets/fido:noise", "bob"), "open to everyone");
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

// ADR 0025 section 2: the object and composition tokens are the host's answer, one row of the table at a time.
describe("discovery: object and composition tokens by host (ADR 0025)", () => {
  const OBJ = [...OBJECT_TOKENS];
  const objectTokens = (f: string[]) => f.filter((t) => OBJ.includes(t as never)).sort();

  for (const row of SECTION2) {
    const name =
      row.runner +
      ", " +
      row.store +
      ", verbs " +
      row.verbs +
      (row.deny ? ', object: "deny"' : "") +
      " -> " +
      row.tier;
    it(name + ": advertises exactly that tier's object tokens", async () => {
      const r = hostRig(
        row.runner,
        row.store,
        row.verbs,
        row.deny ? { grants: { object: "deny" } } : {},
      );
      const f = await features(r);
      assert.deepEqual(objectTokens(f), [...TOKENS[row.tier]].sort());
      for (const t of NEVER) assert.ok(!f.includes(t), t + " is never advertised");
      assert.equal(
        f.includes("composition"),
        expectComposition(row.runner),
        "composition follows the runner",
      );
      assertImplications(f, name);
    });

    // ADR 0031 section 7: the token is the tier's answer joined with whether the store has `scan`.
    for (const scan of [true, false]) {
      it(
        name +
          ", " +
          (scan ? "with" : "without") +
          " scan: verb-object-query is advertised only where the tier and scan allow",
        async () => {
          const f = await features(
            hostRig(row.runner, row.store, row.verbs, {
              ...(row.deny ? { grants: { object: "deny" } } : {}),
              scan,
            }),
          );
          assert.deepEqual(
            queryTokens(f),
            expectQuery(row.tier, scan) ? ["verb-object-query"] : [],
          );
          assert.deepEqual(
            objectTokens(f),
            [...TOKENS[row.tier]].sort(),
            "scan changes no other object token",
          );
          assertImplications(f, name + " scan " + scan);
        },
      );
    }
  }

  it("the control: a store with scan and one without are told apart by the document alone", async () => {
    const withScan = await features(hostRig("P", "W,c,s", "s"));
    const without = await features(hostRig("P", "W,c,s", "s", { scan: false }));
    assert.ok(withScan.includes("verb-object-query"), "memoryStore has scan");
    assert.deepEqual(
      withScan.filter((t) => t !== "verb-object-query"),
      without,
      "dropping scan removes that token and no other",
    );
  });

  // Every implication of O l.822-834 holds in every configuration, and path is given where object-self-path is.
  for (const runner of RUNNERS) {
    for (const store of STORE_KINDS) {
      it(
        runner +
          ", " +
          store +
          ": the implications hold across both stores' kinds and every ceiling, and path follows object-self-path",
        async () => {
          for (const verbs of VERBS_KINDS) {
            for (const compose of ["allow", "deny"] as const) {
              for (const object of ["allow", "deny"] as const) {
                const label = [runner, store, verbs, compose, object].join(" ");
                const r = hostRig(runner, store, verbs, { grants: { compose, object } });
                const f = await features(r);
                assertImplications(f, label);
                const tier = expectObject(runner, store, verbs, object === "deny");
                assert.deepEqual(objectTokens(f), [...TOKENS[tier]].sort(), label);
                for (const scan of [true, false]) {
                  const g = await features(
                    hostRig(runner, store, verbs, { grants: { compose, object }, scan }),
                  );
                  assert.equal(
                    g.includes("verb-object-query"),
                    expectQuery(tier, scan),
                    label + " scan " + scan + ": verb-object-query",
                  );
                  assertImplications(g, label + " scan " + scan);
                }
                assert.equal(
                  f.includes("composition"),
                  expectComposition(runner, compose === "deny"),
                  label,
                );
                await put(r, "a/b:v");
                const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
                assert.equal(res.status, 200, label + ": " + (await res.clone().text()));
                const given = r.cap.seen.at(-1)?.object ?? [];
                assert.equal(
                  given.includes("path"),
                  f.includes("object-self-path"),
                  label + ": path",
                );
              }
            }
          }
        },
      );
    }
  }
});

describe("discovery: requires and the object tokens (ADR 0025)", () => {
  const FULL = () => hostRig("P", "W,c,s", "s");
  const READ = () => hostRig("P", "R,s", "s");
  const NONE = () => hostRig("I", "W,c,a", "s");
  const DENIED = () => hostRig("P", "W,c,s", "s", { grants: { object: "deny" } });

  it("requires=object-data-read deploys on a full and on a read-tier host", async () => {
    for (const mk of [FULL, READ]) {
      const r = mk();
      const res = await dep(r, "r:v", "requires=object-data-read");
      assert.equal(res.status, 201, await res.clone().text());
    }
  });

  it("requires=object-data-read is 501 naming requires where object is none or denied, and stores nothing", async () => {
    for (const mk of [NONE, DENIED]) {
      const r = mk();
      await refused(
        r,
        await dep(r, "r:v", "requires=object-data-read"),
        501,
        "unsupported-feature",
        "requires",
      );
    }
  });

  // ADR 0031 section 7 (O l.340-343): a verb that needs the token is refused where it is not advertised.
  it("requires=verb-object-query deploys on a full and on a read-tier host with scan", async () => {
    for (const mk of [FULL, READ]) {
      const r = mk();
      assert.ok((await features(r)).includes("verb-object-query"), "control: advertised");
      const res = await dep(r, "r:v", "requires=verb-object-query");
      assert.equal(res.status, 201, await res.clone().text());
    }
  });

  it("requires=verb-object-query is 501 naming requires without scan, where object is none or denied, and stores nothing", async () => {
    const hosts: [string, () => ReturnType<typeof hostRig>][] = [
      ["a full host without scan", () => hostRig("P", "W,c,s", "s", { scan: false })],
      ["a read-tier host without scan", () => hostRig("P", "R,s", "s", { scan: false })],
      ["object none", NONE],
      ["object denied", DENIED],
    ];
    for (const [name, mk] of hosts) {
      const r = mk();
      assert.ok(!(await features(r)).includes("verb-object-query"), name + ": not advertised");
      await refused(
        r,
        await dep(r, "r:v", "requires=verb-object-query"),
        501,
        "unsupported-feature",
        "requires",
      );
    }
  });

  for (const token of ["object-data-access", "object-cas", "object-remove", "object-delete"]) {
    it("requires=" + token + " deploys on a full host and is 501 on a read-tier host", async () => {
      const ok = await dep(FULL(), "r:v", "requires=" + token);
      assert.equal(ok.status, 201, "control: the full host grants it");
      const r = READ();
      await refused(
        r,
        await dep(r, "r:v", "requires=" + token),
        501,
        "unsupported-feature",
        "requires",
      );
    });

    it(
      "a stored record requiring " +
        token +
        " is 501 at invoke on a read-tier host and runs on a full one",
      async () => {
        const record = { declarations: { kind: "action", requiresFeatures: [token] } };
        const full = FULL();
        await putRaw(full, "a/b:v", record);
        assert.equal(
          (await full.call("POST", "/a/b:v", { as: "alice", body: "x" })).status,
          200,
          "control",
        );
        const r = READ();
        await putRaw(r, "a/b:v", record);
        await verbProblem(
          await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
          501,
          "unsupported-feature",
        );
        assert.deepEqual(r.cap.seen, [], "the verb never ran");
      },
    );
  }

  it("a stored record requiring object-data-read runs on a read-tier host and is 501 where object is none", async () => {
    const record = { declarations: { kind: "action", requiresFeatures: ["object-data-read"] } };
    const read = READ();
    await putRaw(read, "a/b:v", record);
    assert.equal((await read.call("POST", "/a/b:v", { as: "alice", body: "x" })).status, 200);
    const none = NONE();
    await putRaw(none, "a/b:v", record);
    await verbProblem(
      await none.call("POST", "/a/b:v", { as: "alice", body: "x" }),
      501,
      "unsupported-feature",
    );
  });
});

describe("discovery: the ceiling drops a kind's tokens (ADR 0025 section 5)", () => {
  it('{ compose: "deny" } on the pool: no composition token, calls is 400, requires=composition is 501, no verb lists compose', async () => {
    const control = hostRig("P", "W,c,s", "s");
    assert.ok((await features(control)).includes("composition"), "control: the pool advertises it");
    assert.equal(
      (await dep(control, "r:v", calls("b:v"))).status,
      201,
      "control: calls deploys there",
    );

    const r = hostRig("P", "W,c,s", "s", { grants: { compose: "deny" } });
    assert.ok(!(await features(r)).includes("composition"));
    await refused(r, await dep(r, "r:v", calls("b:v")), 400, "invalid-input", "calls");
    await refused(r, await dep(r, "r:v", "calls="), 400, "invalid-input", "calls");
    await refused(
      r,
      await dep(r, "r:v", "requires=composition"),
      501,
      "unsupported-feature",
      "requires",
    );
    await put(r, "a:v");
    const e = await entryFor(r, "a:v", "alice");
    const caps = member(e, "capabilities") as { interfaces?: string[] } | undefined;
    assert.ok(Array.isArray(caps?.interfaces), "the entry lists interfaces");
    assert.ok(!caps?.interfaces?.includes("rest-act:plugin/compose"));
  });

  for (const [label, mk] of [
    ["a full host", () => hostRig("P", "W,c,s", "s", { grants: { object: "deny" } })],
    ["a read-tier host", () => hostRig("P", "R,s", "s", { grants: { object: "deny" } })],
  ] as const) {
    it(
      '{ object: "deny" } on ' +
        label +
        ": the object tokens go, every other token stays, requires=object-data-read is 501",
      async () => {
        const r = mk();
        const f = await features(r);
        for (const t of OBJECT_TOKENS) assert.ok(!f.includes(t), t);
        const base = hostRig("P", label === "a full host" ? "W,c,s" : "R,s", "s");
        assert.ok(!f.includes("verb-object-query"), "verb-object-query goes with them");
        assert.ok(
          (await features(base)).includes("verb-object-query"),
          "control: it is advertised there without the ceiling",
        );
        const gone = (t: string) => OBJECT_TOKENS.includes(t as never) || t === "verb-object-query";
        const was = (await features(base)).filter((t) => !gone(t));
        assert.deepEqual(
          f.filter((t) => !gone(t)).sort(),
          was.sort(),
          "the data plane keeps its tokens",
        );
        // Not a data-plane token: whether a read-only store advertises those is ADR 0025 open question 2, which this test
        // must not decide. `query-input` is advertised whatever the stores are.
        assert.ok(was.includes("query-input"), "control: tokens outside the object five remain");
        await refused(
          r,
          await dep(r, "r:v", "requires=object-data-read"),
          501,
          "unsupported-feature",
          "requires",
        );
      },
    );
  }
});

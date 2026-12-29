// ADR 0025 section 7, "Stored records": a record may come from another host or from a write around the deploy, and
// every rule fails closed. The ceiling and what the runner and stores can do come from this host, never from the record.
// Records are written straight to the store (putRaw, putWasmRaw); stub runners over a real core, as object.helpers.ts sets up.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import { deploy, entryFor, listing, member, ROUTE, routeOf, stored } from "./deploy.helpers.ts";
import { grantRig } from "./grants.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";
import { json, NONE, objectRig, run, seed } from "./object.helpers.ts";
import { envelope, fakeWasm, putWasmRaw, wasmRig } from "./wasm.helpers.ts";

const HOST = "rest-act:plugin/host";
const COMPOSE = "rest-act:plugin/compose";
const OBJECT = "rest-act:plugin/object";
const JS_HTTP = { requestHeaders: [], produces: [], redirects: "none" };
// As discovery and meta show it.
const SHOWN = { ...JS_HTTP, requestQuery: [] };

const interfacesOf = async (r: Parameters<typeof entryFor>[0], route: string, as = "alice") => {
  const entry = await entryFor(r, route, as);
  assert.ok(entry, `${route} is listed`);
  const meta = (await (await r.call("GET", `/${route}/meta`, { as })).json()) as Record<
    string,
    unknown
  >;
  const f = (o: Record<string, unknown> | undefined) =>
    (member(o, "capabilities") as { interfaces?: string[] } | undefined)?.interfaces;
  assert.deepEqual(f(meta), f(entry), "discovery and meta list one thing");
  return f(entry) ?? [];
};

describe("a stored grants member withholds fail-closed (ADR 0010 section 7, ADR 0013 section 1)", () => {
  // [stored grants, interfaces listed on a host that grants everything]
  const table: [string, unknown, string[]][] = [
    ["absent", undefined, [COMPOSE, HOST, OBJECT]],
    ["a string", "x", [HOST]],
    ["null", null, [HOST]],
    ["an array", [], [HOST]],
    ["a number", 5, [HOST]],
    ["compose allow", { compose: "allow" }, [HOST, OBJECT]],
    ["compose deny", { compose: "deny" }, [HOST, OBJECT]],
    ["compose null", { compose: null }, [HOST, OBJECT]],
    ["compose false", { compose: false }, [HOST, OBJECT]],
    ["object allow", { object: "allow" }, [COMPOSE, HOST]],
    ["object deny", { object: "deny" }, [COMPOSE, HOST]],
    ["object zero", { object: 0 }, [COMPOSE, HOST]],
    ["both", { compose: "allow", object: "allow" }, [HOST]],
    ["an empty object", {}, [COMPOSE, HOST, OBJECT]],
    ["a kind the core does not implement", { event: "deny" }, [COMPOSE, HOST, OBJECT]],
  ];
  for (const [name, grants, want] of table) {
    it(`grants ${name}: lists ${want.length === 1 ? "host alone" : want.map((w) => w.split("/")[1]).join(", ")}`, async () => {
      const r = objectRig();
      await putRaw(r, "a/b:v", {
        declarations: { kind: "action", ...(grants === undefined ? {} : { grants }) },
      });
      assert.deepEqual(await interfacesOf(r, "a/b:v"), want);
    });
  }

  it("an object member of any value makes get none and a write forbidden; one the core does not implement changes nothing", async () => {
    for (const [grants, reads] of [
      [undefined, json("1")],
      [{ event: "deny" }, json("1")],
      [{ object: "allow" }, NONE],
      ["x", NONE],
    ] as const) {
      const r = objectRig();
      await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
      r.use((o) => o.get?.("n"));
      await putRaw(r, "a/b:v", {
        declarations: { kind: "action", ...(grants === undefined ? {} : { grants }) },
      });
      assert.deepEqual((await run(r, "a/b:v")).out, reads, JSON.stringify(grants));
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    }
  });

  describe("on a read-tier host", () => {
    const readOnly = (
      i: Parameters<NonNullable<Parameters<typeof objectRig>[0]>["objects"] & object>[0],
    ) => {
      const { putObject: _p, deleteObject: _d, ...rest } = i;
      return rest;
    };
    it("a verb whose object is withheld does not list it, reads none, and its writes are forbidden either way", async () => {
      const r = objectRig({ objects: readOnly });
      await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
      r.use(async (o) => {
        let code = "none";
        try {
          await o.set?.("n", { tag: "json", val: "2" });
        } catch (e) {
          code = String((e as { code?: unknown }).code);
        }
        return [await o.get?.("n"), code];
      });
      await putRaw(r, "a/b:w", { declarations: { kind: "action", grants: { object: "deny" } } });
      await put(r, "a/b:v");
      assert.deepEqual(await interfacesOf(r, "a/b:w"), [COMPOSE, HOST]);
      assert.ok((await interfacesOf(r, "a/b:v")).includes(OBJECT), "the control lists object");
      assert.deepEqual((await run(r, "a/b:w")).out, [NONE, "forbidden"]);
      assert.deepEqual((await run(r, "a/b:v")).out, [json("1"), "forbidden"], "the control reads");
    });
  });
});

describe("the ceiling and the tier come from this host, never from the record (ADR 0025 section 5, 7)", () => {
  // Two cores over one set of stores, as replicas with different configuration share them.
  const shared = () => {
    const m = memoryStore();
    return { objects: () => m.objects, verbs: () => m.verbs };
  };
  it("a record written on a full host gains nothing under a ceiling that denies compose or object", async () => {
    const stores = shared();
    const wide = grantRig(stores);
    await put(wide, "a/b:v");
    assert.deepEqual(await interfacesOf(wide, "a/b:v"), [COMPOSE, HOST, OBJECT]);
    const narrow = grantRig({ ...stores, grants: { compose: "deny", object: "deny" } });
    assert.deepEqual(await interfacesOf(narrow, "a/b:v"), [HOST]);
    const noCompose = grantRig({ ...stores, grants: { compose: "deny" } });
    assert.deepEqual(await interfacesOf(noCompose, "a/b:v"), [HOST, OBJECT]);
    const noObject = grantRig({ ...stores, grants: { object: "deny" } });
    assert.deepEqual(await interfacesOf(noObject, "a/b:v"), [COMPOSE, HOST]);
  });

  it("a record that withheld nothing is not widened by a ceiling of allow", async () => {
    const stores = shared();
    const a = grantRig({ ...stores, grants: { compose: "allow", object: "allow" } });
    await put(a, "a/b:v");
    assert.deepEqual(await interfacesOf(a, "a/b:v"), [COMPOSE, HOST, OBJECT]);
  });
});

describe("a stored httpVerb is shown as the frame enforces it (ADR 0011 sections 3, 10)", () => {
  const shown = async (r: Parameters<typeof entryFor>[0], route: string) => {
    const e = await entryFor(r, route, "alice");
    const meta = (await (await r.call("GET", `/${route}/meta`, { as: "alice" })).json()) as Record<
      string,
      unknown
    >;
    assert.deepEqual(
      member(meta, "httpVerb"),
      member(e, "httpVerb"),
      "discovery and meta show one thing",
    );
    return member(e, "httpVerb");
  };

  it("lowercases the names, keeps strings only, and turns an unknown redirects into none", async () => {
    const r = objectRig({ http: true });
    await putRaw(r, "a/b:h", {
      declarations: {
        kind: "action",
        produces: "text/plain",
        httpVerb: {
          requestHeaders: ["X-Foo", 5, "accept", null],
          produces: ["text/plain", 7, null, "application/json"],
          redirects: "bogus",
        },
      },
    });
    assert.deepEqual(await shown(r, "a/b:h"), {
      requestHeaders: ["x-foo", "accept"],
      requestQuery: [],
      produces: ["text/plain", "application/json"],
      redirects: "none",
    });
  });

  it("a stored httpVerb that is no object is still an HTTP verb and shows the empty parse; null is no HTTP verb", async () => {
    const r = objectRig({ http: true });
    await putRaw(r, "a/b:s", { declarations: { kind: "action", httpVerb: "x" } });
    await putRaw(r, "a/b:t", { declarations: { kind: "action", httpVerb: true } });
    await putRaw(r, "a/b:n", { declarations: { kind: "action", httpVerb: null } });
    assert.deepEqual(await shown(r, "a/b:s"), SHOWN);
    assert.deepEqual(await shown(r, "a/b:t"), SHOWN);
    assert.equal(await shown(r, "a/b:n"), undefined, "null is no declaration");
  });

  it("a redirects value of each of the three is shown as stored", async () => {
    const r = objectRig({ http: true });
    for (const g of ["none", "same-origin", "listed-origins"]) {
      await putRaw(r, `a/${g}:h`, {
        declarations: {
          kind: "action",
          httpVerb: { requestHeaders: [], produces: [], redirects: g },
        },
      });
      const want = { ...SHOWN, produces: ["application/json"], redirects: g };
      assert.deepEqual(await shown(r, `a/${g}:h`), want);
    }
  });

  it("for a record this core wrote, it equals the stored member less httpProduces, after the default type", async () => {
    const r = objectRig({ http: true });
    const d = await deploy(r, "a/b:h", {
      as: "alice",
      query: "http=true&request_headers=accept&http_produces=text%2Fplain&redirects=same-origin",
    });
    assert.equal(d.status, 201, await d.clone().text());
    const [rec] = await stored(r);
    const { httpProduces, ...rest } = (rec?.declarations.httpVerb ?? {}) as Record<string, unknown>;
    assert.deepEqual(
      httpProduces,
      ["text/plain"],
      "the list as sent is stored (ADR 0011 section 3)",
    );
    const want = { ...rest, produces: ["application/json", "text/plain"] };
    assert.equal(JSON.stringify(await shown(r, "a/b:h")), JSON.stringify(want));
  });
});

describe("a verify-gated HTTP verb is not offered (ADR 0025 section 7, H l.231-237)", () => {
  const GATED = {
    requestHeaders: [],
    produces: [],
    redirects: "none",
    verify: { scheme: "standard-webhooks" },
  };
  const OWNER = { read: ["owner"], execute: ["owner"] };
  async function rigged() {
    const r = objectRig({ http: true });
    await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
    r.use((o) => o.shape?.());
    await putRaw(r, "a/b:g", { declarations: { kind: "action", httpVerb: GATED }, policy: OWNER });
    await putRaw(r, "a/b:t", {
      declarations: { kind: "action", httpVerb: JS_HTTP },
      policy: OWNER,
    });
    await put(r, "a/b:v");
    return r;
  }

  it("is left out of discovery and out of shape's verbs, and its twin without verify is listed", async () => {
    const r = await rigged();
    const routes = (await listing(r, "alice")).map(routeOf);
    assert.ok(routes.includes("a/b:t"), "the control is listed");
    assert.ok(!routes.includes("a/b:g"), "the gated verb is not");
    const res = await run(r, "a/b:v");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    const verbs = (res.out as { verbs: string[] }).verbs;
    assert.ok(verbs.includes("t"), `the control is in shape: ${verbs}`);
    assert.ok(!verbs.includes("g"), `the gated verb is not: ${verbs}`);
  });

  it("answers 501 unsupported-feature naming webhook-verification, after authority and before the verb runs", async () => {
    const r = await rigged();
    const before = r.imports().length;
    const res = await r.call("POST", "/a/b:g", { as: "alice", body: "x" });
    const b = await assertProblem(res, 501, "unsupported-feature");
    assert.match(String(b.detail), /webhook-verification/);
    assert.equal(r.imports().length, before, "the verb never ran");
    // authority first: a caller who may not execute it gets what the twin gives, not the 501
    const twin = await r.call("POST", "/a/b:t", { as: "bob", body: "x" });
    const bob = await r.call("POST", "/a/b:g", { as: "bob", body: "x" });
    assert.notEqual(twin.status, 501, "the premise: the twin refuses bob another way");
    assert.equal(bob.status, twin.status);
    const anon = await r.call("POST", "/a/b:g", { body: "x" });
    assert.equal(anon.status, (await r.call("POST", "/a/b:t", { body: "x" })).status);
  });

  it("a verify member of any value gates the verb", async () => {
    for (const verify of [{}, "x", 1, [], true]) {
      const r = objectRig({ http: true });
      await putRaw(r, "a/b:g", {
        declarations: { kind: "action", httpVerb: { ...JS_HTTP, verify } },
      });
      const b = await assertProblem(
        await r.call("POST", "/a/b:g", { as: "alice", body: "x" }),
        501,
        "unsupported-feature",
      );
      assert.match(String(b.detail), /webhook-verification/, JSON.stringify(verify));
      assert.equal(r.imports().length, 0, "the verb never ran");
    }
  });

  it("an HTTP verb from another host, on a host without httpVerbs, never runs: 501 naming verb-http-handler", async () => {
    const r = objectRig();
    await putRaw(r, "a/b:h", { declarations: { kind: "action", httpVerb: JS_HTTP } });
    assert.ok(!(await listing(r, "alice")).map(routeOf).includes("a/b:h"), "not listed");
    const b = await assertProblem(
      await r.call("POST", "/a/b:h", { as: "alice", body: "x" }),
      501,
      "unsupported-feature",
    );
    assert.match(String(b.detail), /verb-http-handler/);
    assert.equal(r.imports().length, 0);
  });
});

describe("a record whose lang and imports disagree is malformed: 500 internal after authority, nothing runs (ADR 0025 section 7)", () => {
  const OWNER = { read: ["owner"], execute: ["owner"] };

  it("a script with an imports array", async () => {
    const r = objectRig();
    await putRaw(r, "a/b:m", {
      declarations: { kind: "action", imports: ["rest-act:plugin/host"] },
      policy: OWNER,
    });
    await putRaw(r, "a/b:t", { declarations: { kind: "action" }, policy: OWNER });
    const res = await r.call("POST", "/a/b:m", { as: "alice", body: "x" });
    await assertProblem(res, 500, "internal");
    assert.equal(r.imports().length, 0, "nothing ran");
    const twin = await r.call("POST", "/a/b:t", { as: "bob", body: "x" });
    const bob = await r.call("POST", "/a/b:m", { as: "bob", body: "x" });
    assert.notEqual(twin.status, 500, "the premise: bob is refused another way");
    assert.equal(bob.status, twin.status, "authority first");
  });

  for (const [name, declarations] of [
    ["without imports", { imports: undefined }],
    ["with imports that is no array", { imports: "rest-act:plugin/host" }],
  ] as const) {
    it(`an application/wasm record ${name}`, async () => {
      const r = wasmRig();
      await putWasmRaw(r, ROUTE, declarations);
      const stored1 = (await stored(r))[0];
      assert.equal(stored1?.lang, "application/wasm", "the premise: it is a component record");
      const res = await r.call("POST", `/${ROUTE}`, { as: "alice", body: "x" });
      await assertProblem(res, 500, "internal");
      assert.equal(r.wasm.invokes.length, 0, "the driver never ran");
      assert.equal(r.stub.calls.length, 0, "nor did the script runner");
    });
  }

  it("a component record whose stored imports hold non-strings, repeats and an unsorted order lists strings only, once, sorted", async () => {
    const r = wasmRig({ composes: true, wasm: fakeWasm(() => envelope()) });
    await putWasmRaw(r, ROUTE, {
      imports: [OBJECT, 5, null, HOST, OBJECT, { not: "a name" }, COMPOSE, ["x"], HOST],
    });
    assert.deepEqual(await interfacesOf(r, ROUTE), [COMPOSE, HOST, OBJECT]);
    const res = await r.call("POST", `/${ROUTE}`, { as: "alice", body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.wasm.invokes.length, 1, "the driver ran (the intercept fired)");
  });

  it("a well-formed component record still runs (the control)", async () => {
    const r = wasmRig({ wasm: fakeWasm(() => envelope()) });
    await putWasmRaw(r, ROUTE);
    const res = await r.call("POST", `/${ROUTE}`, { as: "alice", body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.wasm.invokes.length, 1);
  });
});

// A top-level declarations.interfaces passes through to the entry like any unknown member (ADR 0025 section 7), so only
// capabilities.interfaces (the one the entry computes) and world are pinned.
describe("a stored capabilities.interfaces or world member is dropped (ADR 0010 section 7)", () => {
  it("the listing is computed from the host and the record's grants, never read from storage", async () => {
    const r = objectRig();
    await putRaw(r, "a/b:v", {
      declarations: {
        kind: "action",
        capabilities: { interfaces: ["rest-act:plugin/identity", "rest-act:plugin/object"] },
        world: "evil",
        grants: { object: "deny" },
      },
    });
    assert.deepEqual(await interfacesOf(r, "a/b:v"), [COMPOSE, HOST]);
    const e = await entryFor(r, "a/b:v", "alice");
    assert.equal(member(e, "world"), undefined);
  });
});

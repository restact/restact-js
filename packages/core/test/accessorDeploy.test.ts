// ADR 0039 sections 1 to 3 (task A1): the `accessors` option, the deploy surface for the six accessor names and what
// discovery says. Nothing here dispatches a bare path; that is A2. O is draft-byrd-restact-objects-00.md.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { createCore, memoryStore } from "../src/index.ts";
import { calls, composeRig } from "./compose.helpers.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import { deploy, entryFor, rig, stored } from "./deploy.helpers.ts";
import { assertProblem, BASE, fakeProvider, stubRunner } from "./helpers.ts";
import { serviceOf } from "./http.helpers.ts";

afterEach(() => mock.restoreAll());

const TOKENS = ["active-properties", "set-list-accessors", "bare-path-accessor-dispatch"];
const NAMES = ["get", "list", "create", "update", "set", "delete"] as const;
const KIND: Record<(typeof NAMES)[number], "function" | "action"> = {
  get: "function",
  list: "function",
  create: "action",
  update: "action",
  set: "action",
  delete: "action",
};
const wrong = (k: string) => (k === "function" ? "action" : "function");

const featuresOf = async (r: Rig) => (await serviceOf(r as never)).features as string[];

// A deploy with no `kind` parameter, which the profile defaults to an action.
const deployDefaultKind = (r: Rig, route: string, as = "alice") =>
  r.call("POST", `/modules?verb=${encodeURIComponent(route)}`, {
    as,
    body: "export default () => 'x'",
    headers: { "content-type": "text/javascript" },
  });

// The parameter an error names (errors[].source.parameter).
async function names(res: Response, status: number, code: string, param: string) {
  const b = await assertProblem(res, status, code);
  const errs = b.errors as { source?: { parameter?: string } }[] | undefined;
  assert.ok(
    Array.isArray(errs) && errs.some((e) => e.source?.parameter === param),
    `errors[].source.parameter names ${param}: ${JSON.stringify(b)}`,
  );
  return b;
}

describe("accessors: construction (ADR 0039 section 1)", () => {
  const build = (over: Record<string, unknown>, provider: boolean = true) =>
    createCore({
      basePath: BASE,
      runner: { ...stubRunner(), preempts: true },
      etagKey: "accessor-key-padded-to-32-bytes-or-more",
      // no authentication: a provider that reports itself unconfigured, as the rig's anonymous mode does
      principal: provider ? fakeProvider() : fakeProvider(undefined, { configured: false }),
      ...memoryStore(),
      ...over,
    } as never);

  for (const bad of [
    "yes",
    1,
    null,
    [],
    { implicitBinding: "deny" },
    { implicitBinding: true },
  ] as const) {
    it(`${JSON.stringify(bad)} throws and names the option`, () => {
      assert.throws(() => build({ accessors: bad }), /accessors/);
    });
  }

  it("absent and false start", () => {
    build({});
    build({ accessors: false });
  });

  it("true with strict binding starts, with the default or an explicit strict", () => {
    build({ accessors: true });
    build({ accessors: true, objectBinding: "strict" });
  });

  it("true with no provider starts: every caller is anonymous and lends none any authority", () => {
    build({ accessors: true }, false);
  });

  it("true with a provider and implicit binding throws, naming accessors.implicitBinding", () => {
    mock.method(console, "warn", () => {});
    assert.throws(
      () => build({ accessors: true, objectBinding: "implicit" }),
      /accessors\.implicitBinding/,
    );
  });

  it('{ implicitBinding: "allow" } is the named opt-out and starts', () => {
    mock.method(console, "warn", () => {});
    build({ accessors: { implicitBinding: "allow" }, objectBinding: "implicit" });
  });

  it("the refusal is the option's: implicit binding with the option off still starts", () => {
    mock.method(console, "warn", () => {});
    build({ accessors: false, objectBinding: "implicit" });
    build({ objectBinding: "implicit" });
  });
});

describe("accessors off: today's answers", () => {
  for (const [label, over] of [
    ["absent", {}],
    ["false", { accessors: false }],
  ] as const) {
    it(`${label}: an accessor name is refused at deploy, in calls, and no token is advertised`, async () => {
      const r = composeRig(over);
      assert.equal((await deploy(r, "obj:get", { as: "alice", kind: "function" })).status, 400);
      await names(
        await deploy(r, "x:v", { as: "alice", query: calls("obj:get") }),
        400,
        "invalid-input",
        "calls",
      );
      assert.deepEqual(await stored(r), []);
      const f = await featuresOf(r);
      for (const t of TOKENS) assert.ok(!f.includes(t), t);
      assert.equal("accessorDispatch" in (await serviceOf(r as never)), false);
    });
  }
});

describe("accessors on: the deploy surface (ADR 0039 section 2)", () => {
  for (const name of NAMES) {
    it(`${name} deploys as a ${KIND[name]} (201) and is listed like any verb`, async () => {
      const r = rig({ accessors: true });
      const res = await deploy(r, `obj:${name}`, { as: "alice", kind: KIND[name] });
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal((await stored(r)).length, 1);
      assert.ok(await entryFor(r, `obj:${name}`, "alice"), "discovery lists it");
    });

    it(`${name} as a ${wrong(KIND[name])} is 400 naming kind, deploying nothing`, async () => {
      const r = rig({ accessors: true });
      const b = await names(
        await deploy(r, `obj:${name}`, { as: "alice", kind: wrong(KIND[name]) }),
        400,
        "invalid-input",
        "kind",
      );
      const want = KIND[name] === "function" ? "a function" : "an action";
      assert.match(String(b.detail), new RegExp(`accessor ${name} must be ${want}`));
      assert.deepEqual(await stored(r), []);
    });
  }

  it("the kind check comes before any store read: strict binding with no anchor still gets the 400", async () => {
    // Without the object, a binding check would answer 409 object-binding first.
    const r = rig({ accessors: true, noAnchors: true });
    for (const name of NAMES) {
      const res = await deploy(r, `obj:${name}`, { as: "alice", kind: wrong(KIND[name]) });
      await names(res, 400, "invalid-input", "kind");
    }
    assert.deepEqual(r.verbs.calls, [], "the verb store was not touched");
  });

  it("with no kind the default is an action: get is 400 naming kind, create is 201", async () => {
    const r = rig({ accessors: true });
    await names(await deployDefaultKind(r, "obj:get"), 400, "invalid-input", "kind");
    await names(await deployDefaultKind(r, "obj:list"), 400, "invalid-input", "kind");
    assert.deepEqual(await stored(r), []);
    assert.equal((await deployDefaultKind(r, "obj:create")).status, 201);
  });

  it("onCreate and every other hook name stay refused (#533)", async () => {
    const r = rig({ accessors: true });
    for (const name of ["onCreate", "onChange", "onDelete", "onEnter"]) {
      for (const kind of ["action", "function"]) {
        assert.equal((await deploy(r, `obj:${name}`, { as: "alice", kind })).status, 400, name);
      }
    }
    assert.deepEqual(await stored(r), []);
  });

  it("an ordinary name is unaffected", async () => {
    const r = rig({ accessors: true });
    assert.equal((await deploy(r, "obj:feed", { as: "alice" })).status, 201);
    assert.equal((await deploy(r, "obj:look", { as: "alice", kind: "function" })).status, 201);
  });

  it("calls may name an accessor, and still refuses a hook name", async () => {
    const r = composeRig({ accessors: true });
    const ok = await deploy(r, "x:v", { as: "alice", query: calls("obj:get") });
    assert.equal(ok.status, 201, await ok.clone().text());
    await names(
      await deploy(r, "y:v", { as: "alice", query: calls("obj:onCreate") }),
      400,
      "invalid-input",
      "calls",
    );
  });

  it("explicit invocations of accessor names run as ordinary invocations", async () => {
    const r = rig({ accessors: true });
    assert.equal((await deploy(r, "obj:get", { as: "alice", kind: "function" })).status, 201);
    assert.equal((await deploy(r, "obj:create", { as: "alice", kind: "action" })).status, 201);
    const got = await r.call("GET", "/obj:get", { as: "alice" });
    assert.equal(got.status, 200, await got.clone().text());
    assert.equal(await got.text(), "out");
    const made = await r.call("POST", "/obj:create", { as: "alice", body: "x" });
    assert.equal(made.status, 200, await made.clone().text());
    assert.equal(r.stub.calls.length, 2, "the runner ran both");
  });

  // Negative: an accessor is a verb, so it takes no more authority to deploy than any verb does.
  it("an accessor deploy is refused to the anonymous caller and to a non-owner as a plain verb is", async () => {
    const r = rig({ accessors: true });
    assert.equal((await deploy(r, "obj:feed", { as: "alice" })).status, 201);
    const plain = await r.call("POST", "/modules?verb=obj%3Afeed2&kind=action", {
      as: "bob",
      noAnchor: true,
      body: "export default () => 1",
      headers: { "content-type": "text/javascript" },
    });
    assert.notEqual(plain.status, 201, "the control: bob may not bind above alice's object");
    const anon = await deploy(r, "obj:get", { kind: "function" });
    assert.equal(anon.status, 401);
    const acc = await r.call("POST", "/modules?verb=obj%3Aget&kind=function", {
      as: "bob",
      noAnchor: true,
      body: "export default () => 1",
      headers: { "content-type": "text/javascript" },
    });
    assert.equal(acc.status, plain.status);
    assert.equal((await stored(r)).length, 1, "only alice's verb is stored");
  });
});

describe("accessors: discovery (ADR 0039 section 3)", () => {
  // A2 turned dispatch on, so the three tokens and the service member now come with the option.
  it("on: advertises the three tokens and service.accessorDispatch: true", async () => {
    const r = rig({ accessors: true });
    const f = await featuresOf(r);
    for (const t of TOKENS) assert.ok(f.includes(t), t);
    assert.equal((await serviceOf(r as never)).accessorDispatch, true);
  });

  it("the object form advertises the same, and the document does not depend on the caller", async () => {
    mock.method(console, "warn", () => {});
    const r = rig({ accessors: { implicitBinding: "allow" }, objectBinding: "implicit" });
    const f = await featuresOf(r);
    for (const t of TOKENS) assert.ok(f.includes(t), t);
    assert.equal((await serviceOf(r as never)).accessorDispatch, true);
  });

  it("off: none of the three", async () => {
    const f = await featuresOf(rig());
    for (const t of TOKENS) assert.ok(!f.includes(t), t);
  });
});

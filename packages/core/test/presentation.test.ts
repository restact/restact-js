// The presentation extension, server side (draft-byrd-restact-presentation-00 §A presentation verb, §The media type,
// §Conformance requirements, §Discovery; feature token `presentation-verbs`; restact-js#531).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deploy, discovery, listing, rig, routeOf, stored } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { httpRig, refusedDeploy } from "./http.helpers.ts";
import { putFn, putRaw } from "./invoke.helpers.ts";

const UI = "application/vnd.restact.ui+json";
const q = (t: string) => `produces=${encodeURIComponent(t)}`;
const roleOf = async (r: ReturnType<typeof rig>, route: string) => {
  const e = (await listing(r, "alice")).find((x) => routeOf(x) === route);
  assert.ok(e, `${route} is listed`);
  return e.verb.role;
};

describe("discovery advertises presentation-verbs", () => {
  // Unconditional: the core's invocation path already serves any declared produces, so the token is true for every
  // configuration, a read-only verb store included.
  it("lists the token in service.features", async () => {
    const doc = (await (await discovery(rig())).json()) as { service: { features: string[] } };
    assert.ok(doc.service.features.includes("presentation-verbs"), doc.service.features.join());
  });

  it("lists it with a read-only verb store too", async () => {
    const r = rig({ verbs: (v) => ({ ...v, put: undefined, delete: undefined }) as typeof v });
    const doc = (await (await discovery(r)).json()) as { service: { features: string[] } };
    assert.ok(doc.service.features.includes("presentation-verbs"));
  });
});

describe("a verb descriptor's role (draft §Discovery)", () => {
  it('is "view" for a top-level view', async () => {
    const r = rig();
    await putFn(r, "library:homeView", { query: q(UI) });
    assert.equal(await roleOf(r, "library:homeView"), "view");
  });

  it('is "view" for a templated per-object view', async () => {
    const r = rig();
    await putFn(r, "library/book/{id}:detailView", { query: q(UI) });
    assert.equal(await roleOf(r, "library/book/{id}:detailView"), "view");
  });

  // The core compares media types by essence elsewhere (verbs.ts), so parameters and case do not hide a view.
  for (const t of [
    `${UI}; charset=utf-8`,
    UI.toUpperCase(),
    `Application/Vnd.Restact.UI+JSON;x=1`,
  ]) {
    it(`is "view" for produces ${JSON.stringify(t)}`, async () => {
      const r = rig();
      await putFn(r, "library:homeView", { query: q(t) });
      assert.equal(await roleOf(r, "library:homeView"), "view");
    });
  }

  it("is absent for another produces, and for no produces", async () => {
    const r = rig();
    await putFn(r, "library:html", { query: q("text/html") });
    await putFn(r, "library:plain");
    await putFn(r, "library:near", { query: q("application/vnd.restact.ui+xml") });
    for (const route of ["library:html", "library:plain", "library:near"]) {
      assert.equal(await roleOf(r, route), undefined, route);
    }
  });

  // The deploy route refuses a reserved name (path.ts), so such a record can only come from a store written around it.
  // An attacker-chosen produces must not make an accessor or a lifecycle hook a navigation entry.
  for (const name of [
    "get",
    "list",
    "set",
    "create",
    "update",
    "delete",
    "onCreate",
    "onChange",
    "onDelete",
  ]) {
    it(`a verb named ${name} producing the type is not tagged "view"`, async () => {
      const r = rig();
      await putRaw(r, `library:${name}`, { declarations: { kind: "function", produces: UI } });
      assert.notEqual(await roleOf(r, `library:${name}`), "view");
    });
  }
});

// The role follows the MUST: only a kind=function verb is a view, so a stored action is not one.
describe("a stored kind=action record producing the UI type", () => {
  it('is not tagged "view"', async () => {
    const r = rig();
    await putRaw(r, "library:homeView", { declarations: { kind: "action", produces: UI } });
    assert.notEqual(await roleOf(r, "library:homeView"), "view");
  });
});

describe("a deploy producing the UI type must be kind=function (draft §Conformance requirements)", () => {
  const refused = async (res: Response, r: ReturnType<typeof rig>, param = "produces") => {
    const body = await assertProblem(res, 400, "invalid-input");
    assert.match(JSON.stringify(body), new RegExp(param), "the problem names the parameter");
    assert.deepEqual(await stored(r), [], "nothing was stored");
  };

  it("refuses kind=action", async () => {
    const r = rig();
    await refused(
      await deploy(r, "library:homeView", { as: "alice", kind: "action", query: q(UI) }),
      r,
    );
  });

  it("refuses a deploy that names no kind, for want of the kind", async () => {
    const r = rig();
    const res = await r.call("POST", `/modules?verb=library%3AhomeView&${q(UI)}`, {
      as: "alice",
      body: "export default () => 'x'",
      headers: { "content-type": "text/javascript" },
    });
    await refused(res, r, "kind");
  });

  // A parameter or a case change must not slip an action past the rule.
  for (const t of [`${UI}; charset=utf-8`, UI.toUpperCase()]) {
    it(`refuses kind=action with produces ${JSON.stringify(t)}`, async () => {
      const r = rig();
      await refused(
        await deploy(r, "library:homeView", { as: "alice", kind: "action", query: q(t) }),
        r,
      );
    });
  }

  it("accepts kind=function", async () => {
    const r = rig();
    const res = await deploy(r, "library:homeView", {
      as: "alice",
      kind: "function",
      query: q(UI),
    });
    assert.equal(res.status, 201, await res.clone().text());
  });

  it("still accepts kind=action with another produces", async () => {
    const r = rig();
    const res = await deploy(r, "library:x", {
      as: "alice",
      kind: "action",
      query: q("text/plain"),
    });
    assert.equal(res.status, 201);
  });
});

describe("invoking a view (draft §The media type)", () => {
  // Regression: the invocation path already derives these from produces; this pins them for the new type.
  it("answers the UI type inline, nosniff, with the restrictive policy and no attachment", async () => {
    const r = rig();
    await putFn(r, "library:homeView", { query: q(UI) });
    const res = await r.call("GET", "/library:homeView", { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("content-type"), UI);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const csp = res.headers.get("content-security-policy") ?? "";
    for (const d of [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors",
    ]) {
      assert.ok(csp.includes(d), `${d} in ${csp}`);
    }
    assert.ok(!/script-src/.test(csp), "no script source is allowed");
    assert.equal(res.headers.get("content-disposition"), null);
  });
});

// An HTTP verb keeps its deployed kind, so an HTTP action is refused like any action.
describe("HTTP verbs are not exempt from the kind rule", () => {
  const post = (r: ReturnType<typeof httpRig>, query: string, kind?: string) =>
    r.call("POST", `/modules?verb=library%3AhomeView${kind ? `&kind=${kind}` : ""}&${query}`, {
      as: "alice",
      body: "export default () => 'x'",
      headers: { "content-type": "text/javascript" },
    });

  it("refuses http=true with kind=action", async () => {
    const r = httpRig();
    await refusedDeploy(r, await post(r, `http=true&${q(UI)}`, "action"), "produces");
  });

  it("refuses http=true with no kind", async () => {
    const r = httpRig();
    await refusedDeploy(r, await post(r, `http=true&${q(UI)}`), "kind");
  });

  it("accepts http=true with kind=function, and tags it a view", async () => {
    const r = httpRig();
    const res = await post(r, `http=true&${q(UI)}`, "function");
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(await roleOf(r, "library:homeView"), "view");
  });

  // The type is a producing declaration wherever it is carried (essence comparison, as for produces).
  for (const t of [UI, UI.toUpperCase(), `${UI}; charset=utf-8`]) {
    it(`refuses http_produces ${JSON.stringify(t)} on kind=action, naming http_produces`, async () => {
      const r = httpRig();
      await refusedDeploy(
        r,
        await post(
          r,
          `http=true&produces=text%2Fplain&http_produces=${encodeURIComponent(t)}`,
          "action",
        ),
        "http_produces",
      );
    });
  }

  it("accepts http_produces of the type on kind=function", async () => {
    const r = httpRig();
    const res = await post(
      r,
      `http=true&produces=text%2Fplain&http_produces=${encodeURIComponent(UI)}`,
      "function",
    );
    assert.equal(res.status, 201, await res.clone().text());
  });
});

// Role is derived, never stored: a record written around the deploy cannot claim one.
describe("a stored role member never reaches a descriptor", () => {
  const metaRole = async (r: ReturnType<typeof rig>, route: string) => {
    const res = await r.call("GET", `/${route}/meta`, { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as { verb?: { role?: unknown }; role?: unknown };
    return body.verb?.role ?? body.role;
  };
  const cases: [string, Record<string, unknown>][] = [
    ["library:get", { kind: "function", produces: UI, role: "view" }],
    ["library:onCreate", { kind: "function", role: "view" }],
    ["library:homeView", { kind: "action", produces: UI, role: "view" }],
  ];
  for (const [route, declarations] of cases) {
    it(`${route} carrying role "view" is not shown as a view in discovery or meta`, async () => {
      const r = rig();
      await putRaw(r, route, { declarations });
      assert.notEqual(await roleOf(r, route), "view");
      assert.notEqual(await metaRole(r, route), "view");
    });
  }

  it("a stored role accessor on a plain function shows no role", async () => {
    const r = rig();
    await putRaw(r, "library:plain", { declarations: { kind: "function", role: "accessor" } });
    assert.equal(await roleOf(r, "library:plain"), undefined);
    assert.equal(await metaRole(r, "library:plain"), undefined);
  });
});

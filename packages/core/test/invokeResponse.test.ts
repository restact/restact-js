// ADR 0009 sections 6-8: feature tokens, path grammar and the success response. Line numbers are the draft's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { isPrivate, type Rig, varyHas } from "./dataPlane.helpers.ts";
import { deploy, discovery, listing, rig, routeOf, stored } from "./deploy.helpers.ts";
import { assertProblem, keepStrict, outOk } from "./helpers.ts";
import { put, putFn } from "./invoke.helpers.ts";

type Service = { features: string[]; acceptedSourceLanguages?: string[] };
const service = async (r: Rig) =>
  ((await (await discovery(r, "alice")).json()) as { service: Service }).service;

describe("feature tokens (l.299-306, l.699-700)", () => {
  it("query-input always; conditional-requests with data-plane; source-languages with a writable VerbStore", async () => {
    const s = await service(rig());
    for (const t of [
      "query-input",
      "conditional-requests",
      "source-languages",
      "code-management",
      "verb-owned-by-caller",
      "verb-schemas",
    ]) {
      assert.ok(s.features.includes(t), t);
    }
    assert.deepEqual(s.acceptedSourceLanguages, ["text/javascript"]);
  });

  it("advertises none of what it does not implement", async () => {
    const { features } = await service(rig());
    for (const t of [
      "composition",
      "verb-not-deployed",
      "caller-identity",
      "caller-groups",
      "runs-as-owner",
      "operations",
      "verb-conditional-requests",
    ]) {
      assert.ok(!features.includes(t), t);
    }
  });

  // ADR 0014: advertised together, once shape and shapeAt are supplied (ADR 0013 Q1); memoryStore() is sync with children.
  it("advertises the object tokens", async () => {
    const { features } = await service(rig());
    for (const t of [
      "object-data-access",
      "object-self-path",
      "object-cas",
      "object-remove",
      "object-delete",
    ]) {
      assert.ok(features.includes(t), t);
    }
  });

  it("a read-only VerbStore has neither source-languages nor acceptedSourceLanguages, and still query-input", async () => {
    const r = rig({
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
    const s = await service(r);
    assert.ok(!s.features.includes("source-languages"));
    assert.ok(!s.features.includes("verb-owned-by-caller"));
    assert.ok(!s.features.includes("verb-schemas"));
    assert.equal(s.acceptedSourceLanguages, undefined);
    assert.ok(s.features.includes("query-input"));
  });

  it("a read-only ObjectStore has no conditional-requests, and still query-input", async () => {
    const r = rig({
      objects: (o: ObjectStore) => ({
        consistency: o.consistency,
        atomicConditional: o.atomicConditional,
        getObject: o.getObject.bind(o),
      }),
    });
    const s = await service(r);
    assert.ok(!s.features.includes("data-plane"));
    assert.ok(!s.features.includes("conditional-requests"));
    assert.ok(s.features.includes("query-input"));
  });

  it("ignores Idempotency-Key and Prefer: respond-async, as l.704-705 allows", async () => {
    const r = rig();
    await put(r, "a:v");
    const res = await r.call("POST", "/a:v", {
      as: "alice",
      body: "x",
      headers: { "idempotency-key": "k", prefer: "respond-async" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("preference-applied"), null);
  });
});

describe("the path grammar's empty verb name (l.519, l.526-528)", () => {
  it("POST /act/a/:x runs a:x and GET /act/a/:x/meta reads it", async () => {
    const r = rig();
    await put(r, "a:x");
    assert.equal((await r.call("POST", "/a/:x", { as: "alice", body: "x" })).status, 200);
    assert.equal(r.stub.calls.length, 1);
    const meta = await r.call("GET", "/a/:x/meta", { as: "alice" });
    assert.equal(meta.status, 200);
    assert.equal(((await meta.json()) as { route: string }).route.replace(/^\//, ""), "a:x");
  });

  it("/act/a//:x is still 400 (an empty segment)", async () => {
    const r = rig();
    await assertProblem(
      await r.call("POST", "/a//:x", { as: "alice", body: "x" }),
      400,
      "invalid-input",
    );
  });

  it("POST /act/modules?verb=a/:x stores and lists a:x", async () => {
    const r = rig();
    const res = await r.call("POST", "/modules?verb=a%2F:x&kind=action", {
      as: "alice",
      body: "src",
      headers: { "content-type": "text/javascript" },
    });
    assert.equal(res.status, 201);
    const all = await stored(r);
    assert.deepEqual(
      all.map((v) => [v?.pattern, v?.name]),
      [["a", "x"]],
    );
    assert.deepEqual((await listing(r, "alice")).map(routeOf), ["a:x"]);
  });

  for (const [raw, path] of [
    ["a%20b:x", "/a%20b:x"],
    ["a%3Fb:x", "/a%3Fb:x"],
  ] as const) {
    it(`verb=${raw} deploys and POST /act${path} runs it (l.522, l.553-558)`, async () => {
      const r = rig();
      const res = await r.call("POST", `/modules?verb=${raw}&kind=action`, {
        as: "alice",
        body: "src",
        headers: { "content-type": "text/javascript" },
      });
      assert.equal(res.status, 201);
      assert.equal((await r.call("POST", path, { as: "alice", body: "x" })).status, 200);
      assert.equal(r.stub.calls.length, 1);
    });
  }
});

describe("the success response (l.671-682, l.1996-2012)", () => {
  it("is 200 with the output and the declared Content-Type", async () => {
    const r = rig();
    await put(r, "a:v", { query: "produces=text/plain" });
    r.stub.handler = () => outOk("hello");
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(await res.text(), "hello");
  });

  it("is application/json for a script verb deployed without produces", async () => {
    const r = rig();
    await put(r, "a:v");
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
    assert.equal(res.headers.get("content-type"), "application/json");
  });

  it("carries nosniff and a policy that allows no script, loads no frames and submits no forms", async () => {
    const r = rig();
    await put(r, "a:v", { query: "produces=text/plain" });
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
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
  });

  // l.2003-2012: a script-capable type is served as an attachment, except text/html under the policy.
  for (const [type, attached] of [
    ["image/svg+xml", true],
    ["application/xml", true],
    ["text/xml", true],
    ["application/xhtml+xml", true],
    ["application/atom+xml", true],
    ["IMAGE/SVG+XML; charset=utf-8", true],
    ["text/html", false],
    ["Text/HTML; charset=utf-8", false],
    ["text/plain", false],
    ["application/json", false],
  ] as const) {
    it(`produces=${type} ${attached ? "adds" : "does not add"} Content-Disposition: attachment`, async () => {
      const r = rig();
      await put(r, "a:v", { query: `produces=${encodeURIComponent(type)}` });
      const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
      assert.equal(res.status, 200);
      const cd = res.headers.get("content-disposition") ?? "";
      assert.equal(/^attachment/i.test(cd), attached, `Content-Disposition: ${cd}`);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    });
  }

  it("a function's 200 is private, varies on identity and revalidates; an action's carries no caching fields (l.671-676, l.701-702)", async () => {
    const r = rig({ identityFields: ["cookie"] });
    await putFn(r, "a:fn");
    await put(r, "a:act");
    const fn = await r.call("GET", "/a:fn", { as: "alice" });
    assert.equal(fn.status, 200);
    assert.ok(isPrivate(fn) && varyHas(fn, "authorization") && varyHas(fn, "cookie"));
    assert.match(fn.headers.get("cache-control") ?? "", /no-cache/);
    assert.ok(fn.headers.get("etag"));
    const act = await r.call("POST", "/a:act", { as: "alice", body: "x" });
    assert.equal(act.status, 200);
    assert.equal(act.headers.get("cache-control"), null);
    assert.equal(act.headers.get("etag"), null);
  });

  it("a function's refusals are private and vary on identity too: the 403, the verb's own 404, the unresolved 404 and the 405", async () => {
    const r = rig({ identityFields: ["cookie"] });
    await putFn(r, "a:fn", { query: "exec=owner" });
    await put(r, "a:act");
    const refusals: [string, number, Response][] = [
      ["403", 403, await r.call("GET", "/a:fn", { as: "bob" })],
      ["unresolved 404", 404, await r.call("GET", "/nothing:fn", { as: "bob" })],
      ["405", 405, await r.call("GET", "/a:act", { as: "bob" })],
      ["input 400", 400, await r.call("GET", "/a:fn?input=a&input=b", { as: "bob" })],
    ];
    r.stub.handler = () => ({
      ok: false,
      error: { code: "not-found", message: "m", minted: false },
    });
    refusals.push(["the verb's own 404", 404, await r.call("GET", "/a:fn", { as: "alice" })]);
    assert.equal(r.stub.calls.length, 1, "only the verb's own 404 came from the runner");
    for (const [name, status, res] of refusals) {
      assert.equal(res.status, status, name);
      assert.ok(isPrivate(res), `${name}: Cache-Control: private`);
      assert.ok(varyHas(res, "authorization") && varyHas(res, "cookie"), `${name}: Vary`);
    }
  });

  it("GET .../code carries nosniff and the policy (l.2022-2023)", async () => {
    const r = rig();
    await put(r, "a:v");
    const res = await r.call("GET", "/a:v/code", { as: "alice" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  });
});

describe("a deploy's produces is one media type and a legal header value (l.969, l.2008-2012)", () => {
  const refused = async (r: Rig, query: string) => {
    const res = await deploy(r, "a:v", { as: "alice", query });
    const body = await assertProblem(res, 400, "invalid-input");
    assert.match(JSON.stringify(body), /produces/);
    assert.deepEqual(await stored(r), [], "nothing was stored");
  };
  it("refuses a list of types", async () => {
    await refused(rig(), `produces=${encodeURIComponent("text/plain, text/html")}`);
  });
  it("refuses a quoted parameter holding a control character", async () => {
    await refused(rig(), `produces=${encodeURIComponent('text/plain;a="x\ry"')}`);
    await refused(rig(), `produces=${encodeURIComponent('text/plain;a="x\u0000y"')}`);
  });
  // RFC 9110 section 5.5: only tab is a legal control character in a field value; DEL is not.
  it("refuses \\x01 and DEL in a quoted parameter", async () => {
    await refused(rig(), `produces=${encodeURIComponent('text/plain;a="x\u0001y"')}`);
    await refused(rig(), `produces=${encodeURIComponent('text/plain;a="x\u007fy"')}`);
    await refused(rig(), `produces=${encodeURIComponent('text/plain;a="\u00e9"')}`);
  });
  it("accepts one type with a parameter, so the refusals above are about the value", async () => {
    const r = rig();
    assert.equal(
      (
        await deploy(r, "a:v", {
          as: "alice",
          query: `produces=${encodeURIComponent("text/plain; charset=utf-8")}`,
        })
      ).status,
      201,
    );
  });
});

// ADR 0011 section 9, "Composition, stub": an HTTP verb as a caller and as a callee. H§ names a section of
// draft-byrd-restact-http-verbs-00.md at restact/restact 254f20b (l.608-640).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calls, prog, put, verbProblem } from "./compose.helpers.ts";
import { entryFor } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { hput, httpRig, send } from "./http.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

const HTTP = { requestHeaders: [], produces: ["application/octet-stream"], redirects: "none" };
const call = (r: ReturnType<typeof httpRig>, route: string) =>
  r.call("POST", `/${route}`, { as: "alice", body: "x" });

describe("an HTTP verb calls functions only (H§http-entries l.610-620)", () => {
  for (const kind of ["action", "function"] as const) {
    it(`an HTTP ${kind} composing an action is 403 forbidden-side-effect and the child never runs`, async () => {
      const r = httpRig();
      await put(r, "c:v", { src: prog(["out", "child"]) });
      await putRaw(r, "p:v", {
        // The deploy refuses this edge for an HTTP verb; a store shared with another host may still hold it.
        declarations: { kind, httpVerb: HTTP, callGraph: [{ verb: "c:v", kind: "action" }] },
        src: prog(["call", "c:v"]),
      });
      const res =
        kind === "action" ? await call(r, "p:v") : await r.call("GET", "/p:v", { as: "alice" });
      await verbProblem(res, 403, "forbidden-side-effect", ":v");
      assert.equal(r.runner.calls.length, 1, "only the parent ran");
    });
  }
});

describe("an HTTP verb as the child (H§http-entries l.621-636, ADR section 9)", () => {
  async function tree(
    r: ReturnType<typeof httpRig>,
    child: Parameters<typeof prog>,
    mode: "pass" | "catch" = "pass",
  ) {
    await hput(r, "c:v", [...child], "http_produces=text/plain");
    await put(r, "p:v", { src: prog(["call", "c:v", { mode }]), query: calls("c:v") });
  }

  it("a child answering 201 returns its body to the parent, which is not handed its fields or type", async () => {
    const r = httpRig();
    await tree(r, [
      ["res", "status", 201],
      ["res", "field", "Location", "/x"],
      ["res", "type", "text/plain"],
      ["out", "kid"],
    ]);
    const res = await call(r, "p:v");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "kid");
    assert.equal(res.headers.get("location"), null);
    assert.equal(r.runner.calls[1]?.opts.http, true, "the child ran in an HTTP frame");
  });

  const table: [number, string, number][] = [
    [400, "invalid-input", 422],
    [403, "forbidden", 403],
    [404, "not-found", 404],
    [409, "conflict", 409],
    [410, "not-found", 404],
    [415, "invalid-input", 422],
    [422, "invalid-input", 422],
  ];
  for (const [status, want, root] of table) {
    it(`a child answering ${status} hands the parent ${want} "the verb answered ${status}", and a parent passing it up answers ${root}`, async () => {
      const r = httpRig();
      await tree(
        r,
        [
          ["res", "status", status],
          ["out", "body"],
        ],
        "catch",
      );
      await call(r, "p:v");
      assert.deepEqual(r.runner.caught, [{ code: want, message: `the verb answered ${status}` }]);

      const up = httpRig();
      await tree(up, [
        ["res", "status", status],
        ["out", "body"],
      ]);
      const b = await assertProblem(await call(up, "p:v"), root, want);
      assert.equal(b.detail, `the verb answered ${status}`);
    });
  }

  it("a child refused invalid-verb-response, passed up, is 500 invalid-verb-response at the root", async () => {
    const r = httpRig();
    await tree(r, [
      ["res", "status", 500],
      ["out", "x"],
    ]);
    await assertProblem(await call(r, "p:v"), 500, "invalid-verb-response");
  });
});

describe("the request a composed HTTP child sees (ADR 0011 section 9)", () => {
  for (const kind of ["function", "action"] as const) {
    it(`an HTTP ${kind} child reads no field of the root request and its method is ${kind === "function" ? "GET" : "POST"}`, async () => {
      const r = httpRig();
      await hput(
        r,
        "c:v",
        [
          ["req", "method"],
          ["req", "header", "accept"],
        ],
        "request_headers=accept",
        kind,
      );
      await put(r, "p:v", { src: prog(["call", "c:v"]), query: calls("c:v") });
      const res = await send(r, "POST", "/p:v", [["accept", "text/plain"]]);
      assert.equal(res.status, 200);
      assert.deepEqual(
        r.runner.seen.map((s) => s.value),
        [kind === "function" ? "GET" : "POST", undefined],
      );
    });
  }
});

describe("a composed child's relative Location resolves against its own route", () => {
  // From a route one segment deep the result begins with "//"; from a deeper one it does not.
  const value = "../..//evil.example/";
  const cases = [
    { root: "p:v", child: "a/b:v", status: 200 },
    { root: "a/b:v", child: "c:v", status: 500 },
  ];
  for (const { root, child, status } of cases) {
    it(`${root} composing ${child} answers ${status}`, async () => {
      const r = httpRig();
      await hput(r, child, [
        ["res", "status", 201],
        ["res", "field", "Location", value],
        ["out", "kid"],
      ]);
      await put(r, root, { src: prog(["call", child]), query: calls(child) });
      const res = await call(r, root);
      assert.equal(r.runner.calls.length, 2, "the child ran");
      if (status === 500) {
        await assertProblem(res, 500, "invalid-verb-response");
        return;
      }
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), "kid");
    });
  }
});

describe("what makes a stored record an HTTP verb", () => {
  for (const httpVerb of [true, "x", [], 0]) {
    it(`a stored httpVerb of ${JSON.stringify(httpVerb)} is held 501 and unlisted without the token`, async () => {
      const r = httpRig({ httpVerbs: null });
      await putRaw(r, "a:v", {
        declarations: { kind: "action", httpVerb },
        src: prog(["out", "x"]),
      });
      await assertProblem(await call(r, "a:v"), 501, "unsupported-feature");
      assert.equal(await entryFor(r, "a:v", "alice"), undefined);
    });
  }
  const rec = {
    declarations: { kind: "action", httpVerb: null, callGraph: [{ verb: "c:v", kind: "action" }] },
    src: prog(["call", "c:v"]),
  };
  it("a stored httpVerb: null is no HTTP verb: it runs without the token and may compose an action", async () => {
    for (const r of [httpRig(), httpRig({ httpVerbs: null })]) {
      await put(r, "c:v", { src: prog(["out", "child"]) });
      await putRaw(r, "p:v", rec);
      const res = await call(r, "p:v");
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), "child");
      // H§http-features l.215-216: no discovery member the token covers, whether or not it is advertised.
      const e = await entryFor(r, "p:v", "alice");
      assert.ok(e, "listed as a plain verb");
      assert.ok(
        !("httpVerb" in ((e.verb as object) ?? {})) && !("httpVerb" in e),
        "no httpVerb member",
      );
    }
  });
});

// ADR 0009 section 1: resolution of a bare verb path. Line numbers are draft-byrd-restact-protocol-00.md.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbStore } from "../src/index.ts";
import { aliceOperator } from "./dataPlane.helpers.ts";
import { deploy, putPolicy, rig, stored } from "./deploy.helpers.ts";
import { keepStrict } from "./helpers.ts";
import { put, putFn, putFnPublic, verbProblem } from "./invoke.helpers.ts";

const ran = (r: ReturnType<typeof rig>) => r.stub.calls.map((c) => c.source);

describe("most specific definition wins (l.758-787)", () => {
  // l.776-783: at the first segment where one has a literal and the other {id}, the literal wins; storage order is moot.
  for (const order of [
    ["counters/2:v", "counters/{id}:v"],
    ["counters/{id}:v", "counters/2:v"],
  ] as const) {
    it(`counters/2 beats counters/{id} when deployed ${order.join(" then ")}`, async () => {
      const r = rig();
      for (const route of order) {
        await putFnPublic(r, route, { src: route.includes("{id}") ? "WILD" : "LIT" });
      }
      assert.equal((await r.call("GET", "/counters/2:v")).status, 200);
      assert.equal((await r.call("GET", "/counters/3:v")).status, 200);
      assert.deepEqual(ran(r), ["LIT", "WILD"]);
    });
  }

  it("ws/1/{id}/{id} beats ws/{id}/pages/{id} for /ws/1/pages/9:v (l.780)", async () => {
    const r = rig();
    await putFn(r, "ws/{id}/pages/{id}:v", { src: "B" });
    await putFnPublic(r, "ws/1/{id}/{id}:v", { src: "A" });
    assert.equal((await r.call("GET", "/ws/1/pages/9:v")).status, 200);
    assert.deepEqual(ran(r), ["A"]);
  });

  it("a deeper wildcard beats a shallower literal (l.784-787)", async () => {
    const r = rig();
    await putFn(r, "x:v", { src: "SHALLOW" });
    await putFnPublic(r, "x/{id}:v", { src: "DEEP" });
    assert.equal((await r.call("GET", "/x/y:v")).status, 200);
    assert.deepEqual(ran(r), ["DEEP"]);
  });
});

describe("the walk up (l.758-760, l.769-770)", () => {
  it("a definition on /a runs for /a/b:v", async () => {
    const r = rig();
    await putFnPublic(r, "a:v", { src: "A" });
    assert.equal((await r.call("GET", "/a/b:v")).status, 200);
    assert.deepEqual(ran(r), ["A"]);
  });

  it("a root definition runs for /a/b:v, and a nearer one beats it", async () => {
    const r = rig({ operator: aliceOperator });
    await putFnPublic(r, ":v", { src: "ROOT" });
    assert.equal((await r.call("GET", "/a/b:v")).status, 200);
    await putFnPublic(r, "a:v", { src: "A" });
    assert.equal((await r.call("GET", "/a/b:v")).status, 200);
    assert.deepEqual(ran(r), ["ROOT", "A"]);
  });

  it("/:v runs only the root definition, with no walk", async () => {
    const r = rig({ operator: aliceOperator });
    await putFn(r, "a:v", { src: "A" });
    await verbProblem(await r.call("GET", "/:v"), 404, "not-found");
    await putFnPublic(r, ":v", { src: "ROOT" });
    assert.equal((await r.call("GET", "/:v")).status, 200);
    assert.deepEqual(ran(r), ["ROOT"]);
  });

  it("%7Bid%7D is the concrete name {id} and matches only a wildcard (l.559-563)", async () => {
    const r = rig();
    await putFn(r, "x/foo:v", { src: "LIT" });
    await verbProblem(await r.call("GET", "/x/%7Bid%7D:v"), 404, "not-found");
    assert.deepEqual(ran(r), [], "the literal definition must not run");
    await putFnPublic(r, "x/{id}:v", { src: "WILD" });
    assert.equal((await r.call("GET", "/x/%7Bid%7D:v")).status, 200);
    assert.deepEqual(ran(r), ["WILD"]);
  });

  it("a literal segment is case-sensitive", async () => {
    const r = rig();
    await putFn(r, "x/Foo:v");
    await verbProblem(await r.call("GET", "/x/foo:v"), 404, "not-found");
  });
});

describe("resolution ignores policy (l.763-769)", () => {
  it("a more specific definition the caller may not execute is 403, never skipped for a less specific one", async () => {
    const r = rig();
    await putFnPublic(r, "counters/{id}:v", { src: "WILD" });
    await putFn(r, "counters/2:v", { src: "LIT", query: "exec=owner" });
    await verbProblem(await r.call("GET", "/counters/2:v", { as: "bob" }), 403, "forbidden");
    const anon = await r.call("GET", "/counters/2:v");
    await verbProblem(anon, 401, "unauthorized");
    assert.ok(anon.headers.get("www-authenticate"));
    assert.deepEqual(ran(r), [], "neither definition ran for them");
    assert.equal((await r.call("GET", "/counters/2:v", { as: "alice" })).status, 200);
    assert.equal((await r.call("GET", "/counters/3:v", { as: "bob" })).status, 200);
    assert.deepEqual(ran(r), ["LIT", "WILD"]);
  });
});

describe("an unresolved route and a failing store", () => {
  const flaky = { candidates: false, get: false, ghost: false };
  const verbs = (v: VerbStore): VerbStore =>
    keepStrict(
      {
        atomicConditional: v.atomicConditional,
        list: v.list.bind(v),
        candidates: (...a) => {
          if (flaky.candidates) throw new Error("store down");
          return v.candidates(...a);
        },
        get: (...a) => {
          if (flaky.get) throw new Error("store down");
          // a delete that raced the call: named by candidates, then gone
          return flaky.ghost ? undefined : v.get(...a);
        },
        put: v.put?.bind(v) as VerbStore["put"],
        delete: v.delete?.bind(v) as VerbStore["delete"],
      },
      v,
    );

  it("is 404 not-found, and the core does not advertise verb-not-deployed", async () => {
    const r = rig();
    await verbProblem(await r.call("GET", "/nothing:v", { as: "alice" }), 404, "not-found");
    const d = await r.core.fetch(
      new Request("http://localhost/restact/.well-known/restact"),
      {},
      "/restact/.well-known/restact",
    );
    const feats = ((await d.json()) as { service: { features: string[] } }).service.features;
    assert.ok(!feats.includes("verb-not-deployed"));
  });

  for (const k of ["candidates", "get"] as const) {
    it(`a throwing ${k} is 503 unavailable`, async () => {
      flaky.candidates = flaky.get = flaky.ghost = false;
      const r = rig({ verbs });
      await put(r, "a:v", { kind: "function" });
      flaky[k] = true;
      await verbProblem(await r.call("GET", "/a:v", { as: "alice" }), 503, "unavailable");
      assert.deepEqual(ran(r), []);
    });
  }

  it("a get that misses after candidates named the pattern is 404", async () => {
    flaky.candidates = flaky.get = flaky.ghost = false;
    const r = rig({ verbs });
    await put(r, "a:v", { kind: "function" });
    flaky.ghost = true;
    await verbProblem(await r.call("GET", "/a:v", { as: "alice" }), 404, "not-found");
  });
});

describe("reads of code, meta and policy resolve like an invocation (l.795-796)", () => {
  for (const prop of ["code", "meta", "policy"]) {
    it(`GET /a/b:v/${prop} with v on /a answers the ancestor's and names it in Content-Location`, async () => {
      const r = rig();
      await put(r, "a:v", { src: "ANCESTOR" });
      const res = await r.call("GET", `/a/b:v/${prop}`, { as: "alice" });
      assert.equal(res.status, 200);
      assert.ok(
        res.headers.get("content-location")?.endsWith(`/restact/act/a:v/${prop}`),
        `Content-Location: ${res.headers.get("content-location")}`,
      );
      if (prop === "code") assert.equal(await res.text(), "ANCESTOR");
      const own = await r.call("GET", `/a:v/${prop}`, { as: "alice" });
      assert.equal(own.status, 200);
      assert.equal(own.headers.get("content-location"), null, "the request's own path needs none");
    });
  }

  it("HEAD resolves the same way", async () => {
    const r = rig();
    await put(r, "a:v");
    const res = await r.call("HEAD", "/a/b:v/meta", { as: "alice" });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("content-location")?.endsWith("/restact/act/a:v/meta"));
  });

  it("a wildcard pattern is percent-encoded in Content-Location", async () => {
    const r = rig();
    await put(r, "x/{id}:v");
    const res = await r.call("GET", "/x/1:v/code", { as: "alice" });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("content-location")?.endsWith("/restact/act/x/%7Bid%7D:v/code"));
  });

  // `verb=` is decoded once as a query value and a path once as a path, so both name the same `a\b`.
  it("a verb deployed as verb=a%5Cb%3Av resolves at the path /a%5Cb and is named that way", async () => {
    const r = rig();
    assert.equal((await deploy(r, "a\\b:v", { as: "alice" })).status, 201);
    assert.equal((await r.call("GET", "/a%5Cb:v/code", { as: "alice" })).status, 200);
    const res = await r.call("GET", "/a%5Cb/c:v/code", { as: "alice" });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("content-location")?.endsWith("/restact/act/a%5Cb:v/code"));
  });

  it("the ancestor's read action decides, so a stranger is 403 on the child path too", async () => {
    const r = rig();
    await put(r, "a:v");
    await putPolicy(r, "/a:v", { read: ["owner"] });
    await verbProblem(
      await r.call("GET", "/a/b:v/code", { as: "bob" }),
      403,
      "forbidden",
      ":v/code",
    );
    assert.equal((await r.call("GET", "/a/b:v/code", { as: "alice" })).status, 200);
  });

  it("a property read with no definition anywhere is 404", async () => {
    const r = rig();
    await verbProblem(
      await r.call("GET", "/a/b:v/code", { as: "alice" }),
      404,
      "not-found",
      ":v/code",
    );
  });
});

describe("writes keep targeting the exact pattern (l.789-790)", () => {
  it("PUT /a/b:v/code with v on /a creates a/b:v and leaves a:v", async () => {
    const r = rig();
    await put(r, "a:v", { src: "ANCESTOR" });
    const res = await r.call("PUT", "/a/b:v/code", {
      as: "alice",
      body: "CHILD",
      headers: { "content-type": "text/javascript" },
    });
    assert.equal(res.status, 201);
    const all = await stored(r);
    assert.deepEqual(all.map((v) => v?.pattern).sort(), ["a", "a/b"]);
    const code = (p: string) =>
      new TextDecoder().decode(all.find((v) => v?.pattern === p)?.code as Uint8Array);
    assert.equal(code("a"), "ANCESTOR");
    assert.equal(code("a/b"), "CHILD");
  });
});

// Where Restact-Write-Scope is read, where it is refused, where it is ignored, and the response echo (#323).
// Draft lines are from draft-byrd-restact-protocol (P l.N).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem, BASE, fakeProvider, get, makeCore } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import {
  assertNoField,
  DETAIL,
  FIELD,
  rawTo,
  scoped,
  slowObjects,
  vary,
  wsRig,
} from "./writeScopeRig.helpers.ts";

const SCOPE = '"ws/1", "ws/2"';
const hdr = { [FIELD]: SCOPE };

async function assertRouteRefusal(res: Response, verbTagged = false) {
  assertNoField(res, "of a ROUTE refusal");
  const body = await assertProblem(res, 400, "invalid-input");
  assert.equal(body.detail, DETAIL.ROUTE);
  if (verbTagged)
    assert.equal(typeof body.restact_verb, "string", "a problem on a verb path names the verb");
}

describe("a verb invocation reads the field on every method (P l.1791-1797)", () => {
  // The statuses the verb gives with no field: a stub runner answers POST, GET is not allowed, OPTIONS is 204.
  const statuses: Record<string, number> = { POST: 200, GET: 405, OPTIONS: 204 };
  for (const method of ["POST", "GET", "OPTIONS"]) {
    it(`${method} echoes the scope and is not the ROUTE refusal`, async () => {
      const r = await wsRig();
      await put(r, "ws/a:v");
      const res = await scoped(r, method, "/ws/a:v", SCOPE, {
        body: method === "POST" ? "x" : undefined,
      });
      const text = await res.text();
      assert.equal(res.status, statuses[method], text);
      assert.equal(res.headers.get(FIELD), SCOPE);
      assert.ok(!text.includes(DETAIL.ROUTE), text);
    });
  }
  it("an absent verb's 404 echoes the scope", async () => {
    const r = await wsRig();
    const res = await scoped(r, "POST", "/ws/a:missing", SCOPE, { body: "x" });
    await assertProblem(res.clone(), 404, "not-found");
    assert.equal(res.headers.get(FIELD), SCOPE);
  });
});

describe("object data reads the field on every method (P l.1791-1797)", () => {
  const cases: [string, number, unknown][] = [
    ["GET", 200, undefined],
    ["HEAD", 200, undefined],
    ["PUT", 200, { n: 2 }],
    ["DELETE", 204, undefined],
    ["OPTIONS", 204, undefined],
    ["PATCH", 405, { n: 2 }],
  ];
  for (const [method, status, body] of cases) {
    it(`${method} echoes the scope`, async () => {
      const r = await wsRig();
      // A scope that covers /ws/a, so PUT and DELETE are admitted and the answer shows the echo alone.
      const res = await scoped(r, method, "/ws/a", '"ws/a"', { body });
      assert.equal(res.status, status, await res.clone().text());
      assert.equal(res.headers.get(FIELD), '"ws/a"');
    });
  }
});

describe("any other request that carries the field is 400 invalid-input with no echo (P l.1791-1797)", () => {
  it("the discovery document", async () => {
    const r = await wsRig();
    await assertRouteRefusal(await rawTo(r, "GET", `${BASE}/.well-known/restact`, hdr));
  });
  it("the deploy endpoint, on POST and GET", async () => {
    const r = await wsRig();
    for (const m of ["POST", "GET"]) {
      // a well-formed deploy query, so the only thing wrong with the request is the field
      const res = await scoped(
        r,
        m,
        `/modules?verb=${encodeURIComponent("ws/a:v")}&kind=action`,
        SCOPE,
        {
          body: m === "POST" ? "return 1" : undefined,
          headers: m === "POST" ? { "content-type": "text/javascript" } : {},
        },
      );
      await assertRouteRefusal(res);
    }
  });
  it("a verb property, on every method", async () => {
    const r = await wsRig();
    await put(r, "ws/a:v");
    for (const prop of ["code", "policy", "meta", "props", "code/extra"]) {
      for (const m of ["GET", "PUT", "DELETE", "OPTIONS"]) {
        const res = await scoped(r, m, `/ws/a:v/${prop}`, SCOPE, {
          body: m === "PUT" ? "x" : undefined,
        });
        await assertRouteRefusal(res, true);
      }
    }
  });
  it("the version root, with and without the trailing slash", async () => {
    const r = await wsRig();
    for (const t of [`${BASE}/act`, `${BASE}/act/`]) {
      await assertRouteRefusal(await rawTo(r, "GET", t, hdr));
    }
  });
  it("an unknown path under the base", async () => {
    const r = await wsRig();
    await assertRouteRefusal(await rawTo(r, "GET", `${BASE}/nope`, hdr));
  });
  it("the mcp path while the facet is off", async () => {
    const r = await wsRig();
    await assertRouteRefusal(await rawTo(r, "POST", `${BASE}/mcp`, hdr, { body: "{}" }));
  });
});

describe("the field is read before authentication and the echo reaches every later answer (P l.1839-1842)", () => {
  const target = `${BASE}/act/ws/a`;
  const core4 = (principal: ReturnType<typeof fakeProvider>) =>
    makeCore({ principal }).fetch(
      get(`${BASE}/nope`, "localhost", { headers: { [FIELD]: SCOPE } }),
      {},
      `${BASE}/nope`,
    );
  const call = (core: ReturnType<typeof makeCore>, value: string) =>
    core.fetch(get(target, "localhost", { headers: { [FIELD]: value } }), {}, target);

  it("a refusing provider with a malformed field is 400, and the provider is not consulted", async () => {
    const principal = fakeProvider(() => ({ refuse: "unauthorized" }));
    const res = await call(makeCore({ principal }), "ws/1");
    await assertProblem(res, 400, "invalid-input");
    assertNoField(res);
    assert.equal(principal.calls, 0);
  });
  it("a refusing provider with a valid field is 401 with the echo", async () => {
    const principal = fakeProvider(() => ({ refuse: "unauthorized" }));
    const res = await call(makeCore({ principal }), SCOPE);
    await assertProblem(res.clone(), 401, "unauthorized");
    assert.equal(principal.calls, 1, "the provider was consulted");
    assert.equal(res.headers.get(FIELD), SCOPE);
    // the 401 already varies on Authorization; the scope joins it and neither repeats
    const v = vary(res);
    assert.equal(v.filter((x) => x === "authorization").length, 1, v.join(","));
    assert.equal(v.filter((x) => x === FIELD).length, 1, v.join(","));
  });
  it("a throwing provider is 503 with the echo", async () => {
    const principal = fakeProvider(() => Promise.reject(new Error("down")));
    const res = await call(makeCore({ principal }), SCOPE);
    await assertProblem(res.clone(), 503, "unavailable");
    assert.equal(principal.calls, 1);
    assert.equal(res.headers.get(FIELD), SCOPE);
    assert.ok(vary(res).includes(FIELD), "Vary lists the field");
  });
  it("a provider slower than requestTimeoutMs is 504 with the echo", async () => {
    const principal = fakeProvider(
      () => new Promise((f) => setTimeout(() => f({ refuse: "unauthorized" }), 400)),
    );
    const res = await call(makeCore({ principal, requestTimeoutMs: 50 }), SCOPE);
    await assertProblem(res.clone(), 504, "timeout");
    assert.equal(principal.calls, 1);
    assert.equal(res.headers.get(FIELD), SCOPE);
    assert.ok(vary(res).includes(FIELD), "Vary lists the field");
  });
  it("a store slower than requestTimeoutMs is 504 with the echo", async () => {
    // The timeout surfaces from a gated store call, a different catch than the provider's.
    const r = await wsRig({ requestTimeoutMs: 50, objects: slowObjects(400) });
    const res = await scoped(r, "GET", "/ws/a", SCOPE);
    await assertProblem(res.clone(), 504, "timeout");
    assert.equal(res.headers.get(FIELD), SCOPE);
    assert.ok(vary(res).includes(FIELD), "Vary lists the field");
  });
  it("a ROUTE refusal never consults a refusing provider", async () => {
    const principal = fakeProvider(() => ({ refuse: "unauthorized" }));
    const res = await core4(principal);
    await assertRouteRefusal(res);
    assert.equal(principal.calls, 0);
  });
});

describe("a request refused before its route is known never reads the field (ADR 0035 section 2)", () => {
  // Each case sends the same request with and without the field: the answer is today's, with no echo and no ROUTE detail.
  async function unchanged(
    status: number,
    send: (headers: Record<string, string>) => Promise<Response>,
  ) {
    const without = await send({});
    const withField = await send(hdr);
    assert.equal(without.status, status, "the request is refused as it is today");
    assert.equal(withField.status, status);
    assert.equal(await withField.text(), await without.text(), "the same body");
    assertNoField(withField);
  }
  it("a path outside the base", async () => {
    const r = await wsRig();
    await unchanged(404, (h) => rawTo(r, "GET", "/other/act/ws/a", h));
  });
  it("a Host outside the allowlist", async () => {
    const r = await wsRig();
    await unchanged(403, (h) => rawTo(r, "GET", `${BASE}/act/ws/a`, h, { host: "evil.example" }));
  });
  it("a cross-site POST", async () => {
    const r = await wsRig();
    await unchanged(403, (h) =>
      rawTo(
        r,
        "POST",
        `${BASE}/act/ws/a`,
        { ...h, "sec-fetch-site": "cross-site" },
        { body: "{}" },
      ),
    );
  });
  it("a dot segment in the request-target", async () => {
    const r = await wsRig();
    const send = (h: Record<string, string>) =>
      r.core.fetch(
        new Request("http://localhost/restact/act/a", { headers: { "x-as": "alice", ...h } }),
        {},
        `${BASE}/act/ws/../a`,
      );
    const without = await send({});
    assert.equal(without.status, 400, "a dot segment is refused as it is today");
    const withField = await send(hdr);
    assert.equal(withField.status, 400);
    assert.equal(await withField.text(), await without.text());
    assertNoField(withField);
  });
  it("a second :verb segment", async () => {
    const r = await wsRig();
    const without = await scoped(r, "POST", "/ws/a:v/x:w", null, { body: "x" });
    const withField = await scoped(r, "POST", "/ws/a:v/x:w", SCOPE, { body: "x" });
    assert.equal(without.status, 501, "a second :verb segment is not implemented, as today");
    assert.equal(withField.status, 501);
    assert.equal(await withField.text(), await without.text());
    assertNoField(withField);
  });
});

describe("Vary and the echo on a cacheable answer (P l.1843-1844)", () => {
  it("a scoped object GET lists Restact-Write-Scope once and keeps every entry the unscoped answer has", async () => {
    const r = await wsRig();
    const plain = vary(await scoped(r, "GET", "/ws/a", null));
    const v = vary(await scoped(r, "GET", "/ws/a", SCOPE));
    assert.equal(v.filter((x) => x === FIELD).length, 1, v.join(","));
    for (const kept of plain) assert.ok(v.includes(kept), `${kept} stays in Vary`);
  });
  it("an unscoped GET does not list Restact-Write-Scope in Vary", async () => {
    const r = await wsRig();
    const plain = await scoped(r, "GET", "/ws/a", null);
    assert.equal(plain.status, 200);
    assert.ok(!vary(plain).includes(FIELD));
  });
  it("HEAD keeps the echo and the Vary entry", async () => {
    const r = await wsRig();
    const res = await scoped(r, "HEAD", "/ws/a", SCOPE);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get(FIELD), SCOPE);
    assert.ok(vary(res).includes(FIELD));
  });
  it("an If-None-Match hit is 304 with the echo and the Vary entry", async () => {
    const r = await wsRig();
    const first = await scoped(r, "GET", "/ws/a", null);
    const etag = first.headers.get("etag");
    assert.ok(etag, "the object has an entity tag");
    const res = await scoped(r, "GET", "/ws/a", SCOPE, { headers: { "if-none-match": etag } });
    assert.equal(res.status, 304);
    assert.equal(res.headers.get(FIELD), SCOPE);
    assert.ok(vary(res).includes(FIELD));
  });
});

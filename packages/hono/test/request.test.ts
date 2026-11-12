import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Context } from "hono";
import { restact } from "../src/index.ts";
import { BASE, rig } from "./harness.ts";

// ADR 0004 (Nathan, 2026-11-12): with no raw target from @hono/node-server, the target is the Request's own url.
// Where the runtime parsed it (Node's Request) it has no dot segments left; where it did not (Deno, workerd) the core
// sees them.
describe("restact(core) through app.request(), no Node server", () => {
  it("passes the request url as the target and answers discovery", async () => {
    const r = rig();
    const res = await r.app.request(`http://localhost${BASE}/.well-known/restact`);
    assert.equal(res.status, 200);
    assert.equal(r.fetched.length, 1, "the request reached core.fetch");
    assert.equal(r.fetched[0]?.target, `http://localhost${BASE}/.well-known/restact`);
  });

  it("serves the normalized path where the runtime parsed the url", async () => {
    const r = rig();
    const res = await r.app.request(`http://localhost${BASE}/x/%2e%2e/.well-known/restact`);
    assert.equal(res.status, 200);
  });

  // Deno hands over request.url as received (probed on Deno 2.9.7); a Request built here cannot, so the handler is
  // called with a context whose raw request carries an unparsed url.
  it("refuses a dot segment in a url the runtime did not parse, 400 invalid-input", async () => {
    const r = rig();
    const url = `http://localhost${BASE}/v1/a/../b`;
    const raw = { url, method: "GET", headers: new Headers({ host: "localhost" }) } as Request;
    const res = await restact(r.real)({ req: { raw }, env: {} } as unknown as Context);
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { restact_code?: string }).restact_code, "invalid-input");
  });

  it("round-trips an object PUT then GET", async () => {
    const r = rig();
    const put = await r.app.request(`${BASE}/v1/pets/fido`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Fido" }),
    });
    assert.ok(put.status === 200 || put.status === 201, `PUT ${put.status}`);
    const got = await r.app.request(`${BASE}/v1/pets/fido`);
    assert.equal(got.status, 200);
    assert.equal(((await got.json()) as { name?: string }).name, "Fido");
    assert.deepEqual(
      r.fetched.map((f) => f.target),
      [`http://localhost${BASE}/v1/pets/fido`, `http://localhost${BASE}/v1/pets/fido`],
    );
  });

  // A Request's Host is the URL's host here; a repeated-line value only arises on Node, but a joined one is still refused.
  for (const h of [
    "localhost, localhost",
    "localhost x",
    "localhost/x",
    "u@localhost",
    "[::1",
    "localhost:abc",
    "",
    "[zz]",
    "a%zz",
  ]) {
    it(`refuses the Host header ${JSON.stringify(h)}, not one uri-host [ ":" port ], 400 invalid-input`, async () => {
      const r = rig();
      const res = await r.app.request(`http://localhost${BASE}/.well-known/restact`, {
        headers: { host: h },
      });
      assert.equal(res.status, 400);
      // Error responses MUST use Problem Details (draft l.1656).
      assert.match(res.headers.get("content-type") ?? "", /^application\/problem\+json/);
      assert.deepEqual(await res.json(), {
        type: "about:blank",
        title: "Invalid input",
        status: 400,
        restact_code: "invalid-input",
      });
      assert.equal(r.hosts.length, 0, "the principal provider was not consulted");
    });
  }

  for (const h of ["localhost:8080", "[::1]:8080", "[::1]"]) {
    it(`a valid Host ${h} passes`, async () => {
      const res = await rig().app.request(`http://localhost${BASE}/.well-known/restact`, {
        headers: { host: h },
      });
      assert.equal(res.status, 200);
    });
  }
});

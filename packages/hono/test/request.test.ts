import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Context } from "hono";
import { restact } from "../src/index.ts";
import { BASE, listen, rig, stalled } from "./harness.ts";

// ADR 0004 (Nathan, 2026-11-12): with no raw target from @hono/node-server the target is null and the core reads the
// Request's own url. Where the runtime parsed it (Node's Request) it has no dot segments left; where it did not (Deno,
// workerd) the core sees them.
describe("restact(core) through app.request(), no Node server", () => {
  it("passes a null target, so the core reads the Request's url, and answers discovery", async () => {
    const r = rig();
    const res = await r.app.request(`http://localhost${BASE}/.well-known/restact`);
    assert.equal(res.status, 200);
    assert.equal(r.fetched.length, 1, "the request reached core.fetch");
    assert.equal(r.fetched[0]?.target, null);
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
    const url = `http://localhost${BASE}/act/a/../b`;
    const raw = { url, method: "GET", headers: new Headers({ host: "localhost" }) } as Request;
    const res = await restact(r.real)({ req: { raw }, env: {} } as unknown as Context);
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { restact_code?: string }).restact_code, "invalid-input");
  });

  // A raw target is trusted only for the request it came with: a re-dispatch with the same env, or a workerd binding
  // named `incoming`, must not stand in for the Request's own url.
  for (const [name, url] of [
    ["an outer target with a dot segment", "/legacy/./x"],
    ["a constant", "/"],
  ] as const) {
    it(`an env.incoming.url for another path (${name}) is not the target`, async () => {
      const r = rig();
      const res = await r.app.request(
        `http://localhost${BASE}/.well-known/restact`,
        {},
        { incoming: { url } },
      );
      assert.equal(res.status, 200);
      assert.equal(r.fetched[0]?.target, null);
    });
  }

  it("an env.incoming.url for this request is the target", async () => {
    const r = rig();
    const res = await r.app.request(
      `http://localhost${BASE}/x/../.well-known/restact`,
      {},
      { incoming: { url: `${BASE}/x/../.well-known/restact` } },
    );
    assert.equal(res.status, 400);
    assert.equal(r.fetched[0]?.target, `${BASE}/x/../.well-known/restact`);
  });

  it("round-trips an object PUT then GET", async () => {
    const r = rig();
    const put = await r.app.request(`${BASE}/act/pets/fido`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Fido" }),
    });
    assert.ok(put.status === 200 || put.status === 201, `PUT ${put.status}`);
    const got = await r.app.request(`${BASE}/act/pets/fido`);
    assert.equal(got.status, 200);
    assert.equal(((await got.json()) as { name?: string }).name, "Fido");
    assert.deepEqual(
      r.fetched.map((f) => f.target),
      [null, null],
    );
  });

  // The check itself lives in core.fetch (core's hosts.test.ts); this proves the adapter hands the request over.
  it("a joined Host reaches core.fetch and gets the core's 400, not an adapter copy", async () => {
    const r = rig();
    const res = await r.app.request(`http://localhost${BASE}/.well-known/restact`, {
      headers: { host: "localhost, localhost" },
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      type: "about:blank",
      title: "Invalid input",
      status: 400,
      restact_code: "invalid-input",
    });
    assert.equal(r.fetched.length, 1, "the adapter called core.fetch");
    assert.equal(r.hosts.length, 0, "the principal provider was not consulted");
  });
});

// The request deadline (#240) reaches a body the adapter hands over unread. Real timers and a 100 ms
// deadline; the only assertion is that an answer comes (408 or 504), so load cannot flip it. The exact 408 is choice
// 5 and lives in requestDeadline408.test.ts.
describe("the request deadline through the Hono adapter", () => {
  const answered = (n: number) =>
    assert.ok(n === 408 || n === 504, `status ${n}, 599 means no answer`);

  it("answers a body that never finishes, through app.request()", async () => {
    const r = rig("base", false, { requestTimeoutMs: 100 });
    const body = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
    let backstop: NodeJS.Timeout | undefined;
    const res = await Promise.race([
      r.app.request(`http://localhost${BASE}/act/pets/fido`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit),
      new Promise<Response>((resolve) => {
        backstop = setTimeout(() => resolve(new Response(null, { status: 599 })), 5000);
      }),
    ]);
    clearTimeout(backstop); // a pending timer would keep the process alive after the answer
    answered(res.status);
  });

  it("answers a body that never finishes, through a Node server", async () => {
    const r = rig("base", false, { requestTimeoutMs: 100 });
    const s = await listen(r.app);
    try {
      answered(await stalled(s.port, "PUT", `${BASE}/act/pets/fido`));
    } finally {
      await s.close();
    }
  });
});

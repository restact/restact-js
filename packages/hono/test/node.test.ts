import assert from "node:assert/strict";
import http2 from "node:http2";
import { after, before, describe, it } from "node:test";
import { anchored, BASE, deploy, HONO, listen, problemCode, raw, rig } from "./harness.ts";

// The adapter on @hono/node-server over a real socket (ADR 0004; ADR 0008 serves the harness this way).
describe("restact(core) on @hono/node-server", () => {
  let r: ReturnType<typeof rig>;
  let srv: Awaited<ReturnType<typeof listen>>;
  before(async () => {
    r = rig();
    srv = await listen(r.app);
  });
  after(() => srv.close());

  it("serves discovery under the base", async () => {
    const res = await fetch(`${srv.origin}${BASE}/.well-known/restact`);
    assert.equal(res.status, 200);
    assert.equal(r.fetched.length > 0, true, "the request reached core.fetch");
  });

  it("round-trips an object PUT then GET under <base>/act", async () => {
    const put = await fetch(`${srv.origin}${BASE}/act/pets/fido`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Fido" }),
    });
    assert.ok(put.status === 200 || put.status === 201, `PUT ${put.status}`);
    const got = await fetch(`${srv.origin}${BASE}/act/pets/fido`);
    assert.equal(got.status, 200);
    assert.equal(((await got.json()) as { name?: string }).name, "Fido");
  });

  // #717: /v1 is retired outright, so it is the same 404 as any unserved path, not a distinct refusal.
  it("<base>/v1/pets/fido answers the same 404 as an unserved path", async () => {
    const old = await fetch(`${srv.origin}${BASE}/v1/pets/fido`);
    const other = await fetch(`${srv.origin}${BASE}/nope/pets/fido`);
    assert.equal(old.status, 404);
    assert.equal(old.status, other.status);
    assert.equal(old.headers.get("content-type"), other.headers.get("content-type"));
    const body = await old.text();
    assert.equal(body, await other.text());
    assert.equal(problemCode(body), "not-found");
  });

  // ADR 0004 "Base path": a request outside the base is the core's 404, not the host's.
  it("a path outside the base is the core's 404 problem+json when mounted on *", async () => {
    const all = rig("all");
    const s = await listen(all.app);
    try {
      for (const p of ["/other/act/x", "/restactx/act/x"]) {
        const res = await fetch(`${s.origin}${p}`);
        assert.equal(res.status, 404, p);
        assert.match(res.headers.get("content-type") ?? "", /^application\/problem\+json/);
        assert.equal(problemCode(await res.text()), "not-found");
      }
      assert.equal(all.fetched.length, 2, "both reached core.fetch");
    } finally {
      await s.close();
    }
  });

  // ADR 0004 "target": WHATWG parsing removes dot segments, so only the raw target shows them to the core. From
  // @hono/node-server 2.1.13 the server refuses an encoded one itself, with an empty 400: the Hono 5 run has such a
  // version, the Hono 4 run has 2.1.6 and must see the core's answer.
  for (const t of [
    "/restact/act/a/../b",
    "/restact/act/a/./b",
    "/restact/act/a/%2e%2e/b",
    "/restact/act/a/%2E/b",
    "/restact/act/a/.%2e/b",
  ]) {
    const byServer = HONO === "hono-5" && /%2e/i.test(t);
    it(`refuses ${JSON.stringify(t)} 400 ${byServer ? "before the adapter runs" : "invalid-input, proving the raw target reached the core"}`, async () => {
      const before = r.fetched.length;
      const res = await raw(srv.port, [
        `GET ${t} HTTP/1.1`,
        `Host: 127.0.0.1:${srv.port}`,
        "Connection: close",
      ]);
      assert.equal(res.status, 400, res.head);
      if (byServer) {
        // An empty body, or the last chunk of an empty chunked one.
        assert.match(res.body, /^(0\r\n\r\n)?$/);
        assert.equal(r.fetched.length, before, "core.fetch was not called, so no verb ran");
        return;
      }
      assert.equal(problemCode(res.body), "invalid-input");
      const last = r.fetched.at(-1);
      assert.equal(r.fetched.length, before + 1, "core.fetch was called");
      assert.equal(last?.target, t, "target is the incoming url, unnormalized");
    });
  }

  // The core's Host check (RFC 9112 §3.2, #55) refuses repeated Host lines: Fetch joins them with ", ".
  const repeated: [string, string[]][] = [
    ["repeated Host lines", ["Host: 127.0.0.1", "Host: 127.0.0.1"]],
    ["repeated Host lines naming different hosts", ["Host: 127.0.0.1", "Host: evil.example"]],
  ];
  for (const [name, hostLines] of repeated) {
    it(`refuses ${name} 400 invalid-input before any store call`, async () => {
      const calls = r.hosts.length;
      const n = r.fetched.length;
      const res = await raw(srv.port, [
        `GET ${BASE}/.well-known/restact HTTP/1.1`,
        ...hostLines,
        "Connection: close",
      ]);
      assert.equal(res.status, 400, res.head);
      // @hono/node-server joins the lines with ", " and builds the URL from the first, so only the Host field shows both.
      assert.equal(problemCode(res.body), "invalid-input", res.body);
      assert.equal(r.fetched.length, n + 1, "core.fetch was called, so the core refused it");
      assert.equal(r.hosts.length, calls, "the principal provider was not consulted");
    });
  }

  // An empty Host is valid to Node's parser and to @hono/node-server; http needs a non-empty authority, so the core
  // refuses it (#55).
  it("an empty Host over HTTP/1.1 is the core's 400 invalid-input and never authenticates", async () => {
    const calls = r.hosts.length;
    const n = r.fetched.length;
    const res = await raw(srv.port, [
      `GET ${BASE}/.well-known/restact HTTP/1.1`,
      "Host:",
      "Connection: close",
    ]);
    assert.equal(res.status, 400, res.head);
    assert.equal(problemCode(res.body), "invalid-input", res.body);
    assert.equal(r.hosts.length, calls);
    assert.equal(r.fetched.length, n + 1, "core.fetch was called");
  });

  // Guard (#56): HTTP/1.0 may omit Host; the URL takes serve's hostname, so the request passes.
  it("an HTTP/1.0 request with no Host passes to the URL checks", async () => {
    const res = await raw(srv.port, [`GET ${BASE}/.well-known/restact HTTP/1.0`]);
    assert.equal(res.status, 200, res.head);
    assert.equal(r.fetched.at(-1)?.request.headers.get("host"), null);
  });

  // Guard (#56's reason): HTTP/2 carries :authority, which the adapter leaves out of the header fields, so a missing
  // Host must not be refused.
  it("an HTTP/2 request has no Host header field and still passes", async () => {
    const h2 = rig();
    const app2 = await listen(h2.app, http2.createServer);
    const client = http2.connect(app2.origin);
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = client.request({ ":path": `${BASE}/.well-known/restact` });
        req.on("response", (hd) => resolve(Number(hd[":status"])));
        req.on("error", reject);
        req.setTimeout(5000, () => req.destroy(new Error("no response within 5 s")));
        req.resume();
        req.end();
      });
      assert.equal(status, 200);
      assert.equal(h2.fetched.length, 1, "the request reached core.fetch");
      assert.equal(h2.fetched[0]?.request.headers.get("host"), null);
    } finally {
      client.close();
      await app2.close();
    }
  });

  // @hono/node-server 2.1.6 (GHSA-jpvv-r467-5p4w) refuses a backslash in the request path itself, with a 400, before
  // the adapter runs, so the core never sees one (ADR 0004 "target").
  it("a backslash in the path is 400 from the server and never reaches the core", async () => {
    const before = r.fetched.length;
    const res = await raw(srv.port, [
      "GET /restact/act/a/..\\b HTTP/1.1",
      `Host: 127.0.0.1:${srv.port}`,
      "Connection: close",
    ]);
    assert.equal(res.status, 400, res.head);
    assert.equal(r.fetched.length, before, "core.fetch was not called");
  });

  // @hono/node-server refuses a single malformed Host itself, with an empty 400, before the adapter runs
  // (verified at 2.1.6); the Problem Details form of this refusal is asserted in core's hosts.test.ts.
  for (const h of ["127.0.0.1 x", "127.0.0.1/x", "u@127.0.0.1", "[::1", "127.0.0.1:abc"]) {
    it(`a malformed Host ${JSON.stringify(h)} is 400 and never authenticates`, async () => {
      const calls = r.hosts.length;
      const res = await raw(srv.port, [
        `GET ${BASE}/.well-known/restact HTTP/1.1`,
        `Host: ${h}`,
        "Connection: close",
      ]);
      assert.equal(res.status, 400, res.head);
      assert.equal(r.hosts.length, calls);
    });
  }

  for (const h of ["127.0.0.1:PORT", "[::1]:PORT"]) {
    it(`a valid Host ${h} passes`, async () => {
      const res = await raw(srv.port, [
        `GET ${BASE}/.well-known/restact HTTP/1.1`,
        `Host: ${h.replace("PORT", String(srv.port))}`,
        "Connection: close",
      ]);
      assert.equal(res.status, 200, res.head);
    });
  }

  // @hono/node-server's fast path puts these into request.url unparsed, where URL parsing fails: the core's 400
  // Problem Details, never a 500 (RFC 9112 §3.2, draft l.1656).
  for (const h of ["1.2.3.999", "a.0x", "127.0.0.1.999"]) {
    it(`a Host ${JSON.stringify(h)} the URL parser refuses is 400 invalid-input and never authenticates`, async () => {
      const calls = r.hosts.length;
      const res = await raw(srv.port, [
        `GET ${BASE}/.well-known/restact HTTP/1.1`,
        `Host: ${h}`,
        "Connection: close",
      ]);
      assert.equal(res.status, 400, res.head);
      assert.equal(problemCode(res.body), "invalid-input", res.body);
      assert.equal(r.hosts.length, calls, "the principal provider was not consulted");
    });
  }

  // ADR 0004 "Request bodies": the adapter leaves c.req.raw's body unread and the verb gets the bytes sent.
  it("a body reaches a deployed verb byte for byte, non-UTF-8 included, and the output comes back unchanged", async () => {
    await deploy(srv.origin, "a:echo");
    const bytes = Uint8Array.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x7b, 0x22, 0x0a]);
    const n = r.fetched.length;
    const res = await fetch(`${srv.origin}${BASE}/act/a:echo`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: bytes,
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
    assert.equal(r.fetched.length, n + 1);
    assert.equal(r.fetched.at(-1)?.bodyUsed, false, "the adapter did not read the body");

    // The core's own headers survive: the same request straight to the core answers with the same ones.
    const direct = await r.real.fetch(
      new Request(`${srv.origin}${BASE}/act/a:echo`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: bytes,
      }),
      {},
      `${BASE}/act/a:echo`,
    );
    const norm = (h: Headers) => [...h].filter(([k]) => k !== "date").sort();
    assert.deepEqual(
      norm(res.headers).filter(
        ([k]) => !["connection", "keep-alive", "transfer-encoding", "content-length"].includes(k),
      ),
      norm(direct.headers).filter(([k]) => !["content-length"].includes(k)),
    );
  });

  // #691: the shared core's script default, seen through the adapter.
  it("a verb deployed without produces answers application/json", async () => {
    await anchored(srv.origin, "a:plain");
    const dep = await fetch(`${srv.origin}${BASE}/act/modules?verb=a%3Aplain&kind=action`, {
      method: "POST",
      headers: { "content-type": "text/javascript" },
      body: "export default () => 1",
    });
    assert.equal(dep.status, 201, await dep.clone().text());
    const res = await fetch(`${srv.origin}${BASE}/act/a:plain`, { method: "POST", body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("content-type"), "application/json");
  });

  // ADR 0004 "The core treats host as opaque": the Hono context is what the principal provider receives.
  it("the principal provider receives the Hono context as host", async () => {
    const n = r.hosts.length;
    const res = await fetch(`${srv.origin}${BASE}/.well-known/restact`);
    assert.equal(res.status, 200);
    assert.equal(r.hosts.length, n + 1, "the provider was consulted");
    const host = r.hosts.at(-1) as { req?: { raw?: Request }; env?: { incoming?: unknown } };
    assert.ok(host.req?.raw instanceof Request, "a Hono context carries req.raw");
    assert.equal(
      host.req.raw,
      r.fetched.at(-1)?.request,
      "its raw request is the one the core got",
    );
    assert.ok(host.env?.incoming, "it is the node-server context");
  });
});

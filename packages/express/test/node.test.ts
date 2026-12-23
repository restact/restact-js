import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { anchored, BASE, deploy, listen, MAJORS, problemCode, raw, rig } from "./harness.ts";

// Core behaviour (Host grammar, dot segments, policy) is tested in core; these prove the adapter converts the
// Express request faithfully and that the core's refusals are reached over a real socket (ADR 0004).
for (const [name, ex] of MAJORS) {
  describe(`${name}: restact(core) on node:http`, () => {
    let r: ReturnType<typeof rig>;
    let srv: Awaited<ReturnType<typeof listen>>;
    before(async () => {
      r = rig(ex);
      srv = await listen(r.app);
    });
    after(() => srv?.close());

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

    it("under a base mount a sibling prefix is Express's 404 and never reaches core.fetch", async () => {
      const n = r.fetched.length;
      const res = await fetch(`${srv.origin}/restactx/act/x`);
      assert.equal(res.status, 404);
      assert.equal(r.fetched.length, n);
    });

    it("a backslash path is Express's 404 under a base mount, never reaching core.fetch", async () => {
      const n = r.fetched.length;
      const res = await raw(srv.port, [
        "GET /restact\\act\\x HTTP/1.1",
        `Host: 127.0.0.1:${srv.port}`,
        "Connection: close",
      ]);
      assert.equal(res.status, 404, res.head);
      assert.equal(r.fetched.length, n);
    });

    // The target is req.originalUrl verbatim: WHATWG parsing would remove the dot segments the core must see.
    for (const t of [
      "/restact/act/a/../b",
      "/restact/act/a/./b",
      "/restact/act/a/%2e%2e/b",
      "/restact/act/a/%2E/b",
      "/restact/act/a/.%2e/b",
    ]) {
      it(`refuses ${JSON.stringify(t)} 400 invalid-input, proving the raw target reached the core`, async () => {
        const n = r.fetched.length;
        const res = await raw(srv.port, [
          `GET ${t} HTTP/1.1`,
          `Host: 127.0.0.1:${srv.port}`,
          "Connection: close",
        ]);
        assert.equal(res.status, 400, res.head);
        assert.equal(problemCode(res.body), "invalid-input");
        assert.equal(r.fetched.length, n + 1, "core.fetch was called");
        assert.equal(r.fetched.at(-1)?.target, t, "target is originalUrl, unnormalized");
      });
    }

    for (const [what, lines] of [
      ["repeated Host lines", ["Host: 127.0.0.1", "Host: 127.0.0.1"]],
      ["repeated Host lines naming different hosts", ["Host: 127.0.0.1", "Host: evil.example"]],
    ] as const) {
      it(`${what} reach the core, which refuses with 400 before any provider call`, async () => {
        const calls = r.hosts.length;
        const n = r.fetched.length;
        const res = await raw(srv.port, [
          `GET ${BASE}/.well-known/restact HTTP/1.1`,
          ...lines,
          "Connection: close",
        ]);
        assert.equal(res.status, 400, res.head);
        assert.equal(problemCode(res.body), "invalid-input", res.body);
        assert.equal(r.fetched.length, n + 1, "the adapter joined the lines and the core refused");
        assert.equal(r.hosts.length, calls, "the principal provider was not consulted");
      });
    }

    // An empty Host would make `http://` + `` + path parse with host `restact`; the adapter treats it as missing.
    it("an empty Host is 400 invalid-input and never authenticates", async () => {
      const calls = r.hosts.length;
      const res = await raw(srv.port, [
        `GET ${BASE}/.well-known/restact HTTP/1.1`,
        "Host:",
        "Connection: close",
      ]);
      assert.equal(res.status, 400, res.head);
      assert.equal(problemCode(res.body), "invalid-input", res.body);
      assert.equal(r.hosts.length, calls);
    });

    // Inverted from Hono: HTTP/1.0 may omit Host, and with no authority the adapter refuses rather than guess one.
    it("an HTTP/1.0 request with no Host is the adapter's 400, equal to the core's own body, and never reaches core.fetch", async () => {
      const n = r.fetched.length;
      const calls = r.hosts.length;
      const res = await raw(srv.port, [`GET ${BASE}/.well-known/restact HTTP/1.0`]);
      assert.equal(res.status, 400, res.head);
      assert.match(res.head, /^content-type: application\/problem\+json/im);
      const direct = await r.real.fetch(
        new Request(`http://127.0.0.1${BASE}/.well-known/restact`, { headers: { host: "a b" } }),
        {},
        `${BASE}/.well-known/restact`,
      );
      assert.equal(direct.status, 400, "the comparison target is the core's own refusal");
      assert.deepEqual(JSON.parse(res.body), await direct.json());
      assert.equal(r.fetched.length, n, "refused before core.fetch");
      assert.equal(r.hosts.length, calls);
    });

    it("an HTTP/1.1 request with no Host is Node's own 400 and never reaches core.fetch", async () => {
      const n = r.fetched.length;
      const res = await raw(srv.port, [
        `GET ${BASE}/.well-known/restact HTTP/1.1`,
        "Connection: close",
      ]);
      assert.equal(res.status, 400, res.head);
      assert.equal(r.fetched.length, n);
    });

    // Stronger than Hono, whose server answers some of these first: here every one is the adapter's or the core's
    // Problem, never the provider's.
    for (const h of [
      "127.0.0.1 x",
      "127.0.0.1/x",
      "u@127.0.0.1",
      "[::1",
      "127.0.0.1:abc",
      "a b",
      "1.2.3.999",
      "a.0x",
      "127.0.0.1.999",
      "127.0.0.1:99999",
    ]) {
      it(`a malformed Host ${JSON.stringify(h)} is 400 invalid-input and never authenticates`, async () => {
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

    // Forwarding fields are caller-controlled; the URL (and so the hosts check) comes from the target and Host only.
    it("X-Forwarded-Host and X-Forwarded-Proto do not steer the Request's url", async () => {
      const res = await raw(srv.port, [
        `GET ${BASE}/.well-known/restact HTTP/1.1`,
        `Host: 127.0.0.1:${srv.port}`,
        "X-Forwarded-Host: evil.example",
        "X-Forwarded-Proto: https",
        "Forwarded: host=evil.example",
        "Connection: close",
      ]);
      assert.equal(res.status, 200, res.head);
      assert.equal(
        r.fetched.at(-1)?.request.url,
        `http://127.0.0.1:${srv.port}${BASE}/.well-known/restact`,
      );
    });

    // Headers come from rawHeaders, so a repeated line arrives joined, as Fetch's Headers does, not dropped.
    it("repeated header lines reach the Request joined with a comma", async () => {
      await raw(srv.port, [
        `GET ${BASE}/.well-known/restact HTTP/1.1`,
        `Host: 127.0.0.1:${srv.port}`,
        "X-Dup: a",
        "X-Dup: b",
        "Connection: close",
      ]);
      assert.equal(r.fetched.at(-1)?.request.headers.get("x-dup"), "a, b");
    });

    it("a body reaches a deployed verb byte for byte, and the response matches a direct core.fetch", async () => {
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

      const direct = await r.real.fetch(
        new Request(`${srv.origin}${BASE}/act/a:echo`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: bytes,
        }),
        {},
        `${BASE}/act/a:echo`,
      );
      const skip = [
        "x-powered-by",
        "date",
        "connection",
        "keep-alive",
        "transfer-encoding",
        "content-length",
      ];
      const norm = (h: Headers) => [...h].filter(([k]) => !skip.includes(k)).sort();
      assert.deepEqual(norm(res.headers), norm(direct.headers));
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

    // ADR 0004 "The core treats host as opaque": the Express request is what the principal provider receives.
    it("the principal provider receives the Express req, whose originalUrl is the target", async () => {
      const n = r.hosts.length;
      await fetch(`${srv.origin}${BASE}/.well-known/restact`);
      assert.equal(r.hosts.length, n + 1, "the provider was consulted");
      const host = r.hosts.at(-1) as { originalUrl?: string; headers?: object; res?: object };
      assert.equal(host.originalUrl, `${BASE}/.well-known/restact`);
      assert.ok(host.headers && host.res, "an Express request carries headers and res");
      assert.equal(host, r.fetched.at(-1)?.host);
    });
  });

  describe(`${name}: root mount`, () => {
    it("a path outside the base is the core's 404 problem+json", async () => {
      const r = rig(ex, "root");
      const s = await listen(r.app);
      try {
        for (const p of ["/other/act/x", "/restactx/act/x"]) {
          const res = await fetch(`${s.origin}${p}`);
          assert.equal(res.status, 404, p);
          assert.match(res.headers.get("content-type") ?? "", /^application\/problem\+json/);
          assert.equal(problemCode(await res.text()), "not-found");
        }
        assert.equal(r.fetched.length, 2, "both reached core.fetch");
      } finally {
        await s.close();
      }
    });

    // Express hands the platform-normalized path to a root mount (`\` becomes `/`); the core's own check refuses it.
    it("a backslash dot-segment target is the core's 400", async () => {
      const r = rig(ex, "root");
      const s = await listen(r.app);
      try {
        const res = await raw(s.port, [
          "GET /restact/act/a/..\\b HTTP/1.1",
          `Host: 127.0.0.1:${s.port}`,
          "Connection: close",
        ]);
        assert.equal(res.status, 400, res.head);
        assert.equal(problemCode(res.body), "invalid-input");
        assert.equal(r.fetched.length, 1, "reached core.fetch");
      } finally {
        await s.close();
      }
    });
  });
}

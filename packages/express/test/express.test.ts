import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BASE, listen, MAJORS, problemCode, raw, rig } from "./harness.ts";

// Only Express routes absolute-form targets, TRACE and sub-routers to the mount (probed on both majors, ADR 0004).
for (const [name, ex] of MAJORS) {
  describe(`${name}: Express-only request forms`, () => {
    const get = (port: number, target: string, host = `127.0.0.1:${port}`) =>
      raw(port, [`GET ${target} HTTP/1.1`, `Host: ${host}`, "Connection: close"]);

    // Scheme comes from the socket, never X-Forwarded-Proto; a TLS socket must yield https links and checks.
    it("a socket marked encrypted makes the core see an https URL", async () => {
      const r = rig(ex, "base", {
        pre: (app) =>
          app.use((req, _res, next) => {
            (req.socket as { encrypted?: boolean }).encrypted = true;
            next();
          }),
      });
      const s = await listen(r.app);
      try {
        await get(s.port, `${BASE}/.well-known/restact`);
        assert.ok(
          r.fetched.at(-1)?.request.url.startsWith("https://"),
          r.fetched.at(-1)?.request.url,
        );
      } finally {
        await s.close();
      }
    });

    it("an absolute-form target is served", async () => {
      const r = rig(ex);
      const s = await listen(r.app);
      try {
        const t = `http://127.0.0.1:${s.port}${BASE}/.well-known/restact`;
        assert.equal((await get(s.port, t)).status, 200);
        assert.equal(
          r.fetched.at(-1)?.target,
          t,
          "the target is originalUrl, absolute form included",
        );
        // The scheme is case-insensitive (RFC 3986 §3.1), and Express routes it to the mount.
        assert.equal((await get(s.port, t.replace("http", "HTTP"))).status, 200);
      } finally {
        await s.close();
      }
    });

    // Negative: the URL's host comes from the absolute target, so a spoofed authority meets the core's `hosts` check
    // even though the Host field names an allowed one.
    it("an absolute-form target naming another host is 403 forbidden, and never authenticates", async () => {
      const r = rig(ex);
      const s = await listen(r.app);
      try {
        const res = await get(s.port, `http://evil.example:${s.port}${BASE}/.well-known/restact`);
        assert.equal(res.status, 403, res.head);
        assert.equal(problemCode(res.body), "forbidden");
        assert.equal(r.hosts.length, 0);
        assert.equal(r.fetched.length, 1, "the core refused it");
      } finally {
        await s.close();
      }
    });

    for (const [what, t, code] of [
      ["an unparsable authority", `http://1.2.3.999${BASE}/.well-known/restact`, "invalid-input"],
      ["a dot segment", `http://127.0.0.1:PORT${BASE}/act/a/../b`, "invalid-input"],
    ] as const) {
      it(`an absolute-form target with ${what} is 400 ${code}`, async () => {
        const r = rig(ex);
        const s = await listen(r.app);
        try {
          const res = await get(s.port, t.replace("PORT", String(s.port)));
          assert.equal(res.status, 400, res.head);
          assert.equal(problemCode(res.body), code);
          assert.equal(r.hosts.length, 0);
        } finally {
          await s.close();
        }
      });
    }

    // undici's Request refuses TRACE, so the adapter builds a GET; the core must still see TRACE and answer 405.
    it("TRACE is the core's 405 with the resource's Allow", async () => {
      const r = rig(ex);
      const s = await listen(r.app);
      try {
        const res = await raw(s.port, [
          `TRACE ${BASE}/.well-known/restact HTTP/1.1`,
          `Host: 127.0.0.1:${s.port}`,
          "Connection: close",
        ]);
        assert.equal(res.status, 405, res.head);
        assert.match(res.head, /^allow: GET, HEAD\s*$/im);
        assert.equal(problemCode(res.body), "method-not-allowed");
        assert.equal(r.fetched.length, 1, "the core answered it");
      } finally {
        await s.close();
      }
    });

    it("a core under app.use('/api', router) serves discovery and sees the full target", async () => {
      const r = rig(ex, "router");
      const s = await listen(r.app);
      try {
        const res = await fetch(`${s.origin}/api${BASE}/.well-known/restact`);
        assert.equal(res.status, 200);
        assert.ok(
          r.fetched.at(-1)?.target?.startsWith(`/api${BASE}`),
          String(r.fetched.at(-1)?.target),
        );
      } finally {
        await s.close();
      }
    });
  });
}

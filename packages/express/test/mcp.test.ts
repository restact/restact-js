// ADR 0017 through the Express adapter (both majors) over real HTTP: /mcp must reach core unchanged.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BASE, checkOversize, deploy, listen, MAJORS, rig } from "./harness.ts";

const MiB = 1024 * 1024;

for (const [name, ex] of MAJORS) {
  describe(`mcp through ${name}`, () => {
    async function up() {
      const r = rig(ex, "base", { mcp: true });
      const srv = await listen(r.app);
      await deploy(srv.origin, "a:echo");
      const post = (body: unknown) =>
        fetch(`${srv.origin}${BASE}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer t" },
          body: JSON.stringify(body),
        });
      const call = (n: string, args: unknown) =>
        post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: n, arguments: args } });
      return { r, srv, post, call };
    }

    it("initialize then tools/call list_verbs with a bearer", async () => {
      const { r, srv, post, call } = await up();
      try {
        const init = await post({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18" },
        });
        assert.equal(init.status, 200);
        const before = r.hosts.length;
        const res = await call("list_verbs", {});
        assert.equal(res.status, 200);
        const out = (await res.json()) as { result?: { isError?: boolean }; error?: unknown };
        assert.equal(out.error, undefined);
        assert.notEqual(out.result?.isError, true);
        assert.ok(
          JSON.stringify(out.result).includes("a:echo"),
          "list_verbs lists the deployed verb",
        );
        // The adapter handed the request to core (a rename of the seam breaks this).
        assert.ok(r.fetched.some((f) => f.request.url.endsWith(`${BASE}/mcp`)));
        assert.ok(r.hosts.length > before, "the tool call itself authenticated");
      } finally {
        await srv.close();
      }
    });

    it("call_function of an action is a 405 tool error, as GET of it is", async () => {
      const { srv, call } = await up();
      try {
        const http = await fetch(`${srv.origin}${BASE}/act/a:echo`, {
          headers: { authorization: "Bearer t" },
        });
        assert.equal(http.status, 405);
        await http.arrayBuffer();
        const res = await call("call_function", { route: "a:echo" });
        const out = (await res.json()) as {
          result?: { isError?: boolean; structuredContent?: { status?: number } };
          error?: unknown;
        };
        assert.equal(out.error, undefined, JSON.stringify(out.error));
        assert.equal(out.result?.isError, true);
        assert.equal(out.result?.structuredContent?.status, 405);
      } finally {
        await srv.close();
      }
    });

    it("GET /mcp is 405", async () => {
      const { srv } = await up();
      try {
        const res = await fetch(`${srv.origin}${BASE}/mcp`, {
          headers: { authorization: "Bearer t" },
        });
        assert.equal(res.status, 405);
      } finally {
        await srv.close();
      }
    });

    it("a 2 MiB call_action input passes and a declared 5 MiB request is refused before upload", async () => {
      const { srv, call } = await up();
      try {
        const ok = await call("call_action", {
          route: "a:echo",
          input: { pad: "x".repeat(2 * MiB) },
        });
        assert.equal(ok.status, 200);
        const body = (await ok.json()) as { result?: { isError?: boolean } };
        assert.notEqual(body.result?.isError, true);
        const message = (pad: string) =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "call_action", arguments: { route: "a:echo", input: { pad } } },
          });
        const pad = "x".repeat(4 * MiB + 1 - Buffer.byteLength(message("")));
        await checkOversize(
          srv.port,
          `${BASE}/mcp`,
          ["Content-Type: application/json", "Authorization: Bearer t"],
          5 * MiB,
          Buffer.from(message(pad)),
        );
      } finally {
        await srv.close();
      }
    });
  });
}

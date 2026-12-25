// The header rules of MCP revision 2026-07-28 through core.fetch, and their place after authentication.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem, fakeProvider, makeCore } from "./helpers.ts";
import { BASE, mcpHeaderSuite } from "./mcpHeaders.suite.ts";

mcpHeaderSuite({
  name: "core.fetch",
  serve: async (core) => ({
    fetch: (path, init) => core.fetch(new Request(`http://localhost${path}`, init), {}, null),
    close: async () => {},
  }),
});

describe("mcp header rules: authentication comes first", () => {
  for (const [what, revision] of [
    ["no Mcp-Method", "2026-07-28"],
    ["an unsupported revision", "2099-01-01"],
  ] as const) {
    it(`a refused credential with ${what} is 401`, async () => {
      const provider = fakeProvider(() => ({ refuse: "unauthorized" }));
      const core = makeCore({ mcp: true, principal: provider });
      const res = await core.fetch(
        new Request(`http://localhost${BASE}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", "mcp-protocol-version": revision },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
        {},
        null,
      );
      await assertProblem(res, 401, "unauthorized");
      assert.equal(provider.calls, 1);
    });
  }
});

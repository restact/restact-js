// ADR 0040 section 8, the MCP facet: list_verbs reads the same listing and invoke_verb runs a native verb through the
// facet's own invoke, so nothing in mcp.ts is native-aware and a refusal is the HTTP problem as a tool error.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { BASE, DISCOVERY } from "./helpers.ts";
import { enc, fn, text } from "./native.helpers.ts";

const MCP = `${BASE}/mcp`;
type Item = { type: string; text?: string };
type ToolResult = { isError?: boolean; content: Item[]; structuredContent?: unknown };

async function tool(r: Rig, name: string, args: unknown, as: string | null = "alice") {
  const res = await r.core.fetch(
    new Request(`http://localhost${MCP}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(as === null ? {} : { "x-as": as }) },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    {},
    null,
  );
  const out = (await res.json()) as { result?: ToolResult; error?: unknown };
  assert.equal(out.error, undefined, `tools/call ${name} answered ${JSON.stringify(out.error)}`);
  assert.ok(out.result, "a result");
  return out.result;
}

const world = () =>
  rig({
    mcp: true,
    nativeVerbs: [
      fn("d/n:echo", (c: { input: Uint8Array }) => enc(`echo:${text(c.input)}`), {
        owner: "alice",
        policy: { execute: "public" },
        produces: "text/plain",
      }),
      fn("d/n:mine", () => enc("mine"), { owner: "alice", policy: { execute: "owner" } }),
    ],
  });

describe("the MCP facet over native verbs", () => {
  it("list_verbs lists the native verb, as discovery does for the same caller", async () => {
    const r = world();
    for (const who of ["alice", "bob", null]) {
      const res = await r.core.fetch(
        new Request(`http://localhost${DISCOVERY}`, { headers: who ? { "x-as": who } : {} }),
        {},
        DISCOVERY,
      );
      const want = ((await res.json()) as { verbs: { route: string }[] }).verbs;
      assert.ok(
        want.some((e) => e.route.replace(/^\//, "") === "d/n:echo"),
        `discovery lists the native verb to ${who ?? "anonymous"}`,
      );
      const out = await tool(r, "list_verbs", {}, who);
      assert.notEqual(out.isError, true);
      assert.deepEqual((out.structuredContent as { verbs: unknown[] }).verbs, want);
    }
  });

  it("invoke_verb runs it, and its output is the HTTP answer's", async () => {
    const r = world();
    const input = { a: 1 };
    const http = await r.call(
      "GET",
      `/d/n:echo?input=${encodeURIComponent(JSON.stringify(input))}`,
      { as: "alice" },
    );
    assert.equal(http.status, 200, await http.clone().text());
    const want = await http.text();
    const out = await tool(r, "invoke_verb", { route: "d/n:echo", input });
    assert.notEqual(out.isError, true, JSON.stringify(out));
    assert.equal(out.content[0]?.text, want);
  });

  it("a refusal is the HTTP problem as a tool error, tagged with restact_verb as HTTP's is", async () => {
    const r = world();
    const http = await r.call("GET", "/d/n:mine", { as: "bob" });
    assert.ok(http.status === 403 || http.status === 404, `HTTP answered ${http.status}`);
    const want = (await http.json()) as Record<string, unknown>;
    const out = await tool(r, "invoke_verb", { route: "d/n:mine" }, "bob");
    assert.equal(out.isError, true);
    assert.deepEqual(out.structuredContent, want);
    assert.equal(want.restact_verb, ":mine");
  });
});

// ADR 0040 section 8, the MCP facet: list_verbs reads the same listing and call_function and call_action run a native verb through the
// facet's own invoke, so nothing in mcp.ts is native-aware and a refusal is the HTTP problem as a tool error.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { BASE, DISCOVERY } from "./helpers.ts";
import { act, type Ctx, enc, fn, text } from "./native.helpers.ts";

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

let written = 0;
let echoed = 0;
const world = () =>
  rig({
    mcp: true,
    nativeVerbs: [
      fn(
        "d/n:echo",
        (c: { input: Uint8Array }) => {
          echoed++;
          return enc(`echo:${text(c.input)}`);
        },
        { owner: "alice", policy: { execute: "public" }, produces: "text/plain" },
      ),
      fn("d/n:mine", () => enc("mine"), { owner: "alice", policy: { execute: "owner" } }),
      act(
        "d/n:write",
        () => {
          written++;
          return enc("wrote");
        },
        { owner: "alice", policy: { execute: "owner" }, produces: "text/plain" },
      ),
    ],
  });

describe("the MCP facet over native verbs", () => {
  it("a native action cannot create a restricted path through HTTP or MCP", async () => {
    const route = "d/n:make";
    const r = rig({
      mcp: true,
      nativeVerbs: [
        act(route, async (c: Ctx) => {
          await c.objects.setAt("x\u200by", "k", 1);
          return enc("made");
        }),
      ],
    });
    const http = await r.call("POST", `/${route}`, { as: "alice" });
    assert.equal(http.status, 422);
    const out = await tool(r, "call_action", { route });
    assert.equal(out.isError, true);
    assert.deepEqual(out.structuredContent, await http.json());
    assert.match(JSON.stringify(out.structuredContent), /invalid-input/);
    assert.equal(await r.inner.getObject("/x\u200by"), undefined);
  });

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

  it("call_function runs a function, and its output is the HTTP answer's", async () => {
    const r = world();
    const input = { a: 1 };
    echoed = 0;
    const http = await r.call(
      "GET",
      `/d/n:echo?input=${encodeURIComponent(JSON.stringify(input))}`,
      { as: "alice" },
    );
    assert.equal(http.status, 200, await http.clone().text());
    const want = await http.text();
    const out = await tool(r, "call_function", { route: "d/n:echo", input });
    assert.notEqual(out.isError, true, JSON.stringify(out));
    assert.equal(out.content[0]?.text, want);
    assert.equal(echoed, 2, "each door ran it once, so the counter sees a run");
  });

  it("a refusal is the HTTP problem as a tool error, tagged with restact_verb as HTTP's is", async () => {
    const r = world();
    const http = await r.call("GET", "/d/n:mine", { as: "bob" });
    assert.ok(http.status === 403 || http.status === 404, `HTTP answered ${http.status}`);
    const want = (await http.json()) as Record<string, unknown>;
    const out = await tool(r, "call_function", { route: "d/n:mine" }, "bob");
    assert.equal(out.isError, true);
    assert.deepEqual(out.structuredContent, want);
    assert.equal(want.restact_verb, ":mine");
  });

  it("call_action runs an action, and its output is the HTTP answer's", async () => {
    const r = world();
    const http = await r.call("POST", "/d/n:write", { as: "alice", body: {} });
    assert.equal(http.status, 200, await http.clone().text());
    const want = await http.text();
    written = 0;
    const out = await tool(r, "call_action", { route: "d/n:write" });
    assert.notEqual(out.isError, true, JSON.stringify(out));
    assert.equal(out.content[0]?.text, want);
    assert.equal(written, 1);
  });

  for (const [call, other, route, method] of [
    ["call_function", "call_action", "d/n:write", "GET"],
    ["call_action", "call_function", "d/n:echo", "POST"],
  ] as const) {
    for (const who of ["alice", "bob", null]) {
      it(`${call} of a native verb of the other kind is HTTP's 405 for ${who ?? "anonymous"}, and runs nothing`, async () => {
        const r = world();
        written = 0;
        echoed = 0;
        const http = await r.call(method, `/${route}`, { as: who });
        assert.equal(http.status, 405, await http.clone().text());
        const want = (await http.json()) as Record<string, unknown>;
        const out = await tool(r, call, { route }, who);
        assert.equal(out.isError, true, JSON.stringify(out));
        const body = out.structuredContent as Record<string, unknown>;
        assert.equal(body.status, 405);
        assert.equal(body.restact_code, want.restact_code);
        assert.equal(body.restact_verb, want.restact_verb);
        assert.match(String(body.detail), new RegExp(other));
        assert.equal(written, 0);
        assert.equal(echoed, 0);
      });
    }
  }
});

// ADR 0017 through the Hono adapter over real HTTP: the adapter must forward /mcp unchanged (method, body, headers).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { BASE, deploy, listen, rig } from "./harness.ts";

const MiB = 1024 * 1024;
let srv: Awaited<ReturnType<typeof listen>>;
let r: ReturnType<typeof rig>;

before(async () => {
  r = rig("base", true);
  srv = await listen(r.app);
  await deploy(srv.origin, "a:echo");
});
after(() => srv.close());

const post = (body: unknown) =>
  fetch(`${srv.origin}${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer t" },
    body: JSON.stringify(body),
  });
const call = (name: string, args: unknown) =>
  post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });

describe("mcp through hono", () => {
  it("initialize then tools/call list_verbs with a bearer", async () => {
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
    assert.ok(JSON.stringify(out.result).includes("a:echo"), "list_verbs lists the deployed verb");
    // The adapter handed the request to core (a rename of the seam breaks this).
    assert.ok(r.fetched.some((f) => f.request.url.endsWith(`${BASE}/mcp`)));
    assert.ok(r.hosts.length > before, "the tool call itself authenticated");
  });

  it("call_function of an action is a 405 tool error, as GET of it is", async () => {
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
  });

  it("GET /mcp is 405", async () => {
    const res = await fetch(`${srv.origin}${BASE}/mcp`, { headers: { authorization: "Bearer t" } });
    assert.equal(res.status, 405);
  });

  it("a 2 MiB call_action input passes the default cap", async () => {
    const res = await call("call_action", { route: "a:echo", input: { pad: "x".repeat(2 * MiB) } });
    assert.equal(res.status, 200);
    const out = (await res.json()) as { result?: { isError?: boolean } };
    assert.notEqual(out.result?.isError, true);
  });

  it("a 5 MiB call_action input is 413", async () => {
    const res = await call("call_action", { route: "a:echo", input: { pad: "x".repeat(5 * MiB) } });
    assert.equal(res.status, 413);
    await res.arrayBuffer();
  });
});

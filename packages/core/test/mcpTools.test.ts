// ADR 0017 sections 4 to 6: tools/call for plain verbs and objects, with parity to the same principal's HTTP request.
// The expected answer is always computed by making the HTTP request through the same core, never hard-coded.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, DETAIL, MS, slowStore } from "./deadline.helpers.ts";
import { putPolicy } from "./deploy.helpers.ts";
import { BASE, DISCOVERY, outErr, outOk } from "./helpers.ts";
import { put, putFn, putFnPublic, putPublic, putRaw } from "./invoke.helpers.ts";
import { mirrored, revisionMeta } from "./mcpHeaders.suite.ts";
import { fRig, members, OWNER_WRITE, verbAt } from "./runsAsFrame.helpers.ts";
import { HDR, scopeOf } from "./writeScope.helpers.ts";

const MCP = `${BASE}/mcp`;
const PUBLIC = { read: ["public"] };

type Item = {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: { uri: string; mimeType?: string; blob?: string };
};
type ToolResult = { isError?: boolean; content: Item[]; structuredContent?: unknown };
type Rpc = { result?: ToolResult; error?: { code: number; message: string } };

const mk = () => rig({ mcp: true });

// as: null is anonymous; the rig's provider reads x-as, so HTTP and MCP name the caller the same way.
async function rpc(
  r: Rig,
  method: string,
  params: unknown,
  as: string | null = "alice",
  headers: Record<string, string> = {},
): Promise<Rpc> {
  const res = await r.core.fetch(
    new Request(`http://localhost${MCP}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(as === null ? {} : { "x-as": as }),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    {},
    null,
  );
  return (await res.json()) as Rpc;
}

// A tools/call that must answer a tool result; the -32601 of an unimplemented method fails here, loudly.
async function tool(
  r: Rig,
  name: string,
  args: unknown,
  as: string | null = "alice",
  headers: Record<string, string> = {},
): Promise<ToolResult> {
  const out = await rpc(r, "tools/call", { name, arguments: args }, as, headers);
  assert.equal(out.error, undefined, `tools/call ${name} answered ${JSON.stringify(out.error)}`);
  assert.ok(out.result, "a result");
  return out.result;
}

// A problem as tool error: isError, the problem object as structuredContent, and the same JSON as the one text item.
function problemOf(res: ToolResult) {
  assert.equal(res.isError, true);
  assert.equal(res.content.length, 1);
  assert.equal(res.content[0]?.type, "text");
  assert.deepEqual(JSON.parse(res.content[0]?.text ?? "null"), res.structuredContent);
  return res.structuredContent as Record<string, unknown>;
}

// The tool error must equal the parsed HTTP problem (status, restact_code and every other member).
async function sameProblem(res: ToolResult, http: Response) {
  assert.match(http.headers.get("content-type") ?? "", /^application\/problem\+json/);
  const want = (await http.json()) as Record<string, unknown>;
  assert.deepEqual(problemOf(res), want);
  return want;
}

const asInput = (o: unknown) => encodeURIComponent(JSON.stringify(o));

describe("mcp tools: list_verbs", () => {
  for (const who of ["alice", null]) {
    it(`structuredContent.verbs equals discovery for ${who ?? "anonymous"}`, async () => {
      const r = mk();
      await putPublic(r, "pets/fido:noise");
      await putFnPublic(r, "pets/fido:look");
      const res = await r.core.fetch(
        new Request(`http://localhost${DISCOVERY}`, { headers: who ? { "x-as": who } : {} }),
        {},
        DISCOVERY,
      );
      const want = ((await res.json()) as { verbs: unknown[] }).verbs;
      const out = await tool(r, "list_verbs", {}, who);
      assert.notEqual(out.isError, true);
      assert.deepEqual((out.structuredContent as { verbs: unknown[] }).verbs, want);
    });
  }
});

describe("mcp tools: get_object", () => {
  it("path with and without the leading slash equals the HTTP GET", async () => {
    const r = mk();
    await seed(r.inner, "/pets/fido", { policy: PUBLIC, members: { n: 1, s: "x" } });
    const http = await r.call("GET", "/pets/fido", { as: "alice" });
    assert.equal(http.status, 200);
    const raw = await http.text();
    for (const path of ["/pets/fido", "pets/fido"]) {
      const out = await tool(r, "get_object", { path });
      assert.notEqual(out.isError, true, path);
      assert.deepEqual(out.structuredContent, JSON.parse(raw), path);
      assert.equal(out.content[0]?.text, raw, `${path}: the raw bytes`);
    }
  });

  // Core hides a non-reader's object as 404 (not 403), so the expected answer comes from HTTP, never a guess.
  it("a policy-denied object is HTTP's problem as a tool error, and no object member leaks", async () => {
    const r = mk();
    await seed(r.inner, "/pets/fido", {
      owner: "alice",
      policy: { read: ["owner"] },
      members: { secret: "s3cret" },
    });
    const http = await r.call("GET", "/pets/fido", { as: "bob" });
    assert.ok(http.status === 403 || http.status === 404, `HTTP answered ${http.status}`);
    const out = await tool(r, "get_object", { path: "/pets/fido" }, "bob");
    await sameProblem(out, http);
    assert.doesNotMatch(JSON.stringify(out), /s3cret/);
  });

  it("an object named with a percent is read by its raw name, not a decoded one", async () => {
    const r = mk();
    await seed(r.inner, "/a%20b", { policy: PUBLIC });
    await seed(r.inner, "/a b", { policy: PUBLIC, members: { decoded: true } });
    // HTTP decodes once, so %2520 reaches the literal key a%20b.
    const http = await r.call("GET", "/a%2520b", { as: "alice" });
    assert.equal(http.status, 200);
    const out = await tool(r, "get_object", { path: "/a%20b" });
    assert.notEqual(out.isError, true);
    assert.deepEqual(out.structuredContent, await http.json());
  });

  it("an object with a dot inside a name is reached by it", async () => {
    const r = mk();
    await seed(r.inner, "/a.b", { policy: PUBLIC });
    const http = await r.call("GET", "/a.b", { as: "alice" });
    assert.equal(http.status, 200);
    const out = await tool(r, "get_object", { path: "/a.b" });
    assert.notEqual(out.isError, true);
    assert.deepEqual(out.structuredContent, await http.json());
  });

  it("a . segment is 400 invalid-input", async () => {
    const body = problemOf(await tool(mk(), "get_object", { path: "/a/./b" }));
    assert.equal(body.restact_code, "invalid-input");
  });

  it("two leading slashes are 400 invalid-input: only one is read as absent", async () => {
    const r = mk();
    await seed(r.inner, "/pets/fido", { policy: PUBLIC, members: { n: 1 } });
    const out = await tool(r, "get_object", { path: "//pets/fido" });
    const body = problemOf(out);
    assert.equal(body.status, 400);
    assert.equal(body.restact_code, "invalid-input");
    assert.doesNotMatch(JSON.stringify(out), /"n"/);
  });
});

describe("mcp tools: list_objects", () => {
  it("is a 501 unsupported-feature tool error", async () => {
    const body = problemOf(await tool(mk(), "list_objects", {}));
    assert.equal(body.status, 501);
    assert.equal(body.restact_code, "unsupported-feature");
  });
});

describe("mcp tools: call_function and call_action parity", () => {
  it("a function equals GET ?input= and an action equals POST, for the same input object", async () => {
    const r = mk();
    await putFn(r, "pets/fido:look");
    await put(r, "pets/fido:noise");
    const args = { a: 1, b: "two" };
    const get = await r.call("GET", `/pets/fido:look?input=${asInput(args)}`, { as: "alice" });
    const post = await r.call("POST", "/pets/fido:noise", { as: "alice", body: args });
    assert.equal(get.status, 200);
    assert.equal(post.status, 200);
    const [wantGet, wantPost] = [await get.text(), await post.text()];
    const a = await tool(r, "call_function", { route: "pets/fido:look", input: args });
    const b = await tool(r, "call_action", { route: "pets/fido:noise", input: args });
    assert.equal(a.content[0]?.text, wantGet);
    assert.equal(b.content[0]?.text, wantPost);
    // The runner saw the same input bytes through each door.
    const seen = r.stub.calls.map((c) => new TextDecoder().decode(c.input));
    assert.equal(seen.length, 4);
    assert.equal(seen[2], seen[0], "function");
    assert.equal(seen[3], seen[1], "action");
  });

  it("a verb the caller may not execute is the HTTP 403 body, restact_verb included", async () => {
    const r = mk();
    await put(r, "a:v");
    assert.equal((await putPolicy(r, "/a:v", { execute: ["sub:alice"] })).status, 200);
    const http = await r.call("POST", "/a:v", { as: "bob", body: {} });
    assert.equal(http.status, 403);
    const body = await sameProblem(await tool(r, "call_action", { route: "a:v" }, "bob"), http);
    assert.equal(body.restact_verb, ":v");
    assert.equal(r.stub.calls.length, 0, "the runner never ran for bob");
  });

  it("a missing verb is the body HTTP gives", async () => {
    const r = mk();
    await put(r, "a:v");
    const http = await r.call("POST", "/a:nope", { as: "alice", body: {} });
    assert.equal(http.status, 404);
    await sameProblem(await tool(r, "call_action", { route: "a:nope" }), http);
  });

  it("an anonymous caller denied execute is the HTTP 401 body", async () => {
    const r = mk();
    await put(r, "a:v");
    assert.equal((await putPolicy(r, "/a:v", { execute: ["sub:alice"] })).status, 200);
    const http = await r.call("POST", "/a:v", { body: {} });
    assert.equal(http.status, 401);
    await sameProblem(await tool(r, "call_action", { route: "a:v" }, null), http);
  });
});

describe("mcp tools: route refusals", () => {
  it("a . or .. segment is 400 invalid-input and runs nothing", async () => {
    const r = mk();
    await put(r, "a:v");
    for (const route of ["a/./b:v", "a/../b:v", "./a:v"]) {
      const body = problemOf(await tool(r, "call_action", { route }));
      assert.equal(body.restact_code, "invalid-input", route);
      assert.equal(body.status, 400, route);
    }
    assert.equal(r.stub.calls.length, 0);
  });

  it("an over-long route is 400 invalid-input with the detail HTTP gives", async () => {
    const r = mk();
    const long = "p".repeat(1025);
    const http = await r.call("POST", `/${long}:v`, { as: "alice", body: {} });
    assert.equal(http.status, 400);
    const body = await sameProblem(await tool(r, "call_action", { route: `${long}:v` }), http);
    assert.equal(body.detail, "path is longer than 1024 bytes");
  });

  it("/a:v reaches the same verb as a:v, and //a:v is 400 invalid-input and runs nothing", async () => {
    const r = mk();
    await put(r, "a:v");
    const one = await tool(r, "call_action", { route: "a:v" });
    const two = await tool(r, "call_action", { route: "/a:v" });
    assert.notEqual(two.isError, true);
    assert.deepEqual(two, one);
    assert.equal(r.stub.calls.length, 2);
    const body = problemOf(await tool(r, "call_action", { route: "//a:v" }));
    assert.equal(body.status, 400);
    assert.equal(body.restact_code, "invalid-input");
    assert.equal(r.stub.calls.length, 2, "the refused route ran nothing");
  });

  it("a/:v reaches the same verb as a:v", async () => {
    const r = mk();
    await put(r, "a:v");
    const one = await tool(r, "call_action", { route: "a:v" });
    const two = await tool(r, "call_action", { route: "a/:v" });
    assert.notEqual(two.isError, true);
    assert.deepEqual(two, one);
    assert.equal(r.stub.calls.length, 2);
  });

  it("a verb deployed under a percent name is reached by the raw route, as HTTP reaches it", async () => {
    const r = mk();
    await putRaw(r, "x%41:v", { src: "raw" });
    await putRaw(r, "xA:v", { src: "decoded" }); // what a decoding route would wrongly reach
    const http = await r.call("POST", "/x%2541:v", { as: "alice", body: {} });
    assert.equal(http.status, 200);
    const out = await tool(r, "call_action", { route: "x%41:v" });
    assert.notEqual(out.isError, true);
    assert.equal(out.content[0]?.text, await http.text());
    assert.deepEqual(
      r.stub.calls.map((c) => c.source),
      ["raw", "raw"],
      "both doors ran the percent-named verb",
    );
  });

  it("a verb with a dot inside its pattern is reached by it", async () => {
    const r = mk();
    await putRaw(r, "a.b:v");
    const out = await tool(r, "call_action", { route: "a.b:v" });
    assert.notEqual(out.isError, true);
    assert.equal(r.stub.calls.length, 1);
  });
});

describe("mcp tools: authentication", () => {
  it("a provider refusal is an HTTP 401 problem before the body is read, not a tool error", async () => {
    const r = mk();
    await put(r, "a:v");
    r.provider.authenticate = () => Promise.resolve({ refuse: "unauthorized" as const });
    const res = await r.core.fetch(
      new Request(`http://localhost${MCP}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "call_action", arguments: { route: "a:v" } },
        }),
      }),
      {},
      null,
    );
    assert.equal(res.status, 401);
    assert.ok(res.headers.get("www-authenticate"), "a challenge");
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, 401);
    assert.equal(body.restact_code, "unauthorized");
    assert.equal(r.stub.calls.length, 0);
  });

  it("no decision carries between calls: a revoked credential is 401 on the second", async () => {
    const r = mk();
    await put(r, "a:v");
    const before = r.provider.calls;
    let revoked = false;
    const alice = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };
    r.provider.authenticate = () => {
      r.provider.calls++;
      return Promise.resolve(revoked ? { refuse: "unauthorized" as const } : { principal: alice });
    };
    const first = await tool(r, "call_action", { route: "a:v" }, null);
    assert.notEqual(first.isError, true);
    revoked = true;
    const secondRes = await r.core.fetch(
      new Request(`http://localhost${MCP}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "call_action", arguments: { route: "a:v" } },
        }),
      }),
      {},
      null,
    );
    assert.equal(secondRes.status, 401);
    assert.equal(
      ((await secondRes.json()) as { restact_code?: string }).restact_code,
      "unauthorized",
    );
    assert.equal(r.provider.calls - before, 2, "the provider answered each call");
  });
});

describe("mcp tools: argument schemas", () => {
  for (const call of ["call_function", "call_action"]) {
    for (const [name, args] of [
      ["no route", {}],
      ["a non-object input", { route: "a:v", input: [1] }],
      ["an extra member", { route: "a:v", extra: 1 }],
    ] as const) {
      it(`${call} with ${name} is a 400 invalid-input tool error`, async () => {
        const r = mk();
        await (call === "call_function" ? putFn : put)(r, "a:v");
        const body = problemOf(await tool(r, call, args));
        assert.equal(body.status, 400);
        assert.equal(body.restact_code, "invalid-input");
        assert.equal(r.stub.calls.length, 0, "the verb was not run");
      });
    }
  }
});

describe("mcp tools: results", () => {
  const run = async (produces: string, out: string | Uint8Array) => {
    const r = mk();
    await put(r, "a:v", { query: `produces=${encodeURIComponent(produces)}` });
    r.stub.handler = () => outOk(out);
    return tool(r, "call_action", { route: "a:v" });
  };

  it("a JSON object is structuredContent and one text item of the raw bytes", async () => {
    const raw = '{"a": 1,  "b":[2]}';
    const out = await run("application/json", raw);
    assert.deepEqual(out.structuredContent, { a: 1, b: [2] });
    assert.deepEqual(out.content, [{ type: "text", text: raw }]);
  });

  it("non-JSON UTF-8 is one text item and no structuredContent", async () => {
    const out = await run("text/plain", "héllo");
    assert.deepEqual(out.content, [{ type: "text", text: "héllo" }]);
    assert.equal(out.structuredContent, undefined);
  });

  const bin = new Uint8Array([0xff, 0xfe, 0x89, 0x00]);
  const b64 = Buffer.from(bin).toString("base64");

  it("non-UTF-8 image/png is an image item", async () => {
    const out = await run("image/png", bin);
    assert.deepEqual(out.content, [{ type: "image", data: b64, mimeType: "image/png" }]);
  });

  it("non-UTF-8 audio/ogg is an audio item", async () => {
    const out = await run("audio/ogg", bin);
    assert.deepEqual(out.content, [{ type: "audio", data: b64, mimeType: "audio/ogg" }]);
  });

  it("other non-UTF-8 is an embedded resource at the equivalent HTTP URL", async () => {
    const out = await run("application/x-thing", bin);
    assert.equal(out.content.length, 1);
    const item = out.content[0];
    assert.equal(item?.type, "resource");
    assert.equal(item?.resource?.mimeType, "application/x-thing");
    assert.equal(item?.resource?.blob, b64);
    // A colon is a pchar (RFC 3986), so it stays unencoded.
    assert.match(item?.resource?.uri ?? "", /^http:\/\/localhost\/restact\/act\/a:v$/);
  });

  it("a resource mimeType keeps the media type's parameters", async () => {
    const out = await run("application/x-thing; charset=latin1", bin);
    assert.equal(out.content[0]?.type, "resource");
    assert.equal(out.content[0]?.resource?.mimeType, "application/x-thing; charset=latin1");
  });
});

describe("mcp tools: non-object JSON is structured only on 2026-07-28", () => {
  const rigWithArray = async () => {
    const r = mk();
    await put(r, "a:v", { query: "produces=application%2Fjson" });
    r.stub.handler = () => outOk("[1]");
    return r;
  };

  it("2025-06-18 and no header give text only", async () => {
    const r = await rigWithArray();
    for (const headers of [{ "mcp-protocol-version": "2025-06-18" }, {}] as Record<
      string,
      string
    >[]) {
      const out = await tool(r, "call_action", { route: "a:v" }, "alice", headers);
      assert.equal(out.structuredContent, undefined, JSON.stringify(headers));
      assert.deepEqual(out.content, [{ type: "text", text: "[1]" }]);
    }
  });

  const call = (version: string) => ({
    name: "call_action",
    arguments: { route: "a:v" },
    _meta: revisionMeta(version),
  });

  it("2026-07-28 after an initialize that settled on 2025-11-25 carries structuredContent [1]", async () => {
    const r = await rigWithArray();
    const init = await rpc(r, "initialize", { protocolVersion: "2026-07-28" });
    assert.equal((init.result as { protocolVersion?: string }).protocolVersion, "2025-11-25");
    const out = await rpc(
      r,
      "tools/call",
      call("2026-07-28"),
      "alice",
      mirrored("tools/call", "call_action"),
    );
    assert.deepEqual(out.result?.structuredContent, [1]);
    assert.deepEqual(out.result?.content, [{ type: "text", text: "[1]" }]);
  });

  it("2026-07-28 with no initialize carries structuredContent [1]", async () => {
    const r = await rigWithArray();
    const headers = mirrored("tools/call", "call_action");
    const out = await rpc(r, "tools/call", call("2026-07-28"), "alice", headers);
    assert.equal(out.error, undefined, JSON.stringify(out.error));
    assert.deepEqual(out.result?.structuredContent, [1]);
  });

  it("_meta naming an unsupported revision is a JSON-RPC error and runs nothing", async () => {
    const r = await rigWithArray();
    const out = await rpc(r, "tools/call", call("2099-01-01"));
    assert.equal(out.result, undefined);
    assert.equal(out.error?.code, -32022);
    assert.equal(r.stub.calls.length, 0);
  });
});

describe("mcp tools: fidelity and guards", () => {
  it("a BOM-prefixed JSON output is passed through byte for byte, never structured", async () => {
    const r = mk();
    await put(r, "a:v", { query: "produces=application%2Fjson" });
    r.stub.handler = () => outOk(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]));
    const http = await r.call("POST", "/a:v", { as: "alice" });
    const want = new Uint8Array(await http.arrayBuffer());
    const out = await tool(r, "call_action", { route: "a:v" });
    assert.equal(out.content.length, 1);
    assert.deepEqual(new TextEncoder().encode(out.content[0]?.text ?? ""), want);
    assert.equal(out.structuredContent, undefined);
  });

  it("get_object of a verb path is 400 and runs no verb", async () => {
    const r = mk();
    await putFn(r, "a:v");
    for (const path of ["a:v", "a:v/code"]) {
      const out = await tool(r, "get_object", { path });
      assert.equal(problemOf(out).restact_code, "invalid-input", path);
    }
    assert.equal(r.stub.calls.length, 0);
  });

  it("a verb producing text/json gets structuredContent", async () => {
    const r = mk();
    await put(r, "a:v", { query: "produces=text%2Fjson" });
    r.stub.handler = () => outOk('{"k":1}');
    const out = await tool(r, "call_action", { route: "a:v" });
    assert.deepEqual(out.structuredContent, { k: 1 });
  });

  it("call_action a:v/code is a tagged 404 and runs nothing", async () => {
    const r = mk();
    await put(r, "a:v");
    const body = problemOf(await tool(r, "call_action", { route: "a:v/code" }));
    assert.equal(body.status, 404);
    assert.equal(body.restact_verb, ":v/code");
    assert.equal(r.stub.calls.length, 0);
  });

  it("call_action of an object-shaped route is a plain 404", async () => {
    const r = mk();
    await put(r, "a:v");
    const body = problemOf(await tool(r, "call_action", { route: "a" }));
    assert.equal(body.status, 404);
    assert.equal(body.restact_verb, undefined);
    assert.equal(r.stub.calls.length, 0);
  });

  it("call_action a:v/b:w is the 501 HTTP gives", async () => {
    const r = mk();
    await put(r, "a:v");
    const http = await r.call("POST", "/a:v/b:w", { as: "alice" });
    assert.equal(http.status, 501);
    await sameProblem(await tool(r, "call_action", { route: "a:v/b:w" }), http);
    assert.equal(r.stub.calls.length, 0);
  });

  for (const route of ["", "/"]) {
    it(`call_action of ${JSON.stringify(route)} is what HTTP answers for the act root, after the credential check`, async () => {
      const r = mk();
      const http = await r.call("POST", "/", { as: "alice" });
      assert.equal(http.status, 404);
      await sameProblem(await tool(r, "call_action", { route }), http);
      // A refused credential is an HTTP answer before the message is read, whatever the tool.
      const bad = await r.core.fetch(
        new Request(`http://localhost${MCP}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-as": "nobody" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "call_action", arguments: { route } },
          }),
        }),
        {},
        null,
      );
      assert.equal(bad.status, (await r.call("POST", "/", { as: "nobody" })).status);
    });
  }

  it("call_function a:v/x is the tagged 404 HTTP gives", async () => {
    const r = mk();
    await put(r, "a:v");
    const http = await r.call("GET", "/a:v/x", { as: "alice" });
    assert.equal(http.status, 404);
    const body = await sameProblem(await tool(r, "call_function", { route: "a:v/x" }), http);
    assert.equal(body.restact_verb, ":v/x");
    assert.equal(r.stub.calls.length, 0);
  });

  for (const path of ["", "/"]) {
    it(`get_object of ${JSON.stringify(path)} is what HTTP answers for the act root, after the credential check`, async () => {
      const r = mk();
      const http = await r.call("GET", "/", { as: "alice" });
      await sameProblem(await tool(r, "get_object", { path }), http);
      let seen = 0;
      const orig = r.provider.authenticate.bind(r.provider);
      r.provider.authenticate = ((...a: Parameters<typeof orig>) => {
        seen++;
        return orig(...a);
      }) as typeof orig;
      await tool(r, "get_object", { path });
      assert.equal(seen, 1, "authenticated before the answer");
    });
  }

  it("a 2026-07-28 _meta that the MCP-Protocol-Version header disagrees with is -32020 and runs nothing", async () => {
    const r = mk();
    await put(r, "a:v", { query: "produces=application%2Fjson" });
    r.stub.handler = () => outOk("[1]");
    const out = await rpc(
      r,
      "tools/call",
      { name: "call_action", arguments: { route: "a:v" }, _meta: revisionMeta("2026-07-28") },
      "alice",
      { ...mirrored("tools/call", "call_action"), "mcp-protocol-version": "2025-06-18" },
    );
    assert.equal(out.result, undefined);
    assert.equal(out.error?.code, -32020);
    assert.equal(r.stub.calls.length, 0);
  });

  it("the resource uri of a route sent with a leading slash is the one of the route without it", async () => {
    const r = mk();
    await put(r, "a:v", { query: "produces=application%2Fx-thing" });
    r.stub.handler = () => outOk(new Uint8Array([0xff, 0xfe]));
    const out = await tool(r, "call_action", { route: "/a:v" });
    assert.equal(out.content[0]?.resource?.uri, "http://localhost/restact/act/a:v");
  });

  it("the resource uri percent-encodes a percent: x%41:v is .../act/x%2541:v", async () => {
    const r = mk();
    await put(r, "x%41:v", { query: "produces=application%2Fx-thing" });
    r.stub.handler = () => outOk(new Uint8Array([0xff, 0xfe]));
    const out = await tool(r, "call_action", { route: "x%41:v" });
    assert.equal(out.content[0]?.resource?.uri, "http://localhost/restact/act/x%2541:v");
  });
});

describe("mcp tools: the request deadline (#240)", () => {
  // A tool call whose store read is held past the deadline answers a tool error with the 504 problem, as it answers
  // any refusal: the HTTP exchange itself is a 200 (the request deadline record, Consequences).
  async function held(t: TestContext) {
    const c = clock(t);
    const slow = slowStore(t);
    const r = rig({
      mcp: true,
      objects: slow.objects,
      verbs: slow.verbs,
      requestTimeoutMs: MS,
    } as Parameters<typeof rig>[0]);
    await put(r, "a:v");
    await seed(r.inner, "/pets/fido", { members: { n: 1 }, policy: PUBLIC });
    slow.calls.length = 0;
    return { c, slow, r };
  }
  async function timedOut(
    c: Awaited<ReturnType<typeof held>>["c"],
    slow: Awaited<ReturnType<typeof held>>["slow"],
    key: string,
    p: Promise<Rpc>,
  ) {
    await slow.reached(key);
    await c.advance(MS);
    const rpcOut = await answeredAfter(p);
    assert.equal(rpcOut.error, undefined);
    const body = problemOf(rpcOut.result as ToolResult);
    assert.equal(body.status, 504);
    assert.equal(body.restact_code, "timeout");
    assert.equal(body.detail, DETAIL, "the fixed detail");
  }

  it("call_action with the route lookup held is a tool error with the 504 problem", async (t) => {
    const { c, slow, r } = await held(t);
    slow.hold("verbs.candidates");
    await timedOut(
      c,
      slow,
      "verbs.candidates",
      rpc(r, "tools/call", { name: "call_action", arguments: { route: "a:v" } }),
    );
    assert.equal(r.stub.calls.length, 0, "the verb never ran");
  });

  it("get_object with the object read held is a tool error with the 504 problem", async (t) => {
    const { c, slow, r } = await held(t);
    slow.hold("objects.getAccess");
    slow.hold("objects.getObject");
    await timedOut(
      c,
      slow,
      "objects.getObject",
      rpc(r, "tools/call", { name: "get_object", arguments: { path: "/pets/fido" } }),
    );
  });

  it("list_verbs with the verb listing held is a tool error with the 504 problem", async (t) => {
    const { c, slow, r } = await held(t);
    slow.hold("verbs.list");
    await timedOut(
      c,
      slow,
      "verbs.list",
      rpc(r, "tools/call", { name: "list_verbs", arguments: {} }),
    );
  });
});

describe("mcp tools: call_action of a verb that runs as its owner (ADR 0038 section 11)", () => {
  it("switches as an HTTP call does: bob's call writes what only alice may write", async () => {
    const r = fRig({ mcp: true });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await verbAt(r, "a/b:v", [["set", "n", "x"]], { runs: true });
    const out = await tool(r, "call_action", { route: "a/b:v" }, "bob");
    assert.equal(r.calls.length, 1, "the verb ran (the intercept fired)");
    assert.notEqual(out.isError, true, JSON.stringify(out));
    assert.equal((await members(r))?.n, "x");
  });
  it("control: without the opt-in the same call is refused bob's write", async () => {
    const r = fRig({ mcp: true });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await verbAt(r, "a/b:v", [["set", "n", "x"]]);
    await tool(r, "call_action", { route: "a/b:v" }, "bob");
    assert.equal(r.calls.length, 1);
    assert.deepEqual(await members(r), {});
  });
});

describe("mcp tools: call_action of an owner-run verb under a write scope (ADR 0038 section 7)", () => {
  const scope = { [HDR]: scopeOf("a/b") };
  const world = async () => {
    const r = fRig({ mcp: true });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await verbAt(r, "a/b:v", [["set", "n", "x"]], { runs: true });
    return r;
  };
  it("bob's scoped call is the tool error 403 with the fixed detail, and nothing ran", async () => {
    const r = await world();
    const out = await tool(r, "call_action", { route: "a/b:v" }, "bob", scope);
    const p = problemOf(out);
    assert.equal(p.status, 403);
    assert.equal(p.restact_code, "forbidden");
    assert.equal(
      p.detail,
      "this verb runs as another principal, outside the request's write scope",
    );
    assert.equal(r.calls.length, 0, "the verb did not run");
    assert.deepEqual(await members(r), {});
  });
  it("control: the same call without the scope runs", async () => {
    const r = await world();
    const out = await tool(r, "call_action", { route: "a/b:v" }, "bob");
    assert.notEqual(out.isError, true, JSON.stringify(out));
    assert.equal(r.calls.length, 1, "the verb ran (the intercept fired)");
  });
  it("the scoping caller's own call runs", async () => {
    const r = await world();
    const out = await tool(r, "call_action", { route: "a/b:v" }, "alice", scope);
    assert.notEqual(out.isError, true, JSON.stringify(out));
    assert.equal(r.calls.length, 1);
  });
});

describe("mcp tools: call_action of a failed verb carries the problem HTTP gives (ADR 0045)", () => {
  for (const [who, admitted] of [
    ["alice", true],
    ["bob", false],
  ] as const) {
    it(`${who} ${admitted ? "gets" : "does not get"} restact_failure, in both the structured content and the text`, async () => {
      const r = mk();
      await putPublic(r, "a:v");
      const message = "Error: SECRET-7f3a\n    at invoke (eval_script:3:10)\n";
      r.stub.handler = () => outErr("script-error", message);
      const http = await r.call("POST", "/a:v", { as: who, body: {} });
      assert.equal(http.status, 422);
      const out = await tool(r, "call_action", { route: "a:v" }, who);
      // problemOf, inside sameProblem, has already compared the text item with the structured content
      const body = await sameProblem(out, http);
      assert.equal(r.stub.calls.length, 2, "both doors ran the verb");
      assert.equal(body.detail, "the verb's script failed");
      if (admitted) {
        assert.deepEqual(body.restact_failure, {
          message,
          source: { name: "a:v" },
          line: 3,
          column: 10,
        });
      } else {
        assert.equal(body.restact_failure, undefined);
        assert.doesNotMatch(JSON.stringify(out), /SECRET|eval_script/);
      }
    });
  }
});

describe("mcp tools: invoke_verb is not a tool", () => {
  it("is the -32602 unknown-tool answer and runs nothing", async () => {
    const r = mk();
    await put(r, "a:v");
    const out = await rpc(r, "tools/call", { name: "invoke_verb", arguments: { route: "a:v" } });
    assert.deepEqual(out.error, { code: -32602, message: "Unknown tool" });
    assert.equal(out.result, undefined);
    assert.equal(r.stub.calls.length, 0);
  });
});

describe("mcp tools: a function through call_function", () => {
  it("a verb the caller may not execute is the body GET gives", async () => {
    const r = mk();
    await putFn(r, "a:v");
    assert.equal((await putPolicy(r, "/a:v", { execute: ["sub:alice"] })).status, 200);
    for (const as of ["bob", null]) {
      const http = await r.call("GET", "/a:v", { as });
      assert.equal(http.status, as === null ? 401 : 403);
      await sameProblem(await tool(r, "call_function", { route: "a:v" }, as), http);
    }
    assert.equal(r.stub.calls.length, 0);
  });

  it("a failed function is the problem GET gives", async () => {
    const r = mk();
    await putFn(r, "a:v");
    r.stub.handler = () => outErr("script-error", "Error: boom\n");
    const http = await r.call("GET", "/a:v", { as: "alice" });
    assert.equal(http.status, 422);
    await sameProblem(await tool(r, "call_function", { route: "a:v" }), http);
    assert.equal(r.stub.calls.length, 2, "both doors ran the verb");
  });
});

// Compares with the HTTP request that uses the other kind's method, which HTTP answers 405.
const WRONG = [
  { kind: "action", a: "an", call: "call_function", other: "call_action", method: "GET" },
  { kind: "function", a: "a", call: "call_action", other: "call_function", method: "POST" },
] as const;

describe("mcp tools: a route of the other kind", () => {
  for (const { kind, a, call, other, method } of WRONG) {
    for (const [who, as] of [
      ["the owner", "alice"],
      ["a caller without execute", "bob"],
      ["an anonymous caller", null],
    ] as const) {
      it(`${call} of ${a} ${kind} by ${who} is HTTP's 405, names ${other}, and runs nothing`, async () => {
        const r = mk();
        await (kind === "function" ? putFn : put)(r, "a:v");
        assert.equal((await putPolicy(r, "/a:v", { execute: ["sub:alice"] })).status, 200);
        const http = await r.call(method, "/a:v", { as });
        assert.equal(http.status, 405);
        const want = (await http.json()) as Record<string, unknown>;
        const body = problemOf(await tool(r, call, { route: "a:v" }, as));
        assert.equal(body.status, 405);
        assert.equal(body.restact_code, want.restact_code);
        assert.equal(body.restact_code, "method-not-allowed");
        assert.equal(body.restact_verb, want.restact_verb);
        assert.equal(body.restact_verb, ":v");
        assert.match(String(body.detail), new RegExp(other));
        assert.equal(r.stub.calls.length, 0);
      });
    }
  }

  // The 405 is decided on the resolved verb, not on the input: an input the verb would take changes nothing.
  it("call_function of an action that writes, with input, writes nothing", async () => {
    const r = fRig({ mcp: true });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await verbAt(r, "a/b:v", [["set", "n", "x"]]);
    const body = problemOf(await tool(r, "call_function", { route: "a/b:v", input: { a: 1 } }));
    assert.equal(body.status, 405);
    assert.equal(r.calls.length, 0, "the verb did not run");
    assert.deepEqual(await members(r), {});
  });

  for (const call of ["call_function", "call_action"]) {
    it(`${call} of a route with no verb stays 404`, async () => {
      const r = mk();
      await put(r, "a:v");
      await putFn(r, "a:f");
      for (const route of ["a:nope", "a", "a:v/code", "a:f/code"]) {
        const body = problemOf(await tool(r, call, { route }));
        assert.equal(body.status, 404, route);
        assert.equal(body.restact_code, "not-found", route);
      }
      assert.equal(r.stub.calls.length, 0);
    });
  }
});

describe("mcp tools: get_operation", () => {
  for (const name of [
    "",
    "x",
    "operations",
    "operations/",
    "/operations/x",
    "operations//x",
    "operations/x/",
    "operations/x/y",
  ]) {
    it(`name ${JSON.stringify(name)} is a 400 invalid-input tool error`, async () => {
      const body = problemOf(await tool(mk(), "get_operation", { name }));
      assert.equal(body.status, 400);
      assert.equal(body.restact_code, "invalid-input");
    });
  }

  for (const [why, args] of [
    ["no name", {}],
    ["a non-string name", { name: 1 }],
    ["an extra member", { name: "operations/x", route: "a:v" }],
  ] as const) {
    it(`${why} is a 400 invalid-input tool error`, async () => {
      const body = problemOf(await tool(mk(), "get_operation", args));
      assert.equal(body.status, 400);
      assert.equal(body.restact_code, "invalid-input");
    });
  }

  // A name is raw, so each of these is one id segment. No URL carries `..`, and the 404 body is the same for every
  // id, so the HTTP answer compared with is that of a plain one.
  for (const name of ["operations/..", "operations/%2e", "operations/a\nb"]) {
    it(`name ${JSON.stringify(name)} is the 404 of any operation`, async () => {
      const r = mk();
      const http = await r.core.fetch(
        new Request(`http://localhost${BASE}/operations/abc`, { headers: { "x-as": "alice" } }),
        {},
        null,
      );
      assert.equal(http.status, 404);
      await sameProblem(await tool(r, "get_operation", { name }), http);
    });
  }

  for (const who of ["alice", null]) {
    it(`a well-formed name is the body GET <base>/operations/<id> gives ${who ?? "anonymous"}`, async () => {
      const r = mk();
      const http = await r.core.fetch(
        new Request(`http://localhost${BASE}/operations/abc`, {
          headers: who ? { "x-as": who } : {},
        }),
        {},
        null,
      );
      assert.equal(http.status, 404);
      const body = await sameProblem(
        await tool(r, "get_operation", { name: "operations/abc" }, who),
        http,
      );
      assert.equal(body.restact_code, "not-found");
    });
  }
});

describe("mcp tools: no wait loop", () => {
  it("call_action with Prefer: respond-async answers the verb's final result, not an operation", async () => {
    const r = mk();
    await put(r, "a:v", { query: "produces=application%2Fjson" });
    r.stub.handler = () => outOk('{"done":true}');
    const out = await tool(r, "call_action", { route: "a:v" }, "alice", {
      prefer: "respond-async",
    });
    assert.notEqual(out.isError, true, JSON.stringify(out));
    assert.deepEqual(out.structuredContent, { done: true });
    assert.deepEqual(out.content, [{ type: "text", text: '{"done":true}' }]);
    assert.equal(r.stub.calls.length, 1, "the verb ran to its end");
  });
});

describe("mcp tools: call_function is read-only", () => {
  it("a function's property writes and action call are refused as over GET, and nothing changes", async () => {
    const r = fRig({ mcp: true });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: { n: "0" } });
    // alice owns the object, so only the verb's kind stands between her call and each write.
    await verbAt(r, "a/b:act", [["set", "n", "action"]]);
    await verbAt(
      r,
      "a/b:f",
      [
        ["set", "n", "x"],
        ["setSubject", "who"],
        ["call", "a/b:act"],
      ],
      { decl: { kind: "function" } },
    );
    const http = await r.call("GET", "/a/b:f", { as: "alice" });
    assert.equal(http.status, 200, await http.clone().text());
    const want = await http.text();
    assert.deepEqual(JSON.parse(want).codes, Array(3).fill("forbidden-side-effect"));
    const out = await tool(r, "call_function", { route: "a/b:f" });
    assert.notEqual(out.isError, true, JSON.stringify(out));
    assert.equal(out.content[0]?.text, want);
    assert.equal(r.calls.length, 2, "the function ran once by each door, the action never");
    assert.deepEqual(await members(r), { n: "0" });
  });
});

describe("mcp tools: what a call keeps of its message", () => {
  const send = async (r: Rig, body: string) => {
    const res = await r.core.fetch(
      new Request(`http://localhost${MCP}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body,
      }),
      {},
      null,
    );
    return (await res.json()) as Rpc & { id?: unknown };
  };
  const msg = (id: unknown, params: string) =>
    `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"method":"tools/call","params":${params}}`;
  const action = (rest = "") => `{"name":"call_action","arguments":{"route":"a:v"${rest}}}`;

  for (const id of ["req-é", "", 0, 7, -1.5]) {
    it(`echoes the id ${JSON.stringify(id)} on a result and on a JSON-RPC error`, async () => {
      const r = mk();
      await put(r, "a:v");
      const ok = await send(r, msg(id, action()));
      assert.ok(ok.result && !ok.result.isError);
      assert.equal(ok.id, id);
      const unknown = await send(r, msg(id, '{"name":"nope"}'));
      assert.equal(unknown.error?.code, -32602);
      assert.equal(unknown.id, id);
    });
  }

  for (const [name, rest, want] of [
    ["an absent input is no bytes", "", ""],
    ["an empty input is {}", ',"input":{}', "{}"],
    ["a null member stays null", ',"input":{"a":null}', '{"a":null}'],
    [
      "the input is the parsed value encoded again, not a slice of the body",
      ',"input": { "b": 1.0, "a": -0, "s": "é\\/", "n": [ {} ] }',
      '{"b":1,"a":0,"s":"é/","n":[{}]}',
    ],
  ] as const) {
    it(`what the verb receives: ${name}`, async () => {
      const r = mk();
      await put(r, "a:v");
      const out = await send(r, msg(1, action(rest)));
      assert.ok(out.result && !out.result.isError, JSON.stringify(out));
      assert.equal(r.stub.calls.length, 1);
      assert.equal(new TextDecoder().decode(r.stub.calls[0]?.input), want);
    });
  }

  // `input` is an object by the tool's schema, so a null is refused and never sent on as the text `null`.
  it("a null input is a 400 invalid-input tool error and runs nothing", async () => {
    const r = mk();
    await put(r, "a:v");
    const body = problemOf(await tool(r, "call_action", { route: "a:v", input: null }));
    assert.equal(body.status, 400);
    assert.equal(r.stub.calls.length, 0);
  });

  it("arguments may be absent or an object, and anything else is -32602", async () => {
    const r = mk();
    for (const params of [{}, { arguments: {} }]) {
      const out = await rpc(r, "tools/call", { name: "list_verbs", ...params });
      assert.equal(out.error, undefined, JSON.stringify(params));
      assert.ok(out.result && !out.result.isError, JSON.stringify(params));
    }
    for (const args of [null, [], "x", 1, false]) {
      const out = await rpc(r, "tools/call", { name: "list_verbs", arguments: args });
      const label = JSON.stringify(args);
      assert.deepEqual(out.error, { code: -32602, message: "Invalid params" }, label);
      assert.equal(out.result, undefined, label);
    }
  });

  it("an unknown tool is refused before its arguments are read", async () => {
    const out = await rpc(mk(), "tools/call", {
      name: "nope",
      arguments: { route: "a/./b:v", input: [1] },
    });
    assert.deepEqual(out.error, { code: -32602, message: "Unknown tool" });
  });

  it("the arguments' schema is refused before the route's grammar", async () => {
    const body = problemOf(await tool(mk(), "call_action", { route: "a:v/b:w", input: [1] }));
    assert.equal(body.status, 400, "not the 501 of a second verb");
  });

  // The input's own size cap is met where HTTP meets it: after the route's grammar and the verb's lookup.
  it("an input over the runner's cap is refused after the route is", async () => {
    const r = rig({ mcp: { maxRequestBytes: 14 * 1024 * 1024 } });
    await put(r, "a:v");
    const input = { s: "x".repeat(12 * 1024 * 1024) };
    for (const [route, status] of [
      ["a:v/b:w", 501],
      ["a:nope", 404],
      ["a:v", 413],
    ] as const) {
      const body = problemOf(await tool(r, "call_action", { route, input }));
      assert.equal(body.status, status, route);
    }
    assert.equal(r.stub.calls.length, 0);
  });
});

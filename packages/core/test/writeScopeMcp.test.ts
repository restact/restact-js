// Restact-Write-Scope on the MCP facet (#323, M l.128-133, ADR 0035 section 7): the field is read on a tools/call of
// call_function and call_action; every other message or tool refuses it with 400 before authentication. POST <base>/mcp goes
// through core.fetch over a real core and memoryStore(); the runner counts runs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem, BASE, fakeProvider, makeCore, stubRunner } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { objectRig, seed, text } from "./object.helpers.ts";
import { HDR, SCOPE403, scopeOf } from "./writeScope.helpers.ts";
import { DETAIL } from "./writeScopeRig.helpers.ts";

const MCP = `${BASE}/mcp`;
const IN = scopeOf("a/b");
const OUT = scopeOf("other/x");
const MCP_TOOL = "this tool does not take Restact-Write-Scope";
const MCP_MESSAGE = "only a tools/call of call_function or call_action takes Restact-Write-Scope";
const PUBLIC_EXEC = { execute: ["public"] };

type Problem = { status?: number; restact_code?: string; detail?: string };
type ToolResult = { isError?: boolean; content: { text?: string }[]; structuredContent?: Problem };
type Rpc = { result?: ToolResult; error?: { code: number; message: string } };

// The mcp option is not in objectRig's type; the rig underneath passes it through.
const mk = () => objectRig({ mcp: true } as unknown as Parameters<typeof objectRig>[0]);
type R = ReturnType<typeof mk>;

// A world with /a/b owned by alice and a verb at a/b:v that writes member m of it. Its program is the caller's.
async function world() {
  const r = mk();
  await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
  await putRaw(r, "a/b:v", { owner: "alice", policy: PUBLIC_EXEC });
  r.use(async (o) => o.setAt?.("/a/b", "m", text("x")));
  return r;
}
const members = async (r: R) => (await r.inner.getObject("/a/b"))?.members;

async function post(
  r: R,
  message: unknown,
  o: { as?: string | null; field?: string | null; method?: string; raw?: string } = {},
): Promise<Response> {
  const field = o.field === undefined ? null : o.field;
  const as = o.as === undefined ? "alice" : o.as;
  return r.core.fetch(
    new Request(`http://localhost${MCP}`, {
      method: o.method ?? "POST",
      headers: {
        "content-type": "application/json",
        ...(as === null ? {} : { "x-as": as }),
        ...(field === null ? {} : { [HDR]: field }),
      },
      ...((o.method ?? "POST") === "POST" ? { body: o.raw ?? JSON.stringify(message) } : {}),
    }),
    {},
    null,
  );
}

const call = (name: unknown, args: unknown = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});
const invoke = (args: unknown = { route: "a/b:v" }) => call("call_action", args);

// A tool error: a 200 JSON-RPC result whose content is the problem, as ADR 0017 section 6 writes it.
async function toolError(res: Response, status: number, code: string, detail?: string) {
  const text = await res.clone().text();
  assert.equal(res.status, 200, text);
  const out = JSON.parse(text) as Rpc;
  assert.equal(out.error, undefined, text);
  assert.equal(out.result?.isError, true, text);
  assert.equal(out.result?.structuredContent?.status, status, text);
  assert.equal(out.result?.structuredContent?.restact_code, code, text);
  if (detail !== undefined) assert.equal(out.result?.structuredContent?.detail, detail, text);
  return out.result;
}
const ok = async (res: Response) => {
  const text = await res.clone().text();
  const out = JSON.parse(text) as Rpc;
  assert.equal(res.status, 200, text);
  assert.ok(out.result && out.result.isError !== true, text);
  return out.result;
};

describe("call_action with a valid scope (ADR 0035 section 7, P l.1799-1803)", () => {
  it("a write inside the scope succeeds and the HTTP response carries the field", async () => {
    const r = await world();
    const res = await post(r, invoke(), { field: IN });
    await ok(res);
    assert.equal(res.headers.get(HDR), IN);
    assert.deepEqual(await members(r), { n: 1, m: "x" });
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("a member and a route sent with one leading slash are read without it, and the echo has none", async () => {
    const r = await world();
    const res = await post(r, invoke({ route: "/a/b:v" }), { field: scopeOf("/a/b") });
    await ok(res);
    assert.equal(res.headers.get(HDR), IN);
    assert.deepEqual(await members(r), { n: 1, m: "x" });
    const out = await post(r, invoke(), { field: scopeOf("/other/x") });
    await toolError(out, 403, "forbidden", SCOPE403);
    assert.equal(out.headers.get(HDR), OUT);
  });

  it("two leading slashes in a member are the 400 of a malformed value, with no echo", async () => {
    const r = await world();
    const res = await post(r, invoke(), { field: scopeOf("//a/b") });
    await toolError(res, 400, "invalid-input", DETAIL.MEMBER);
    assert.equal(res.headers.get(HDR), null);
    assert.deepEqual(await members(r), { n: 1 });
  });

  it("a write outside the scope is a 403 forbidden tool error with the echo and writes nothing", async () => {
    const r = await world();
    const res = await post(r, invoke(), { field: OUT });
    await toolError(res, 403, "forbidden", SCOPE403);
    assert.equal(res.headers.get(HDR), OUT);
    assert.deepEqual(await members(r), { n: 1 });
    assert.equal(
      r.imports().length,
      1,
      "the verb ran and was refused at the write (the intercept fired)",
    );
  });

  it("the no-writes scope refuses the same write", async () => {
    const r = await world();
    const res = await post(r, invoke(), { field: "none" });
    await toolError(res, 403, "forbidden", SCOPE403);
    assert.equal(res.headers.get(HDR), "none");
    assert.deepEqual(await members(r), { n: 1 });
  });

  it("matches the equivalent HTTP request: same scope, same refusal", async () => {
    const r = await world();
    const http = await r.call("POST", "/a/b:v", {
      as: "alice",
      body: "x",
      headers: { [HDR]: OUT },
    });
    const mcp = await post(r, invoke(), { field: OUT });
    const h = (await http.json()) as Problem;
    const m = (await toolError(mcp, 403, "forbidden")).structuredContent;
    assert.equal(h.restact_code, m?.restact_code);
    assert.equal(h.detail, m?.detail);
  });

  it("arguments that fail the schema are a 400 tool error and carry the echo", async () => {
    const r = await world();
    const res = await post(r, invoke({ route: 5 }), { field: IN });
    await toolError(res, 400, "invalid-input");
    assert.equal(res.headers.get(HDR), IN);
    assert.equal(r.imports().length, 0);
  });

  it("an unauthenticated caller with a valid scope gets the 401 answer with the echo", async () => {
    const r = await world();
    // control: the same call with no field and no credential. The verb is public, so it runs and its write as the
    // anonymous caller is the 401; the scoped call must answer the same way, run the same imports, and add the echo.
    const plain = await post(r, invoke(), { as: null });
    const out = (await plain.json()) as Rpc;
    assert.equal(out.result?.structuredContent?.status, 401, JSON.stringify(out));
    const ran = r.imports().length;
    const res = await post(r, invoke(), { as: null, field: IN });
    await toolError(res, 401, "unauthorized");
    assert.equal(res.headers.get(HDR), IN);
    assert.equal(r.imports().length, 2 * ran);
  });
});

describe("a refused credential and calls that stay separate (ADR 0035 section 7)", () => {
  it("a credential the provider refuses is 401 with the echo, and no verb runs", async () => {
    const principal = fakeProvider(() => ({ refuse: "unauthorized" }));
    const runner = Object.assign(stubRunner(), { preempts: true });
    const core = makeCore({ mcp: true, principal, runner } as unknown as Parameters<
      typeof makeCore
    >[0]);
    const res = await core.fetch(
      new Request(`http://localhost${MCP}`, {
        method: "POST",
        headers: { "content-type": "application/json", [HDR]: IN },
        body: JSON.stringify(invoke()),
      }),
      {},
      null,
    );
    // A refused credential is an HTTP 401 before the body is read, not a tool error.
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as Problem).restact_code, "unauthorized");
    // The 401 comes before the body is read, so no scope has applied yet and none is echoed.
    assert.equal(res.headers.get(HDR), null);
    assert.equal(principal.calls, 1, "the provider was consulted (the intercept fired)");
    assert.equal(runner.calls.length, 0);
  });

  it("a scoped call then an unscoped one: the second is neither refused nor echoed", async () => {
    const r = await world();
    const first = await post(r, invoke(), { field: OUT });
    await toolError(first, 403, "forbidden", SCOPE403);
    const second = await post(r, invoke());
    await ok(second);
    assert.equal(second.headers.get(HDR), null);
    assert.deepEqual(await members(r), { n: 1, m: "x" });
    assert.equal(r.imports().length, 2, "both verbs ran (the intercept fired)");
  });

  it("a scoped and an unscoped call in flight together do not share a scope", async () => {
    const r = await world();
    const [scoped, plain] = await Promise.all([
      post(r, invoke(), { field: OUT }),
      post(r, invoke()),
    ]);
    await toolError(scoped, 403, "forbidden", SCOPE403);
    assert.equal(scoped.headers.get(HDR), OUT);
    await ok(plain);
    assert.equal(plain.headers.get(HDR), null);
    assert.deepEqual(await members(r), { n: 1, m: "x" });
    assert.equal(r.imports().length, 2);
  });

  it("two scoped calls in flight each keep their own scope", async () => {
    const r = await world();
    const [inside, outside] = await Promise.all([
      post(r, invoke(), { field: IN }),
      post(r, invoke(), { field: OUT }),
    ]);
    await ok(inside);
    assert.equal(inside.headers.get(HDR), IN);
    await toolError(outside, 403, "forbidden", SCOPE403);
    assert.equal(outside.headers.get(HDR), OUT);
  });

  it("a batch holding a tools/call with the field is 400 -32600, no echo, nothing run", async () => {
    const r = await world();
    const res = await post(r, [invoke()], { field: IN });
    assert.equal(res.status, 400);
    const out = (await res.json()) as Rpc;
    assert.equal(out.error?.code, -32600);
    assert.equal(res.headers.get(HDR), null);
    assert.equal(r.imports().length, 0);
    assert.deepEqual(await members(r), { n: 1 });
  });

  it("the echo rides a grammar refusal and an unknown verb under a valid scope", async () => {
    const r = await world();
    for (const route of ["a/b", "no/such:v"]) {
      const res = await post(r, invoke({ route }), { field: IN });
      const out = (await res.clone().json()) as Rpc;
      assert.equal(out.result?.isError, true, route);
      assert.equal(res.headers.get(HDR), IN, route);
    }
    const unknown = await post(r, invoke({ route: "no/such:v" }), { field: IN });
    await toolError(unknown, 404, "not-found");
    assert.equal(r.imports().length, 0);
  });
});

describe("call_action with a malformed value (ADR 0035 section 7, following restactd)", () => {
  // One value per parser rule is enough; the parser's own suite covers the rest.
  const BAD: [string, string][] = [
    ["a bare path", "a/b"],
    ["a decoded brace", scopeOf("a/%7Bid%7D")],
  ];
  for (const [name, value] of BAD) {
    it(`${name}: a 400 tool error with the parser's detail, no echo, nothing run`, async () => {
      const r = await world();
      const res = await post(r, invoke(), { field: value });
      await toolError(
        res,
        400,
        "invalid-input",
        name === "a bare path" ? DETAIL.VALUE : DETAIL.MEMBER,
      );
      assert.equal(res.headers.get(HDR), null, "a refused value is not echoed");
      assert.equal(r.imports().length, 0);
      assert.deepEqual(await members(r), { n: 1 });
    });
  }

  it("with no credential the answer is still 400, never 401 (before authentication)", async () => {
    const r = await world();
    const res = await post(r, invoke(), { as: null, field: "a/b" });
    await toolError(res, 400, "invalid-input", DETAIL.VALUE);
    assert.equal(res.headers.get(HDR), null);
  });

  it("an unknown route with a malformed value is 400, not 404", async () => {
    const r = await world();
    const res = await post(r, invoke({ route: "no/such:v" }), { field: "a/b" });
    await toolError(res, 400, "invalid-input", DETAIL.VALUE);
  });
});

describe("any other tool refuses the field with a 400 tool error (ADR 0035 section 7)", () => {
  const TOOLS: [string, unknown][] = [
    ["list_verbs", {}],
    ["list_objects", {}],
    ["get_object", { path: "a/b" }],
    ["get_operation", { name: "operations/x" }],
    ["invoke_verb", { route: "a/b:v" }],
    ["no_such_tool", {}],
  ];
  for (const [name, args] of TOOLS) {
    it(`${name}: 400 invalid-input with the MCP tool detail and no echo`, async () => {
      const r = await world();
      const res = await post(r, call(name, args), { field: IN });
      await toolError(res, 400, "invalid-input", MCP_TOOL);
      assert.equal(res.headers.get(HDR), null);
      assert.equal(r.imports().length, 0);
    });
  }

  it("the refusal comes before the schema check and before authentication", async () => {
    const r = await world();
    // get_object with no path fails its schema, and the caller has no credential; the field is refused first
    const res = await post(r, call("get_object", {}), { as: null, field: IN });
    await toolError(res, 400, "invalid-input", MCP_TOOL);
    assert.equal(res.headers.get(HDR), null);
  });

  it("a malformed value on another tool is refused as the tool, not parsed", async () => {
    const r = await world();
    const res = await post(r, call("list_verbs"), { field: "a/b" });
    await toolError(res, 400, "invalid-input", MCP_TOOL);
  });
});

describe("a message that is not a tools/call of call_function or call_action refuses the field with HTTP 400 (ADR 0035 section 7)", () => {
  const MESSAGES: [string, unknown][] = [
    ["initialize", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }],
    ["ping", { jsonrpc: "2.0", id: 1, method: "ping" }],
    ["tools/list", { jsonrpc: "2.0", id: 1, method: "tools/list" }],
    ["a notification", { jsonrpc: "2.0", method: "notifications/initialized" }],
    ["an unknown method", { jsonrpc: "2.0", id: 1, method: "nope/nope" }],
    ["a tools/call whose name is a number", call(7)],
  ];
  for (const [name, message] of MESSAGES) {
    it(`${name}: 400 problem with the MCP message detail and no echo`, async () => {
      const r = await world();
      const res = await post(r, message, { field: IN });
      const body = await assertProblem(res.clone(), 400, "invalid-input");
      assert.equal(body.detail, MCP_MESSAGE);
      assert.equal(res.headers.get(HDR), null);
    });
  }

  for (const method of ["GET", "DELETE"]) {
    it(`${method} /mcp with the field is 400, not 405`, async () => {
      const r = await world();
      const res = await post(r, undefined, { method, field: IN });
      await assertProblem(res.clone(), 400, "invalid-input");
      assert.equal(res.headers.get(HDR), null);
    });
  }

  it("a body that fails the JSON check keeps its existing answer and carries no field", async () => {
    const r = await world();
    const plain = await post(r, undefined, { raw: "{" });
    const res = await post(r, undefined, { raw: "{", field: IN });
    assert.equal(res.status, 400);
    assert.equal(res.status, plain.status);
    assert.deepEqual(await res.json(), await plain.json());
    assert.equal(res.headers.get(HDR), null);
  });
});

describe("without the field every case answers as today", () => {
  it("other tools, other methods and a notification are unchanged", async () => {
    const r = await world();
    await ok(await post(r, call("list_verbs")));
    assert.equal((await post(r, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 200);
    assert.equal(
      (await post(r, { jsonrpc: "2.0", method: "notifications/initialized" })).status,
      202,
    );
    const unknown = (await (await post(r, call("no_such_tool"))).json()) as Rpc;
    assert.equal(unknown.error?.code, -32602);
    assert.equal((await post(r, undefined, { method: "GET" })).status, 405);
  });

  it("an unscoped call_action writes anywhere the caller may, with no echo", async () => {
    const r = await world();
    const res = await post(r, invoke());
    await ok(res);
    assert.equal(res.headers.get(HDR), null);
    assert.deepEqual(await members(r), { n: 1, m: "x" });
  });
});

// The same world with a:f, a function, beside the action.
async function fnWorld() {
  const r = await world();
  await putRaw(r, "a/b:f", {
    owner: "alice",
    policy: PUBLIC_EXEC,
    declarations: { kind: "function" },
  });
  r.use(async () => {});
  return r;
}
const fnCall = () => call("call_function", { route: "a/b:f" });

describe("call_function takes the scope (ADR 0035 section 7)", () => {
  it("a valid scope is applied: the call runs and the response carries the field", async () => {
    const r = await fnWorld();
    const res = await post(r, fnCall(), { field: IN });
    await ok(res);
    assert.equal(res.headers.get(HDR), IN);
    assert.equal(r.imports().length, 1, "the function ran (the intercept fired)");
  });

  it("a malformed value is the parser's 400, no echo, nothing run", async () => {
    const r = await fnWorld();
    const res = await post(r, fnCall(), { field: "a/b" });
    await toolError(res, 400, "invalid-input", DETAIL.VALUE);
    assert.equal(res.headers.get(HDR), null);
    assert.equal(r.imports().length, 0);
  });
});

describe("a call of the other kind under a valid scope carries the echo", () => {
  for (const [name, route] of [
    ["call_function", "a/b:v"],
    ["call_action", "a/b:f"],
  ] as const) {
    it(`${name} of ${route} is the 405 tool error with the echo and runs nothing`, async () => {
      const r = await fnWorld();
      const res = await post(r, call(name, { route }), { field: IN });
      await toolError(res, 405, "method-not-allowed");
      assert.equal(res.headers.get(HDR), IN);
      assert.equal(r.imports().length, 0);
      assert.deepEqual(await members(r), { n: 1 });
    });
  }
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { CoreOptions, Principal } from "../src/index.ts";
import { assertProblem, BASE, DISCOVERY, fakeProvider, get, makeCore } from "./helpers.ts";

const MCP = `${BASE}/mcp`;
const alice: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };

// The cast lets the bad-value tests pass a type CoreOptions refuses.
const mk = (mcp: unknown, over: Partial<CoreOptions> = {}) =>
  makeCore({ ...over, mcp } as unknown as Partial<CoreOptions>);

// A provider that records calls and throws: proves a listing request never authenticates.
const throwing = () =>
  fakeProvider(() => {
    throw new Error("provider must not be consulted");
  });
const aliceProvider = () => fakeProvider(() => ({ principal: alice }));

const post = (
  core: ReturnType<typeof makeCore>,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  core.fetch(
    get(MCP, "localhost", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    {},
    null,
  );

const rpc = (method: string, params?: unknown, id: number | null = 1) => ({
  jsonrpc: "2.0",
  ...(id === null ? {} : { id }),
  method,
  ...(params === undefined ? {} : { params }),
});

// A parsed response whose shape each test narrows by asserting; a missing member is undefined at runtime.
// Named keys, not an index signature, so noUncheckedIndexedAccess does not add undefined at each step.
type Key =
  | "service"
  | "protocolVersion"
  | "result"
  | "error"
  | "code"
  | "capabilities"
  | "tools"
  | "serverInfo"
  | "version"
  | "name"
  | "properties"
  | "route"
  | "input"
  | "pageSize"
  | "minimum"
  | "type"
  | "required"
  | "additionalProperties"
  | "call_function"
  | "call_action"
  | "get_operation"
  | "annotations"
  | "list_verbs"
  | "list_objects"
  | "get_object";
type Deep = { [P in Key]: Deep };
type Tool = { name: string; description: unknown; inputSchema: Deep };
const json = async (res: Response) => (await res.json()) as Deep;

const service = async (core: ReturnType<typeof makeCore>) => {
  const res = await core.fetch(get(DISCOVERY), {}, null);
  return (await json(res)).service as Record<string, unknown>;
};

describe("mcp facet: off by default", () => {
  for (const [name, opt] of [
    ["absent", undefined],
    ["false", false],
  ] as const) {
    it(`mcp ${name}: no mcp-facet token and POST /mcp is 404 not-found`, async () => {
      const core = mk(opt, { principal: aliceProvider() });
      assert.ok(!((await service(core)).features as string[]).includes("mcp-facet"));
      await assertProblem(await post(core, rpc("ping")), 404, "not-found");
    });
  }
});

describe("mcp facet: token", () => {
  it("mcp true adds mcp-facet to features and no other discovery member", async () => {
    const off = await service(mk(undefined));
    const on = await service(mk(true));
    assert.ok((on.features as string[]).includes("mcp-facet"));
    assert.deepEqual(Object.keys(on).sort(), Object.keys(off).sort());
    assert.deepEqual(
      (on.features as string[]).filter((f) => f !== "mcp-facet"),
      off.features,
    );
  });
});

describe("mcp facet: methods and origin", () => {
  for (const method of ["GET", "DELETE"]) {
    it(`${method} /mcp is 405 with allow: POST`, async () => {
      const res = await mk(true).fetch(get(MCP, "localhost", { method }), {}, null);
      assert.equal(res.status, 405);
      assert.equal(res.headers.get("allow"), "POST");
    });
  }

  for (const method of ["GET", "DELETE"]) {
    it(`a cross-site ${method} is 403 forbidden and the provider is never called`, async () => {
      const p = throwing();
      const res = await mk(true, { principal: p }).fetch(
        get(MCP, "localhost", {
          method,
          headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        }),
        {},
        null,
      );
      await assertProblem(res, 403, "forbidden");
      assert.equal(p.calls, 0);
    });
  }

  it("a cross-origin POST is 403 forbidden and the provider is never called", async () => {
    const p = throwing();
    const core = mk(true, { principal: p });
    const res = await post(core, rpc("ping"), {
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    });
    await assertProblem(res, 403, "forbidden");
    assert.equal(p.calls, 0);
  });
});

describe("mcp facet: every POST authenticates once, before its body is read", () => {
  it("initialize, ping, tools/list and a notification succeed for an anonymous caller, the provider asked once per POST", async () => {
    const p = aliceProvider();
    const core = mk(true, { principal: p });
    let asked = 0;
    for (const body of [
      rpc("initialize", { protocolVersion: "2025-06-18" }),
      rpc("ping"),
      rpc("tools/list"),
    ]) {
      const res = await post(core, body);
      assert.equal(res.status, 200, body.method);
      assert.ok("result" in (await json(res)), body.method);
      asked++;
      assert.equal(p.calls, asked, `${body.method} authenticated once`);
    }
    const note = await post(core, rpc("notifications/initialized", undefined, null));
    assert.equal(note.status, 202);
    assert.equal(await note.text(), "");
  });
});

describe("mcp facet: initialize", () => {
  const init = async (v: string) => {
    const res = await post(mk(true), rpc("initialize", { protocolVersion: v }));
    return (await json(res)).result as Deep;
  };

  for (const v of ["2025-06-18", "2025-11-25"]) {
    it(`requested ${v} answers ${v}`, async () => {
      assert.equal((await init(v)).protocolVersion, v);
    });
  }

  it("2026-07-28, which has no handshake, and an unsupported revision answer 2025-11-25", async () => {
    for (const v of ["2026-07-28", "1999-01-01"]) {
      assert.equal((await init(v)).protocolVersion, "2025-11-25", v);
    }
  });

  it("result has capabilities.tools and serverInfo.name restact-js", async () => {
    const r = await init("2025-06-18");
    assert.ok(r.capabilities && typeof r.capabilities.tools === "object");
    assert.equal(r.serverInfo.name, "restact-js");
  });

  it("serverInfo.version is the version in this package's package.json", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal((await init("2025-06-18")).serverInfo.version, pkg.version);
  });
});

describe("mcp facet: MCP-Protocol-Version header", () => {
  it("an unsupported revision is HTTP 400", async () => {
    const res = await post(mk(true), rpc("tools/list"), { "mcp-protocol-version": "2025-03-26" });
    assert.equal(res.status, 400);
  });

  it("a supported revision is accepted", async () => {
    const res = await post(mk(true), rpc("tools/list"), { "mcp-protocol-version": "2025-11-25" });
    assert.equal(res.status, 200);
  });

  it("an absent header is accepted", async () => {
    assert.equal((await post(mk(true), rpc("tools/list"))).status, 200);
  });
});

describe("mcp facet: tools/list", () => {
  const list = async (core: ReturnType<typeof makeCore>) =>
    ((await json(await post(core, rpc("tools/list")))).result as unknown as { tools: Tool[] })
      .tools;

  const NAMES = [
    "call_function",
    "call_action",
    "get_operation",
    "list_verbs",
    "list_objects",
    "get_object",
  ];

  it("is exactly the six tools, in order, with closed schemas and the draft's members", async () => {
    const tools = await list(mk(true));
    assert.deepEqual(
      tools.map((t) => t.name),
      NAMES,
    );
    const by = Object.fromEntries(tools.map((t) => [t.name, t.inputSchema])) as Deep;
    for (const t of tools) {
      assert.equal(t.inputSchema.additionalProperties, false, t.name);
      assert.equal(typeof t.description, "string", t.name);
    }
    for (const call of [by.call_function, by.call_action]) {
      assert.deepEqual(Object.keys(call.properties ?? {}).sort(), ["input", "route"]);
      assert.deepEqual(call.required, ["route"]);
      assert.equal(call.properties.route.type, "string");
      assert.equal(call.properties.input.type, "object");
    }
    assert.deepEqual(Object.keys(by.get_operation.properties ?? {}), ["name"]);
    assert.deepEqual(by.get_operation.required, ["name"]);
    assert.equal(by.get_operation.properties.name.type, "string");
    assert.deepEqual(Object.keys(by.list_verbs.properties ?? {}), []);
    assert.deepEqual(Object.keys(by.list_objects.properties).sort(), [
      "pageSize",
      "pageToken",
      "prefix",
    ]);
    assert.equal(by.list_objects.properties.pageSize.type, "integer");
    assert.equal(by.list_objects.properties.pageSize.minimum, 1);
    assert.deepEqual(Object.keys(by.get_object.properties), ["path"]);
    assert.deepEqual(by.get_object.required, ["path"]);
  });

  it("marks every tool but call_action read-only, and call_action carries neither hint", async () => {
    const tools = (await list(mk(true))) as (Tool & { annotations?: Record<string, unknown> })[];
    assert.deepEqual(
      tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name),
      NAMES.filter((n) => n !== "call_action"),
    );
    const action = tools.find((t) => t.name === "call_action");
    assert.ok(action, "call_action is listed");
    assert.notEqual(action.annotations?.readOnlyHint, true);
    assert.equal(Object.hasOwn(action.annotations ?? {}, "destructiveHint"), false);
  });

  it("is identical for an anonymous and an authenticated caller", async () => {
    const anon = await list(mk(true));
    const who = await list(mk(true, { principal: aliceProvider() }));
    assert.deepEqual(who, anon);
  });
});

describe("mcp facet: request cap", () => {
  // A valid JSON-RPC ping padded with whitespace to exactly n bytes.
  const sized = (n: number) => {
    const base = JSON.stringify(rpc("ping"));
    return base + " ".repeat(n - base.length);
  };
  const capped = () => mk({ maxRequestBytes: 1024 });

  it("a body of exactly the cap is answered", async () => {
    const res = await post(capped(), sized(1024));
    assert.equal(res.status, 200);
    assert.ok("result" in (await json(res)));
  });

  it("a body one byte over the cap is 413 payload-too-large", async () => {
    await assertProblem(await post(capped(), sized(1025)), 413, "payload-too-large");
  });

  it("a Content-Length over the cap is 413 before the body is read", async () => {
    const res = await post(capped(), JSON.stringify(rpc("ping")), { "content-length": "99999" });
    await assertProblem(res, 413, "payload-too-large");
  });
});

describe("mcp facet: hostile envelopes", () => {
  const code = async (res: Response) => (await json(res)).error?.code;

  it("a batch array is HTTP 400 with -32600", async () => {
    const res = await post(mk(true), [rpc("ping")]);
    assert.equal(res.status, 400);
    assert.equal(await code(res), -32600);
  });

  it("a wrong jsonrpc value is HTTP 400 with -32600", async () => {
    const res = await post(mk(true), { ...rpc("ping"), jsonrpc: "1.0" });
    assert.equal(res.status, 400);
    assert.equal(await code(res), -32600);
  });

  it("an unparseable body is -32700", async () => {
    const res = await post(mk(true), "{not json");
    assert.equal(res.status, 400);
    assert.equal(await code(res), -32700);
  });

  it("a repeated member name is -32700", async () => {
    const res = await post(mk(true), '{"jsonrpc":"2.0","id":1,"id":2,"method":"ping"}');
    assert.equal(res.status, 400);
    assert.equal(await code(res), -32700);
  });

  it("a __proto__ member is a plain member and the request is still answered", async () => {
    // Needs the route to exist, else a 404 passes vacuously.
    const res = await post(
      mk(true),
      '{"__proto__":{"x":1},"jsonrpc":"2.0","id":1,"method":"ping"}',
    );
    assert.equal(res.status, 200);
    assert.ok("result" in (await json(res)));
  });

  it("an unknown method is -32601 at HTTP 200", async () => {
    const res = await post(mk(true), rpc("no/such/method"));
    assert.equal(res.status, 200);
    assert.equal(await code(res), -32601);
  });
});

describe("mcp facet: bad option", () => {
  for (const bad of [0, -1, 1.5, "4"]) {
    it(`mcp.maxRequestBytes ${JSON.stringify(bad)} throws TypeError`, () => {
      assert.throws(() => mk({ maxRequestBytes: bad }), TypeError);
    });
  }
  for (const bad of [null, "false", "yes", 0, 1, []]) {
    it(`mcp ${JSON.stringify(bad)} throws TypeError`, () => {
      assert.throws(() => mk(bad), TypeError);
    });
  }
});

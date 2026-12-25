// What MCP revision 2026-07-28 requires of /mcp beside its header rules (ADR 0017, amendment for #917), shared by the core
// and both adapters: server/discover, the HTTP statuses, the required _meta, resultType and the cache hints.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { assertProblem, BASE, fakeProvider, makeCore, outErr, outOk } from "./helpers.ts";
import { put, putFn } from "./invoke.helpers.ts";
import { type Adapter, mirrored, revisionMeta, type Served } from "./mcpHeaders.suite.ts";
import {
  callToolResult,
  discoverResult,
  jsonRpcErrorResponse,
  jsonRpcResultResponse,
  listToolsResult,
} from "./mcpSchema.helpers.ts";
import { HDR } from "./writeScope.helpers.ts";

const MODERN = "2026-07-28";
const V = "MCP-Protocol-Version";
const CAPS = "io.modelcontextprotocol/clientCapabilities";
const REV = "io.modelcontextprotocol/protocolVersion";
const SECRET = "marker-7d1f";

type Obj = Record<string, unknown>;
type Fields = Record<string, string>;
type Rpc = {
  id?: unknown;
  result?: Obj;
  error?: { code: number; message: string; data?: unknown };
};
type Answer = { status: number; text: string; rpc: Rpc; res: Response };
type Call = [what: string, name: string, args: Obj, isError: boolean];

// Every form a tool result takes here.
const CALLS: Call[] = [
  ["a JSON object", "call_function", { route: "a:o" }, false],
  ["a JSON array", "call_action", { route: "a:v" }, false],
  ["text", "call_action", { route: "a:t" }, false],
  ["an image", "call_action", { route: "a:png" }, false],
  ["audio", "call_action", { route: "a:wav" }, false],
  ["other bytes", "call_action", { route: "a:bin" }, false],
  ["a raised error", "call_action", { route: "a:e" }, true],
  ["a refusal", "call_action", { route: "a:none" }, true],
  ["arguments refused by the schema", "call_action", { nope: 1 }, true],
  ["get_operation", "get_operation", { name: "operations/1" }, true],
  ["list_verbs", "list_verbs", {}, false],
  ["list_objects", "list_objects", {}, true],
  ["get_object", "get_object", { path: "pets/fido" }, false],
];
const RAN = { name: "call_action", arguments: { route: "a:v" } };
const RAN_FIELDS = mirrored("tools/call", "call_action");
// Methods of an older revision, of this one that the facet does not serve, and of none.
const NOT_SERVED: [string, Obj, string?][] = [
  ["initialize", { protocolVersion: MODERN }],
  ["initialize", { protocolVersion: "2025-11-25" }],
  ["ping", {}],
  ["logging/setLevel", { level: "info" }],
  ["resources/subscribe", { uri: "file:///x" }],
  ["subscriptions/listen", { notifications: { toolsListChanged: true } }],
  ["resources/list", {}],
  ["resources/read", { uri: "file:///x" }, "file:///x"],
  ["prompts/list", {}],
  ["prompts/get", { name: "p" }, "p"],
  ["completion/complete", {}],
  ["tasks/get", { taskId: "t" }],
  ["no/such/method", {}],
  ["Server/Discover", {}],
];

export function mcpRevisionSuite(a: Adapter) {
  describe(`mcp revision 2026-07-28 through ${a.name}`, () => {
    let r: Rig;
    let srv: Served;
    before(async () => {
      r = rig({ mcp: true });
      const typed = (route: string, media: string, src: string) =>
        put(r, route, { src, query: `produces=${encodeURIComponent(media)}` });
      await putFn(r, "a:o", { src: '{"n":1}' });
      await put(r, "a:v", { src: "[1]", query: `description=${SECRET}` });
      await typed("a:t", "text/plain", "text");
      await typed("a:png", "image/png", "bytes");
      await typed("a:wav", "audio/wav", "bytes");
      await typed("a:bin", "application/x-thing", "bytes");
      await put(r, "a:e", { src: "raise" });
      await seed(r.inner, "/pets/fido", { policy: { read: ["public"] }, members: { n: 1 } });
      r.stub.handler = (c) => {
        if (c.source === "raise") return outErr("invalid-input", "no");
        return outOk(c.source === "bytes" ? new Uint8Array([0xff, 0xfe, 0x00]) : c.source);
      };
      srv = await a.serve(r.core);
    });
    after(() => srv.close());

    const post = async (
      body: unknown,
      headers: Fields = {},
      as: string | null = "alice",
    ): Promise<Answer> => {
      const res = await srv.fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(as === null ? {} : { "x-as": as }),
          ...headers,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, text, rpc: (text ? JSON.parse(text) : {}) as Rpc, res };
    };
    const request = (method: string, params: Obj, meta: unknown = revisionMeta(MODERN)) => ({
      jsonrpc: "2.0",
      id: 7,
      method,
      params: { ...params, _meta: meta },
    });
    const send = (method: string, params: Obj, name?: string, as?: string | null) =>
      post(request(method, params), mirrored(method, name), as);
    const call = (name: string, args: Obj, as?: string | null) =>
      send("tools/call", { name, arguments: args }, name, as);
    const untouched = async (go: () => Promise<Answer>) => {
      const seen = () => [r.stub.calls.length, r.spy.calls.length, r.verbs.calls.length];
      const was = seen();
      const out = await go();
      assert.deepEqual(seen(), was, "no verb ran and no store was read");
      return out;
    };
    const failed = (out: Answer, status: number, code: number) => {
      assert.equal(out.status, status, out.text);
      assert.match(out.res.headers.get("content-type") ?? "", /^application\/json/);
      jsonRpcErrorResponse(out.rpc);
      assert.equal(out.rpc.error?.code, code, out.text);
      assert.equal(out.rpc.id, 7);
      assert.equal(Object.hasOwn(out.rpc, "result"), false);
    };
    const succeeded = (out: Answer): Obj => {
      assert.equal(out.status, 200, out.text);
      jsonRpcResultResponse(out.rpc);
      assert.equal(out.rpc.id, 7);
      return out.rpc.result as Obj;
    };

    describe("server/discover", () => {
      it("states the revisions, the tools capability and the server, and nothing else", async () => {
        const got = succeeded(await untouched(() => send("server/discover", {})));
        discoverResult(got);
        const info = (got._meta as Obj)["io.modelcontextprotocol/serverInfo"] as Obj;
        assert.equal(info.name, "restact-js");
        assert.deepEqual(got, {
          resultType: "complete",
          supportedVersions: ["2025-06-18", "2025-11-25", MODERN],
          capabilities: { tools: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": info },
          ttlMs: 300_000,
          cacheScope: "public",
        });
      });

      it("is the same for every caller and names no verb or object", async () => {
        const mine = await send("server/discover", {});
        for (const as of [null, "bob"]) {
          assert.equal((await send("server/discover", {}, undefined, as)).text, mine.text);
        }
        for (const word of [SECRET, "a:v", "fido"]) assert.ok(!mine.text.includes(word), word);
      });

      it("does not take a write scope", async () => {
        const headers = { ...mirrored("server/discover"), [HDR]: '"a"' };
        const out = await untouched(() => post(request("server/discover", {}), headers));
        assert.equal(out.status, 400);
        assert.equal((out.rpc as { restact_code?: string }).restact_code, "invalid-input");
      });
    });

    it("a refused credential is 401 for every method, server/discover included", async () => {
      const provider = fakeProvider(() => ({ refuse: "unauthorized" }));
      const shut = await a.serve(makeCore({ mcp: true, principal: provider }));
      try {
        const methods = ["server/discover", "tools/list", "ping", "no/such/method"];
        for (const method of methods) {
          const res = await shut.fetch(`${BASE}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json", ...mirrored(method) },
            body: JSON.stringify(request(method, {})),
          });
          await assertProblem(res, 401, "unauthorized");
        }
        assert.equal(provider.calls, methods.length);
      } finally {
        await shut.close();
      }
    });

    describe("a method the server does not implement is 404 with -32601", () => {
      for (const [method, params, name] of NOT_SERVED) {
        it(`${method} ${JSON.stringify(params)}`, async () => {
          failed(await untouched(() => send(method, params, name)), 404, -32601);
        });
      }
    });

    describe("a request without clientCapabilities is 400 with -32602", () => {
      const without: Obj = revisionMeta(MODERN);
      delete without[CAPS];
      const METHODS: [string, Obj, string?][] = [
        ["server/discover", {}],
        ["tools/list", {}],
        ["tools/call", RAN, "call_action"],
        ["initialize", { protocolVersion: MODERN }],
        ["no/such/method", {}],
      ];
      for (const [method, params, name] of METHODS) {
        it(`${method}, and nothing runs`, async () => {
          for (const meta of [
            without,
            ...[null, [], "x", true, 1].map((caps) => ({ ...without, [CAPS]: caps })),
          ]) {
            const out = await untouched(() =>
              post(request(method, params, meta), mirrored(method, name)),
            );
            failed(out, 400, -32602);
            assert.ok(out.rpc.error?.message.includes(CAPS), out.text);
          }
        });
      }

      it("a differing header is refused first", async () => {
        const headers = mirrored("tools/call", "list_verbs");
        failed(await post(request("tools/call", RAN, without), headers), 400, -32020);
      });

      it("a missing revision is named first", async () => {
        const out = await post(request("tools/call", RAN, {}), RAN_FIELDS);
        failed(out, 400, -32602);
        assert.ok(out.rpc.error?.message.includes(REV), out.text);
      });

      it("it comes before the write scope and the tool", async () => {
        const params = { name: "no_such_tool", arguments: {} };
        const fields = mirrored("tools/call", "no_such_tool");
        failed(await post(request("tools/call", params, without), fields), 400, -32602);
        const scoped = { ...RAN_FIELDS, [HDR]: "malformed(" };
        const out = await untouched(() => post(request("tools/call", RAN, without), scoped));
        failed(out, 400, -32602);
        assert.equal(out.res.headers.get(HDR), null, "no scope was applied, so none is echoed");
      });

      it("the members the revision leaves optional may be absent, and capabilities it adds are taken", async () => {
        const meta = { [REV]: MODERN, [CAPS]: { elicitation: {}, extensions: { "a.b/c": {} } } };
        succeeded(await post(request("tools/call", RAN, meta), RAN_FIELDS));
      });
    });

    describe("results", () => {
      for (const [what, name, args, isError] of CALLS) {
        it(`${what}: complete, and without cache hints`, async () => {
          const got = succeeded(await call(name, args));
          callToolResult(got);
          assert.equal(got.resultType, "complete");
          assert.equal(got.isError === true, isError);
          for (const hint of ["ttlMs", "cacheScope"]) {
            assert.equal(Object.hasOwn(got, hint), false, hint);
          }
        });
      }

      it("a tool error about the write scope is complete too", async () => {
        const params = { name: "list_verbs", arguments: {} };
        const headers = { ...mirrored("tools/call", "list_verbs"), [HDR]: '"a"' };
        const got = succeeded(await post(request("tools/call", params), headers));
        callToolResult(got);
        assert.equal(got.resultType, "complete");
        assert.equal(got.isError, true);
      });

      it("a verb's own member named resultType stays inside its output", async () => {
        const was = r.stub.handler;
        r.stub.handler = () => outOk('{"resultType":"input_required","ttlMs":9}');
        try {
          const got = succeeded(await call("call_function", { route: "a:o" }));
          assert.equal(got.resultType, "complete");
          assert.equal(Object.hasOwn(got, "ttlMs"), false);
          assert.deepEqual(got.structuredContent, { resultType: "input_required", ttlMs: 9 });
        } finally {
          r.stub.handler = was;
        }
      });

      it("a tools/call the tool lookup refuses keeps HTTP 200 with -32602", async () => {
        failed(await call("no_such_tool", {}), 200, -32602);
      });
    });

    describe("tools/list", () => {
      it("is complete, public for five minutes, and one page", async () => {
        const got = succeeded(await untouched(() => send("tools/list", {})));
        listToolsResult(got);
        assert.equal(got.resultType, "complete");
        assert.equal(got.ttlMs, 300_000);
        assert.equal(got.cacheScope, "public");
        assert.equal(Object.hasOwn(got, "nextCursor"), false);
      });

      it("is public because it is the same text for every caller", async () => {
        const mine = await send("tools/list", {});
        for (const as of [null, "bob"]) {
          assert.equal((await send("tools/list", {}, undefined, as)).text, mine.text);
        }
        assert.ok(!mine.text.includes(SECRET));
      });

      it("list_verbs, which differs by caller, carries no hint a cache could share it by", async () => {
        const mine = await call("list_verbs", {});
        const other = await call("list_verbs", {}, "bob");
        assert.ok(mine.text.includes(SECRET));
        assert.ok(!other.text.includes(SECRET), "bob may not run alice's verb");
        for (const out of [mine, other]) assert.doesNotMatch(out.text, /cacheScope|ttlMs/);
      });
    });

    it("an error whose id could not be read has no id, where an older revision gets null", async () => {
      const bodies: [unknown, number][] = [
        ["{not json", -32700],
        [[request("tools/list", {})], -32600],
        [{ ...request("tools/list", {}), jsonrpc: "1.0" }, -32600],
        [{ ...request("tools/list", {}), id: null }, -32600],
      ];
      for (const [body, code] of bodies) {
        const now = await untouched(() => post(body, mirrored("tools/list")));
        assert.equal(now.status, 400);
        jsonRpcErrorResponse(now.rpc);
        assert.equal(now.rpc.error?.code, code);
        assert.equal(Object.hasOwn(now.rpc, "id"), false, now.text);
        const old = await post(body, { [V]: "2025-11-25" });
        assert.equal(old.status, 400);
        assert.equal(old.rpc.id, null, old.text);
      }
    });

    it("the error for an unsupported revision has the schema's shape", async () => {
      const out = await post(request("tools/list", {}, revisionMeta("2099-01-01")));
      failed(out, 400, -32022);
    });

    describe("initialize settles on a revision that has a handshake", () => {
      const initialize = async (protocolVersion: unknown, headers: Fields = {}) => {
        const params = protocolVersion === undefined ? {} : { protocolVersion };
        const out = await post({ jsonrpc: "2.0", id: 7, method: "initialize", params }, headers);
        assert.equal(out.status, 200, out.text);
        const got = out.rpc.result as Obj;
        assert.equal(Object.hasOwn(got, "resultType"), false);
        return got.protocolVersion;
      };
      for (const [asked, want] of [
        ["2025-06-18", "2025-06-18"],
        ["2025-11-25", "2025-11-25"],
        [MODERN, "2025-11-25"],
        ["2099-01-01", "2025-11-25"],
        ["2024-11-05", "2025-11-25"],
        ["", "2025-11-25"],
        [undefined, "2025-11-25"],
        [20260728, "2025-11-25"],
      ] as const) {
        it(`asked for ${JSON.stringify(asked)} it answers ${want}`, async () => {
          assert.equal(await initialize(asked), want);
          assert.equal(await initialize(asked, { [V]: "2025-06-18" }), want);
        });
      }
    });

    describe("a whole session", () => {
      it("in the style of 2026-07-28: discover, list, call", async () => {
        const found = succeeded(await send("server/discover", {}));
        discoverResult(found);
        assert.ok((found.supportedVersions as string[]).includes(MODERN));
        assert.ok(Object.hasOwn(found.capabilities as Obj, "tools"));

        const listed = succeeded(await send("tools/list", {}));
        listToolsResult(listed);
        const names = (listed.tools as { name: string }[]).map((t) => t.name);
        assert.ok(names.includes("list_verbs") && names.includes("call_action"));

        const verbs = succeeded(await call("list_verbs", {}));
        callToolResult(verbs);
        const { verbs: entries } = verbs.structuredContent as { verbs: { route: string }[] };
        assert.ok(entries.some((e) => e.route === "a:v"));

        const n = r.stub.calls.length;
        const ran = succeeded(await call("call_action", { route: "a:v" }));
        callToolResult(ran);
        assert.deepEqual(ran.structuredContent, [1]);
        assert.equal(r.stub.calls.length, n + 1);
      });

      for (const asked of ["2025-11-25", MODERN]) {
        it(`in the style of 2025-11-25, asking for ${asked}: initialize, initialized, list, call`, async () => {
          const rpc = (method: string, params: Obj) => ({ jsonrpc: "2.0", id: 7, method, params });
          const hello = await post(
            rpc("initialize", {
              protocolVersion: asked,
              capabilities: {},
              clientInfo: { name: "t", version: "0" },
            }),
          );
          const settled = hello.rpc.result?.protocolVersion as string;
          assert.equal(settled, "2025-11-25");
          // From here on the client sends what it was answered, and only in the header.
          const h = { [V]: settled };
          const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, h);
          assert.equal(note.status, 202);
          assert.equal(note.text, "");

          const listed = await post(rpc("tools/list", {}), h);
          assert.equal(listed.status, 200, listed.text);
          assert.deepEqual(Object.keys(listed.rpc.result ?? {}), ["tools"]);

          const n = r.stub.calls.length;
          const ran = await post(rpc("tools/call", RAN), h);
          assert.equal(ran.status, 200, ran.text);
          assert.deepEqual(ran.rpc.result, { content: [{ type: "text", text: "[1]" }] });
          assert.equal(r.stub.calls.length, n + 1);
        });
      }
    });
  });
}

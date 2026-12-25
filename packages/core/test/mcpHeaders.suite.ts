// The header rules of MCP revision 2026-07-28 at /mcp (ADR 0017, amendment of 2026-12-24), shared by the core and both
// adapters. A stub runner and the store spies count calls, so "nothing ran and nothing was looked up" is a number.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Core } from "../src/index.ts";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { BASE, outOk } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import { HDR } from "./writeScope.helpers.ts";

export { BASE };
export type Served = {
  fetch(path: string, init: RequestInit): Promise<Response>;
  close(): Promise<void>;
};
export type Adapter = { name: string; serve(core: Core): Promise<Served> };
// What an adapter's own `listen` gives, as the suite calls it.
export const overHttp = (s: { origin: string; close(): Promise<void> }): Served => ({
  fetch: (path, init) => fetch(`${s.origin}${path}`, init),
  close: () => s.close(),
});

export const overFetch: Adapter = {
  name: "core.fetch",
  serve: async (core) => ({
    fetch: (path, init) => core.fetch(new Request(`http://localhost${path}`, init), {}, null),
    close: async () => {},
  }),
};

const MODERN = "2026-07-28";
const OLD = ["2025-06-18", "2025-11-25"] as const;
const SUPPORTED = [...OLD, MODERN];
const V = "MCP-Protocol-Version";
const M = "Mcp-Method";
const N = "Mcp-Name";
const REV = "io.modelcontextprotocol/protocolVersion";

type Fields = Record<string, string>;
type Params = Record<string, unknown>;
type Rpc = {
  jsonrpc?: string;
  id?: unknown;
  result?: { isError?: boolean; structuredContent?: unknown };
  error?: { code: number; message: string; data?: { supported: string[]; requested: string } };
};
type Answer = { status: number; text: string; rpc: Rpc; res: Response };

// What a client of 2026-07-28 sends with every request: the `_meta` members, and the header fields that repeat the body.
export const revisionMeta = (revision: unknown): Params => ({
  [REV]: revision,
  "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
});
const message = (method: string, params: Params, revision?: unknown, id: unknown = 7) => ({
  jsonrpc: "2.0",
  id,
  method,
  params: revision === undefined ? params : { ...params, _meta: revisionMeta(revision) },
});
export const mirrored = (method: string, name?: string): Fields => ({
  [V]: MODERN,
  [M]: method,
  ...(name === undefined ? {} : { [N]: name }),
});
const b64 = (s: string) => `=?base64?${Buffer.from(s, "utf8").toString("base64")}?=`;
const without = (f: Fields, name: string) =>
  Object.fromEntries(Object.entries(f).filter(([k]) => k !== name));

const CALL: Params = { name: "call_action", arguments: { route: "a:v" } };
const CALL_FIELDS = mirrored("tools/call", "call_action");
type Case = [method: string, params: Params, fields: Fields];
// Each method the facet serves under the revision, then ones it does not, with the headers the revision requires.
const INIT: Case = ["initialize", { protocolVersion: MODERN }, mirrored("initialize")];
const LIST: Case = ["tools/list", {}, mirrored("tools/list")];
const SERVED: Case[] = [
  ["server/discover", {}, mirrored("server/discover")],
  LIST,
  ["tools/call", CALL, CALL_FIELDS],
];
const UNSERVED: Case[] = [
  ["ping", {}, mirrored("ping")],
  ["no/such/method", {}, mirrored("no/such/method")],
  ["prompts/get", { name: "p" }, mirrored("prompts/get", "p")],
  ["resources/read", { uri: "file:///x" }, mirrored("resources/read", "file:///x")],
];
const REST: Case[] = [...SERVED, ...UNSERVED];
const ALL: Case[] = [INIT, ...REST];

export function mcpHeaderSuite(a: Adapter) {
  describe(`mcp header rules through ${a.name}`, () => {
    let r: Rig;
    let srv: Served;
    before(async () => {
      r = rig({ mcp: true });
      await put(r, "a:v", { query: "produces=application%2Fjson" });
      r.stub.handler = () => outOk("[1]");
      srv = await a.serve(r.core);
    });
    after(() => srv.close());

    const post = async (body: unknown, headers: Fields | Headers = {}): Promise<Answer> => {
      const h = new Headers(headers);
      h.set("content-type", "application/json");
      h.set("x-as", "alice");
      const res = await srv.fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: h,
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, text, rpc: (text ? JSON.parse(text) : {}) as Rpc, res };
    };
    const send = (
      method: string,
      params: Params,
      headers: Fields | Headers,
      revision: unknown = MODERN,
    ) => post(message(method, params, revision), headers);
    // Runs `go` and asserts that it reached neither the runner nor a store.
    const untouched = async (go: () => Promise<Answer>) => {
      const seen = () => [r.stub.calls.length, r.spy.calls.length, r.verbs.calls.length];
      const was = seen();
      const out = await go();
      assert.deepEqual(seen(), was, "no verb ran and no store was read");
      return out;
    };
    const mismatch = (out: Answer, header: string, id: unknown = 7) => {
      assert.equal(out.status, 400, out.text);
      assert.match(out.res.headers.get("content-type") ?? "", /^application\/json/);
      assert.equal(out.rpc.jsonrpc, "2.0");
      assert.equal(out.rpc.id, id);
      assert.equal(out.rpc.error?.code, -32020, out.text);
      assert.ok(out.rpc.error?.message.includes(header), out.text);
      assert.equal(out.rpc.result, undefined);
    };
    const invalid = (out: Answer) => {
      assert.equal(out.status, 400, out.text);
      assert.equal(out.rpc.error?.code, -32602, out.text);
      assert.equal(out.rpc.id, 7);
    };

    describe("2026-07-28 with every header", () => {
      for (const [method, params, fields] of SERVED) {
        it(`${method} is answered`, async () => {
          const out = await send(method, params, fields);
          assert.equal(out.status, 200, out.text);
          assert.ok(out.rpc.result, out.text);
          assert.notEqual(out.rpc.result.isError, true, out.text);
        });
      }
      for (const [method, params, fields] of [INIT, ...UNSERVED]) {
        it(`${method} is -32601 at 404`, async () => {
          const out = await send(method, params, fields);
          assert.equal(out.status, 404, out.text);
          assert.equal(out.rpc.error?.code, -32601, out.text);
        });
      }
      it("the matching tools/call runs the verb once, with a 2026-07-28 result", async () => {
        const n = r.stub.calls.length;
        const out = await send("tools/call", CALL, CALL_FIELDS);
        assert.deepEqual(out.rpc.result?.structuredContent, [1]);
        assert.equal(r.stub.calls.length, n + 1);
      });
    });

    describe("a missing header is 400 with -32020 and nothing runs", () => {
      for (const [method, params, fields] of ALL) {
        for (const name of Object.keys(fields)) {
          it(`${method} without ${name}`, async () => {
            mismatch(await untouched(() => send(method, params, without(fields, name))), name);
          });
        }
      }
    });

    describe("a differing header is 400 with -32020 and nothing runs", () => {
      const WRONG: Fields = { [V]: "2025-11-25", [M]: "tools/other", [N]: "list_verbs" };
      for (const [method, params, fields] of ALL) {
        for (const name of Object.keys(fields)) {
          it(`${method} with another ${name}`, async () => {
            const h = { ...fields, [name]: WRONG[name] as string };
            mismatch(await untouched(() => send(method, params, h)), name);
          });
        }
      }

      it("the id comes back as sent, a string too", async () => {
        mismatch(await post(message("ping", {}, MODERN, "abc"), { [V]: MODERN }), M, "abc");
      });

      it("a header that names 2026-07-28 over an older _meta", async () => {
        mismatch(await untouched(() => send("tools/call", CALL, CALL_FIELDS, "2025-11-25")), V);
      });

      it("an unsupported revision on one side and 2026-07-28 on the other", async () => {
        mismatch(await send("tools/call", CALL, { ...CALL_FIELDS, [V]: "2099-01-01" }), V);
        mismatch(await send("tools/call", CALL, CALL_FIELDS, "2099-01-01"), V);
      });

      for (const [what, name, value] of [
        ["the method in another case", M, "Tools/Call"],
        ["the tool in another case", N, "Call_Action"],
        ["an encoded method, which the revision does not allow", M, b64("tools/call")],
        ["an empty tool", N, ""],
      ] as const) {
        it(what, async () => {
          const h = { ...CALL_FIELDS, [name]: value };
          mismatch(await untouched(() => send("tools/call", CALL, h)), name);
        });
      }

      for (const name of [V, M, N]) {
        it(`${name} sent twice, equal values included`, async () => {
          const h = new Headers(CALL_FIELDS);
          h.append(name, CALL_FIELDS[name] as string);
          mismatch(await untouched(() => send("tools/call", CALL, h)), name);
        });
      }

      it("a tools/call whose body names no tool", async () => {
        const params = { arguments: CALL.arguments };
        mismatch(await untouched(() => send("tools/call", params, CALL_FIELDS)), N);
      });
    });

    describe("Mcp-Name values", () => {
      const named = (name: string, header: string) =>
        send("tools/call", { ...CALL, name }, { ...CALL_FIELDS, [N]: header });
      const ran = (out: Answer) =>
        assert.deepEqual(out.rpc.result?.structuredContent, [1], out.text);

      it("a Base64 value is decoded before the comparison", async () => {
        ran(await named("call_action", b64("call_action")));
      });

      it("whitespace around the field value is not part of it", async () => {
        ran(await named("call_action", " \tcall_action \t"));
      });

      // Past the header check, a name that is no tool gets the JSON-RPC answer of every revision.
      for (const name of [
        "caf\u{e9}",
        " padded ",
        "a\nb",
        "=?base64?literal?=",
        "\u{feff}call_action",
      ]) {
        it(`${JSON.stringify(name)} matches in its encoded form`, async () => {
          const out = await named(name, b64(name));
          assert.equal(out.rpc.error?.message, "Unknown tool", out.text);
        });
      }

      for (const [what, name, header] of [
        ["whitespace that belongs to the name, sent bare", " call_action ", " call_action "],
        ["a name that looks encoded, sent bare", "=?base64?literal?=", "=?base64?literal?="],
        ["bare characters outside ASCII", "caf\u{e9}", "caf\u{e9}"],
        ["an encoded value of another tool", "call_action", b64("list_verbs")],
        ["an encoded byte order mark", "call_action", b64("\u{feff}call_action")],
        ["uppercase markers", "call_action", b64("call_action").replace("base64", "BASE64")],
        ["characters outside the alphabet", "call_action", "=?base64?Y2FsbF9hY3Rpb24*?="],
        ["missing padding", "a", "=?base64?YQ?="],
        ["stray trailing bits", "a", "=?base64?YR==?="],
        ["bytes that are not UTF-8", "\u{fffd}", "=?base64?/w==?="],
        ["markers that overlap", "call_action", "=?base64?="],
      ] as const) {
        it(`${what} is refused`, async () => {
          mismatch(await untouched(() => named(name, header)), N);
        });
      }
    });

    describe("the revision in _meta", () => {
      it("a 2026-07-28 header with no revision in _meta is -32602 at 400", async () => {
        for (const [method, params, fields] of ALL) {
          invalid(await untouched(() => post(message(method, params), fields)));
        }
      });

      it("a revision that is not a string is -32602 at 400", async () => {
        invalid(await untouched(() => send("tools/call", CALL, CALL_FIELDS, 20260728)));
        invalid(await untouched(() => send("tools/call", CALL, {}, 20260728)));
        invalid(await untouched(() => send("tools/call", CALL, {}, null)));
      });
    });

    describe("an unsupported revision is 400 with -32022, on every method but initialize", () => {
      const cases: [string, Fields, string | undefined, string][] = [
        ["the header alone", { [V]: "2025-03-26" }, undefined, "2025-03-26"],
        ["_meta alone", {}, "2099-01-01", "2099-01-01"],
        ["both", { [V]: "2099-01-01" }, "2099-01-01", "2099-01-01"],
        ["_meta under an older header", { [V]: "2025-11-25" }, "2099-01-01", "2099-01-01"],
        ["the header over an older _meta", { [V]: "2099-01-01" }, "2025-11-25", "2099-01-01"],
        ["an empty header", { [V]: "" }, undefined, ""],
      ];
      for (const [what, fields, revision, requested] of cases) {
        it(`named by ${what}`, async () => {
          for (const [method, params] of REST) {
            const out = await untouched(() => post(message(method, params, revision), fields));
            assert.equal(out.status, 400, out.text);
            assert.equal(out.rpc.id, 7);
            assert.equal(out.rpc.error?.code, -32022, out.text);
            assert.deepEqual(out.rpc.error?.data, { supported: SUPPORTED, requested });
            assert.equal(out.rpc.result, undefined);
          }
        });
      }

      it("initialize keeps its answers: 400 invalid-input for the header, and _meta is not read", async () => {
        const old = { protocolVersion: "2025-06-18" };
        const bad = await post(message("initialize", old), { [V]: "2025-03-26" });
        assert.equal(bad.status, 400);
        assert.match(bad.res.headers.get("content-type") ?? "", /^application\/problem\+json/);
        assert.equal((bad.rpc as { restact_code?: string }).restact_code, "invalid-input");
        const plain = await post(message("initialize", old));
        assert.equal(plain.status, 200);
        assert.equal((await post(message("initialize", old, "2099-01-01"))).text, plain.text);
      });
    });

    it("an error repeats no value without a bound on its length", async () => {
      const long = "x".repeat(4000);
      for (const name of [V, M, N]) {
        const out = await send("tools/call", CALL, { ...CALL_FIELDS, [name]: long });
        assert.equal(out.rpc.error?.code, -32020);
        assert.ok(out.text.length < 400, `${name}: ${out.text.length}`);
      }
      for (const [fields, revision] of [
        [{ [V]: long }, "2025-11-25"],
        [{}, long.repeat(20)],
      ] as [Fields, string][]) {
        const out = await send("ping", {}, fields, revision);
        assert.equal(out.rpc.error?.code, -32022);
        assert.ok(out.text.length < 400, `${out.text.length}`);
        assert.match(out.rpc.error?.data?.requested ?? "", /^x{10,}/);
      }
    });

    describe("order of refusals", () => {
      it("the header check comes before the tool, its arguments and the write scope", async () => {
        const h = { ...CALL_FIELDS, [N]: "list_verbs" };
        for (const [params, fields] of [
          [{ ...CALL, name: "no_such_tool" }, h],
          [{ ...CALL, arguments: [] }, h],
          [{ ...CALL, arguments: { nope: 1 } }, h],
          [CALL, { ...h, [HDR]: '"a"' }],
          [CALL, { ...h, [HDR]: "malformed(" }],
        ] as [Params, Fields][]) {
          const out = await untouched(() => send("tools/call", params, fields));
          mismatch(out, N);
          assert.equal(out.res.headers.get(HDR), null, "no scope was applied, so none is echoed");
        }
        mismatch(await send("tools/list", {}, { [V]: MODERN, [HDR]: '"a"' }), M);
      });

      it("an unsupported revision comes before the write scope", async () => {
        const out = await untouched(() =>
          send("tools/call", CALL, { [HDR]: "malformed(" }, "2099-01-01"),
        );
        assert.equal(out.rpc.error?.code, -32022, out.text);
        assert.equal(out.res.headers.get(HDR), null);
      });

      it("with matching headers the write-scope refusals are those of the older revisions", async () => {
        const list = { name: "list_verbs", arguments: {} };
        for (const [method, params, fields] of [
          LIST,
          ["tools/call", list, { ...CALL_FIELDS, [N]: "list_verbs" }],
          ["tools/call", CALL, CALL_FIELDS],
        ] as Case[]) {
          const scope = { [HDR]: "malformed(" };
          const now = await send(method, params, { ...fields, ...scope });
          const old = await post(message(method, params), scope);
          assert.match(old.text, /invalid-input/);
          assert.equal(now.status, old.status);
          // The one difference is the member that every result of the revision has.
          const { result } = old.rpc;
          assert.deepEqual(
            now.rpc,
            result ? { ...old.rpc, result: { resultType: "complete", ...result } } : old.rpc,
          );
        }
      });
    });

    describe("older revisions and requests that name none are as before", () => {
      const odd: Fields = { [M]: "tools/other", [N]: "=?base64?*?=" };
      const TEXT_ONLY = { content: [{ type: "text", text: "[1]" }] };
      for (const revision of [undefined, ...OLD]) {
        const v: Fields = revision === undefined ? {} : { [V]: revision };
        it(`${revision ?? "no revision"}: Mcp-Method and Mcp-Name are not read`, async () => {
          for (const [method, params] of ALL) {
            const body = message(method, params);
            const plain = await post(body);
            for (const out of [await post(body, v), await post(body, { ...v, ...odd })]) {
              assert.equal(out.status, 200, out.text);
              assert.equal(out.text, plain.text, method);
            }
          }
          const n = r.stub.calls.length;
          const out = await post(message("tools/call", CALL), { ...v, ...odd });
          assert.deepEqual(out.rpc.result, TEXT_ONLY);
          assert.equal(r.stub.calls.length, n + 1);
        });
      }

      it("an older _meta is served with no header and with another older header", async () => {
        for (const [asked, fields] of [
          [OLD[0], odd],
          [OLD[1], odd],
          [OLD[0], { ...odd, [V]: OLD[1] }],
          [OLD[1], { ...odd, [V]: OLD[0] }],
        ] as [string, Fields][]) {
          const out = await send("tools/call", CALL, fields, asked);
          assert.equal(out.status, 200, out.text);
          assert.deepEqual(out.rpc.result, TEXT_ONLY);
        }
      });
    });

    it("notifications are as before: 202 whatever the headers, 400 for an unsupported revision", async () => {
      const note = { jsonrpc: "2.0", method: "notifications/initialized" };
      for (const h of [{}, { [V]: MODERN }, { [V]: MODERN, [M]: "ping" }, { [M]: "ping" }]) {
        for (const body of [note, { ...note, params: { _meta: revisionMeta(MODERN) } }]) {
          const out = await post(body, h as Fields);
          assert.equal(out.status, 202, out.text);
          assert.equal(out.text, "");
        }
      }
      const bad = await post(note, { [V]: "2099-01-01" });
      assert.equal(bad.status, 400);
      assert.equal((bad.rpc as { restact_code?: string }).restact_code, "invalid-input");
    });
  });
}

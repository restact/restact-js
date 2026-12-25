// What /mcp answers a request of revision 2025-06-18 or 2025-11-25, or one that names none, byte for byte, shared by the
// core and both adapters. mcpOlder.json was recorded from commit 280e2961, before the facet served the whole of revision
// 2026-07-28 (ADR 0017, amendment for #917). An older client reads these answers, so a difference is a break.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import type { Core } from "../src/index.ts";
import { type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { BASE, outErr, outOk } from "./helpers.ts";
import { put, putFn } from "./invoke.helpers.ts";
import type { Adapter, Served } from "./mcpHeaders.suite.ts";
import { HDR } from "./writeScope.helpers.ts";

type Recorded = { status: number; type: string | null; text: string };
type Fields = Record<string, string>;
type Case = { name: string; body: unknown; headers?: Fields };

const REV = "io.modelcontextprotocol/protocolVersion";
const V = "mcp-protocol-version";
const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const ask = (method: string, params?: unknown, id: unknown = 7) => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params === undefined ? {} : { params }),
});
const tool = (name: string, args: unknown) => ask("tools/call", { name, arguments: args });

// Asked with no revision, and with each older one in the header and in `_meta`.
const CASES: Case[] = [
  { name: "initialize for 2025-06-18", body: ask("initialize", { protocolVersion: "2025-06-18" }) },
  { name: "initialize for 2025-11-25", body: ask("initialize", { protocolVersion: "2025-11-25" }) },
  { name: "ping", body: ask("ping", {}) },
  { name: "ping with no params and a string id", body: ask("ping", undefined, "a") },
  { name: "tools/list", body: ask("tools/list", {}) },
  { name: "tools/list with a cursor", body: ask("tools/list", { cursor: "x" }) },
  { name: "call_function, an object", body: tool("call_function", { route: "a:o" }) },
  { name: "call_action, an array", body: tool("call_action", { route: "a:v" }) },
  { name: "call_action, text", body: tool("call_action", { route: "a:t" }) },
  { name: "call_action, a raised error", body: tool("call_action", { route: "a:e" }) },
  { name: "call_action of a function", body: tool("call_action", { route: "a:o" }) },
  { name: "call_action, no such verb", body: tool("call_action", { route: "a:none" }) },
  { name: "get_operation", body: tool("get_operation", { name: "operations/1" }) },
  { name: "list_verbs", body: tool("list_verbs", {}) },
  { name: "list_objects", body: tool("list_objects", {}) },
  { name: "get_object", body: tool("get_object", { path: "pets/fido" }) },
  { name: "arguments the tool does not take", body: tool("list_verbs", { nope: 1 }) },
  { name: "an unknown tool", body: tool("no_such_tool", {}) },
  { name: "arguments that are an array", body: tool("list_verbs", []) },
  { name: "tools/call with no name", body: ask("tools/call", {}) },
  { name: "an unknown method", body: ask("no/such/method", {}) },
  { name: "server/discover", body: ask("server/discover", {}) },
  { name: "prompts/get", body: ask("prompts/get", { name: "p" }) },
  { name: "a write scope on ping", body: ask("ping", {}), headers: { [HDR]: '"a"' } },
  {
    name: "a write scope on list_verbs",
    body: tool("list_verbs", {}),
    headers: { [HDR]: '"a"' },
  },
];
// Bodies with no params to put a revision in.
const ENVELOPES: Case[] = [
  { name: "a notification", body: { jsonrpc: "2.0", method: "notifications/initialized" } },
  { name: "a batch", body: [ask("ping")] },
  { name: "another jsonrpc", body: { ...ask("ping"), jsonrpc: "1.0" } },
  { name: "a null id", body: ask("ping", undefined, null) },
  { name: "no method", body: { jsonrpc: "2.0", id: 7 } },
  { name: "not JSON", body: "{not json" },
];
const HEADERS: [string, Fields][] = [
  ["no revision", {}],
  ["the 2025-06-18 header", { [V]: "2025-06-18" }],
  ["the 2025-11-25 header", { [V]: "2025-11-25" }],
];

async function world(): Promise<Rig> {
  const r = rig({ mcp: true });
  await putFn(r, "a:o", { src: '{"n":1}' });
  await put(r, "a:v", { src: "[1]" });
  await put(r, "a:t", { src: "text", query: "produces=text%2Fplain" });
  await put(r, "a:e", { src: "raise" });
  await seed(r.inner, "/pets/fido", { policy: { read: ["public"] }, members: { n: 1 } });
  // A verb answers its own source, so each route has an answer of its own.
  r.stub.handler = (c) => (c.source === "raise" ? outErr("invalid-input", "no") : outOk(c.source));
  return r;
}

async function answer(srv: Served, c: Case, headers: Fields = {}): Promise<Recorded> {
  const res = await srv.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-as": "alice", ...c.headers, ...headers },
    body: typeof c.body === "string" ? c.body : JSON.stringify(c.body),
  });
  const text = (await res.text()).replaceAll(`"version":"${PKG.version}"`, '"version":"<version>"');
  return { status: res.status, type: res.headers.get("content-type"), text };
}

// How mcpOlder.json was made.
export async function record(serve: (core: Core) => Promise<Served>) {
  const srv = await serve((await world()).core);
  const out: Record<string, Recorded> = {};
  for (const c of [...CASES, ...ENVELOPES]) out[c.name] = await answer(srv, c);
  await srv.close();
  return out;
}

export function mcpOlderSuite(a: Adapter) {
  describe(`mcp answers to the older revisions through ${a.name}`, () => {
    const recorded = JSON.parse(
      readFileSync(new URL("./mcpOlder.json", import.meta.url), "utf8"),
    ) as Record<string, Recorded>;
    let srv: Served;
    before(async () => {
      srv = await a.serve((await world()).core);
    });
    after(() => srv.close());

    it("every recorded answer has its case", () => {
      const names = [...CASES, ...ENVELOPES].map((c) => c.name);
      assert.deepEqual(Object.keys(recorded), names);
    });

    for (const c of CASES) {
      it(`${c.name} is as recorded`, async () => {
        for (const [what, headers] of HEADERS) {
          assert.deepEqual(await answer(srv, c, headers), recorded[c.name], what);
        }
        const body = c.body as { params?: Record<string, unknown> };
        for (const revision of ["2025-06-18", "2025-11-25"]) {
          const named = { ...body, params: { ...body.params, _meta: { [REV]: revision } } };
          const out = await answer(srv, { ...c, body: named });
          assert.deepEqual(out, recorded[c.name], `_meta ${revision}`);
        }
      });
    }
    for (const c of ENVELOPES) {
      it(`${c.name} is as recorded`, async () => {
        for (const [what, headers] of HEADERS) {
          assert.deepEqual(await answer(srv, c, headers), recorded[c.name], what);
        }
      });
    }
  });
}

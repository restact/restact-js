// ADR 0041 section 10: a schema reaches an agent only as data in a list_verbs result, never in tools/list.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { deploy, putPolicy } from "./deploy.helpers.ts";
import { BASE, DISCOVERY } from "./helpers.ts";

const MCP = `${BASE}/mcp`;
const MARK = "schema-marker-5f3a9c";

type Rpc = { result?: { structuredContent?: { verbs: Entry[] }; content: { text?: string }[] } };
type Entry = { route: string; verb?: Record<string, unknown> };

async function rpc(r: Rig, method: string, params: unknown, as: string | null, headers = {}) {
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
  return { text: await res.text() };
}
const listVerbs = async (r: Rig, as: string | null, headers = {}) => {
  const { text } = await rpc(r, "tools/call", { name: "list_verbs", arguments: {} }, as, headers);
  return { text, rpc: JSON.parse(text) as Rpc };
};
const toolsList = async (r: Rig) => (await rpc(r, "tools/list", {}, "alice")).text;

const IN = { type: "object", description: MARK, properties: { n: { type: "integer" } } };
const OUT = { type: "array", items: { $ref: "#" } };
const q = (input: unknown, output: unknown) =>
  `input_schema=${encodeURIComponent(JSON.stringify(input))}&output_schema=${encodeURIComponent(JSON.stringify(output))}`;

const discoveryVerbs = async (r: Rig, as: string) => {
  const res = await r.core.fetch(
    new Request(`http://localhost${DISCOVERY}`, { headers: { "x-as": as } }),
    {},
    DISCOVERY,
  );
  return ((await res.json()) as { verbs: Entry[] }).verbs;
};
const nest = (n: number): unknown => {
  let v: unknown = {};
  for (let i = 1; i < n; i++) v = { not: v };
  return v;
};

describe("mcp: verb schemas", () => {
  it("tools/list is the same text before and after a verb with both schemas is deployed", async () => {
    const r = rig({ mcp: true });
    const before = await toolsList(r);
    assert.match(before, /list_verbs/, "the facet answered");
    const res = await deploy(r, "pets/fido:noise", { as: "alice", query: q(IN, OUT) });
    assert.equal(res.status, 201, await res.clone().text());
    assert.equal(await toolsList(r), before);
    assert.doesNotMatch(before, new RegExp(MARK));
  });

  for (const version of ["2025-06-18", "2026-07-28"]) {
    it(`list_verbs carries both schemas as discovery does, under ${version}`, async () => {
      const r = rig({ mcp: true });
      const res = await deploy(r, "pets/fido:noise", { as: "alice", query: q(IN, OUT) });
      assert.equal(res.status, 201, await res.clone().text());
      const want = (await discoveryVerbs(r, "alice")).find((e) => e.route.endsWith("fido:noise"));
      const wantVerb = want?.verb ?? (want as Record<string, unknown>);
      assert.deepEqual(wantVerb.inputSchema, IN, "discovery has the schema");
      const out = await listVerbs(r, "alice", { "mcp-protocol-version": version });
      const got = out.rpc.result?.structuredContent?.verbs.find((e) =>
        e.route.endsWith("fido:noise"),
      );
      const gotVerb = got?.verb ?? (got as Record<string, unknown>);
      assert.deepEqual(gotVerb.inputSchema, wantVerb.inputSchema);
      assert.deepEqual(gotVerb.outputSchema, wantVerb.outputSchema);
      assert.deepEqual(gotVerb.outputSchema, OUT);
    });
  }

  it("a schema at the depth bound keeps list_verbs structured", async () => {
    const r = rig({ mcp: true });
    const deep = nest(60);
    const res = await deploy(r, "pets/fido:noise", {
      as: "alice",
      query: `input_schema=${encodeURIComponent(JSON.stringify(deep))}`,
    });
    assert.equal(res.status, 201, await res.clone().text());
    const out = await listVerbs(r, "alice");
    const sc = out.rpc.result?.structuredContent;
    assert.ok(sc, "structuredContent is present");
    const e = sc.verbs.find((x) => x.route.endsWith("fido:noise"));
    assert.deepEqual((e?.verb ?? (e as Record<string, unknown>)).inputSchema, deep);
  });

  it("a caller the verb's policy does not admit sees none of the schema", async () => {
    const r = rig({ mcp: true });
    const res = await deploy(r, "pets/fido:noise", {
      as: "alice",
      query: `${q(IN, OUT)}&exec=owner`,
    });
    assert.equal(res.status, 201, await res.clone().text());
    await putPolicy(r, "/pets/fido:noise", { read: ["owner"], execute: ["owner"] });
    const alice = await listVerbs(r, "alice");
    assert.match(
      alice.text,
      new RegExp(MARK),
      "the owner sees it, so the absence below is not vacuous",
    );
    const bob = await listVerbs(r, "bob");
    assert.doesNotMatch(bob.text, new RegExp(MARK));
  });
});

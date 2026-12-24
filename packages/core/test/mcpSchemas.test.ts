// ADR 0041 section 10: a schema reaches an agent only as data in a list_verbs result, never in tools/list.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Rig, rig } from "./dataPlane.helpers.ts";
import { deploy, putPolicy } from "./deploy.helpers.ts";
import { BASE, DISCOVERY } from "./helpers.ts";
import { mirrored, revisionMeta } from "./mcpHeaders.suite.ts";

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
const listVerbs = async (r: Rig, as: string | null, version?: string) => {
  const modern = version === "2026-07-28";
  const { text } = await rpc(
    r,
    "tools/call",
    { name: "list_verbs", arguments: {}, ...(modern ? { _meta: revisionMeta(version) } : {}) },
    as,
    modern
      ? mirrored("tools/call", "list_verbs")
      : version === undefined
        ? {}
        : { "mcp-protocol-version": version },
  );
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
      const out = await listVerbs(r, "alice", version);
      const got = out.rpc.result?.structuredContent?.verbs.find((e) =>
        e.route.endsWith("fido:noise"),
      );
      const gotVerb = got?.verb ?? (got as Record<string, unknown>);
      assert.deepEqual(gotVerb.inputSchema, wantVerb.inputSchema);
      assert.deepEqual(gotVerb.outputSchema, wantVerb.outputSchema);
      assert.deepEqual(gotVerb.outputSchema, OUT);
    });
  }

  // A schema integer beyond 2^53-1 is legal JSON in a schema; the MCP result must not re-parse it with the data
  // plane's integer bound and drop structuredContent.
  for (const version of ["2025-06-18", "2026-07-28"]) {
    it(`list_verbs stays structured for schemas with large numbers, under ${version}`, async () => {
      const r = rig({ mcp: true });
      const enc = encodeURIComponent;
      const deployed = [
        ["pets/a:big", `input_schema=${enc('{"maximum":9007199254740993}')}`],
        ["pets/b:huge", `input_schema=${enc('{"maximum":1e300}')}`],
        ["pets/c:wide", `output_schema=${enc('{"maximum":18446744073709551615}')}`],
      ] as const;
      for (const [route, query] of deployed) {
        const res = await deploy(r, route, { as: "bob", query: `exec=public&${query}` });
        assert.equal(res.status, 201, await res.clone().text());
      }
      const out = await listVerbs(r, "alice", version);
      const sc = out.rpc.result?.structuredContent;
      assert.ok(sc, `structuredContent is present: ${out.text.slice(0, 300)}`);
      const disc = await discoveryVerbs(r, "alice");
      const of = (list: Entry[], tail: string) => {
        const e = list.find((x) => x.route.endsWith(tail));
        assert.ok(e, `${tail} is listed`);
        return (e.verb ?? e) as Record<string, unknown>;
      };
      for (const [route] of deployed) {
        const tail = route.slice(route.indexOf("/") + 1);
        const want = of(disc, tail);
        const got = of(sc.verbs, tail);
        assert.deepEqual(got.inputSchema, want.inputSchema, `${tail} inputSchema`);
        assert.deepEqual(got.outputSchema, want.outputSchema, `${tail} outputSchema`);
      }
      assert.ok(
        of(disc, "a:big").inputSchema,
        "discovery has the schema, so the comparison is not vacuous",
      );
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

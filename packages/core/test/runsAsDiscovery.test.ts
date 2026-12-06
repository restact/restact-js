// ADR 0038 section 4: with the option on, a verb that runs as its owner says so in discovery, in meta and in MCP
// list_verbs, and never shows the subject that opted in. The token for the frame switch itself is R2's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { entryFor, listing } from "./deploy.helpers.ts";
import { BASE } from "./helpers.ts";
import { dep, PATH, ROUTE, raRig } from "./runsAs.helpers.ts";

const OTHER = "animals/dogs/rex:noise";
const runsAsOf = (e: { verb: Record<string, unknown> } | undefined) => e?.verb.runsAs;

async function made() {
  const r = raRig({ mcp: true });
  assert.equal((await dep(r, "alice", "runs_as=owner")).status, 201);
  assert.equal((await dep(r, "alice", "runs_as=caller", OTHER)).status, 201);
  return r;
}

describe("discovery", () => {
  for (const who of ["alice", "bob", null]) {
    it(`for ${who ?? "anonymous"}: runsAs is "owner" on the opted-in verb, absent on the caller-run one`, async () => {
      const r = await made();
      const e = await entryFor(r, ROUTE, who);
      assert.ok(e, "listed");
      assert.equal(runsAsOf(e as never), "owner");
      const other = await entryFor(r, OTHER, who);
      assert.ok(other, "the control is listed");
      assert.ok(!("runsAs" in other.verb), JSON.stringify(other.verb));
    });
    it(`for ${who ?? "anonymous"}: nothing in the listing names runsAsBy`, async () => {
      const r = await made();
      const text = JSON.stringify(await listing(r, who));
      assert.ok(!text.includes("runsAsBy"), text);
    });
  }
});

describe("meta", () => {
  it("shows runsAs owner and never runsAsBy", async () => {
    const r = await made();
    const res = await r.call("GET", `${PATH}/meta`, { as: "alice" });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal((JSON.parse(text).verb as Record<string, unknown>).runsAs, "owner");
    assert.ok(!text.includes("runsAsBy"), text);
  });
  it("a caller-run verb's meta has no runsAs member", async () => {
    const r = await made();
    const text = await (await r.call("GET", `/${OTHER}/meta`, { as: "alice" })).text();
    assert.ok(!text.includes("runsAs"), text);
  });
});

describe("MCP list_verbs", () => {
  it("equals discovery's verbs, runsAs included and runsAsBy never shown", async () => {
    const r = await made();
    const want = await listing(r, "alice");
    const res = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_verbs", arguments: {} },
        }),
      }),
      {},
      null,
    );
    const out = (await res.json()) as { result: { structuredContent: { verbs: unknown[] } } };
    assert.deepEqual(out.result.structuredContent.verbs, want);
    const text = JSON.stringify(out.result.structuredContent);
    assert.ok(text.includes('"runsAs":"owner"') && !text.includes("runsAsBy"), text);
  });
});

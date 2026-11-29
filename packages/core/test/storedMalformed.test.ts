// #293, ADR 0027 section 14 and ADR 0025 section 7: a stored record this core did not write may have declarations that
// are null or not an object (malformed: 500 internal) or getters that throw (a failed store read: 503 unavailable).
// It is left out of discovery and the MCP listing, `meta` and a deploy whose `calls` names it answer with that
// problem instead of rejecting core.fetch, and the deploy writes nothing. Well-formed records stay visible.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calls, composeRig, prog } from "./compose.helpers.ts";
import { deploy, listing, stored } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import {
  assertFired,
  MALFORMED,
  type Malformed,
  malformedThrough,
  routesOf,
} from "./storedRecords.helpers.ts";

async function scenario(edit: Malformed["edit"]) {
  const hits = { n: 0 };
  const r = composeRig({ mcp: true, verbs: malformedThrough(["bad"], edit, hits) });
  await putRaw(r, "a/b:bad", { src: "x" });
  await putRaw(r, "a/b:good", { src: "x" });
  return { r, hits };
}

async function mcpVerbs(r: Awaited<ReturnType<typeof scenario>>["r"]) {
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
  const out = (await res.json()) as {
    result?: { isError?: boolean; structuredContent?: { verbs?: { route: string }[] } };
  };
  assert.notEqual(out.result?.isError, true, JSON.stringify(out));
  return routesOf(out.result?.structuredContent?.verbs ?? []);
}

for (const { what, edit, status, code } of MALFORMED) {
  describe(`a stored record with ${what} (#293)`, () => {
    it("is absent from the discovery document, which still lists the other verb and answers 200", async () => {
      const { r, hits } = await scenario(edit);
      let routes: string[] = [];
      await assert.doesNotReject(async () => {
        routes = routesOf(await listing(r, "alice"));
      });
      assertFired(hits);
      assert.ok(routes.includes("a/b:good"), "the well-formed verb is listed: " + routes);
      assert.ok(!routes.includes("a/b:bad"), "the malformed verb is left out: " + routes);
    });

    it("is absent from the MCP listing, which still lists the other verb", async () => {
      const { r, hits } = await scenario(edit);
      const routes = await mcpVerbs(r);
      assertFired(hits);
      assert.ok(routes.includes("a/b:good"), "the well-formed verb is listed: " + routes);
      assert.ok(!routes.includes("a/b:bad"), "the malformed verb is left out: " + routes);
    });

    it(`answers meta ${status} ${code}, and the other verb's meta is 200`, async () => {
      const { r, hits } = await scenario(edit);
      let res: Response | undefined;
      await assert.doesNotReject(async () => {
        res = await r.call("GET", "/a/b:bad/meta", { as: "alice" });
      });
      assertFired(hits);
      await assertProblem(res as Response, status, code);
      assert.equal((await r.call("GET", "/a/b:good/meta", { as: "alice" })).status, 200);
    });
  });
}

// A member getter that throws (imports, kind) does not stop a deploy from resolving the edge's kind, so only the
// records whose declarations cannot be read at all are held to this.
describe("a deploy whose calls names a record with unreadable declarations (#293)", () => {
  for (const { what, edit, status, code } of MALFORMED.filter((m) => m.deploy)) {
    it(`${what}: a problem answer, no rejected core.fetch, and nothing is written`, async () => {
      const { r, hits } = await scenario(edit);
      let res: Response | undefined;
      await assert.doesNotReject(async () => {
        res = await deploy(r, "r:v", {
          as: "alice",
          query: calls("a/b:bad"),
          src: prog(["out", "x"]),
        });
      });
      assertFired(hits);
      // The answer matches what meta gives for the same record.
      await assertProblem(res as Response, status, code);
      assert.equal(await r.innerVerbs.get("r", "v"), undefined, "the refused deploy wrote nothing");
      assert.equal((await stored(r)).filter((x) => x?.name === "v").length, 0);
    });
  }

  it("control: naming the well-formed verb deploys", async () => {
    const { r } = await scenario(MALFORMED[0]?.edit as never);
    const res = await deploy(r, "r:v", {
      as: "alice",
      query: calls("a/b:good"),
      src: prog(["out", "x"]),
    });
    assert.equal(res.status, 201, await res.clone().text());
  });
});

// #293, ADR 0027 section 14 and ADR 0025 section 7: a stored record this core did not write may have declarations that
// are null or not an object (malformed: 500 internal) or getters that throw (a failed store read: 503 unavailable).
// It is left out of discovery and the MCP listing, `meta` and a deploy whose `calls` names it answer with that
// problem instead of rejecting core.fetch, and the deploy writes nothing. Well-formed records stay visible.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calls, composeRig, prog } from "./compose.helpers.ts";
import { aliceOperator } from "./dataPlane.helpers.ts";
import { deploy, listing, putCode, putPolicy, stored } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { backendOf, MOUNTS } from "./secrets.helpers.ts";
import {
  assertFired,
  BAD_OWNERS,
  MALFORMED,
  type Malformed,
  malformedThrough,
  ownedThrough,
  routesOf,
} from "./storedRecords.helpers.ts";
import { durableLedger, REF } from "./webhook.helpers.ts";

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

// Every row is held to this, including a member getter (imports, kind) that throws: the call-graph step reads the
// record's kind and a failed read must not be taken as "function".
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

// ADR 0028 section 3: an owner that is neither a string nor null is a record this core did not write.
describe("a stored record whose owner is neither a string nor null (#747)", () => {
  async function owned(owner: unknown, bad: Parameters<typeof putRaw>[2] = {}, over = {}) {
    const hits = { n: 0 };
    const r = composeRig({ mcp: true, verbs: ownedThrough(["bad"], owner, hits), ...over });
    // Anyone may read the verb and bob may write it, so a refusal below is not for want of authority.
    const policy = { read: "public", write: ["sub:bob"] };
    await putRaw(r, "a/b:bad", { src: "x", policy, ...bad });
    await putRaw(r, "a/b:good", { src: "x" });
    const before = await r.innerVerbs.get("a/b", "bad");
    const unchanged = async () => assert.deepEqual(await r.innerVerbs.get("a/b", "bad"), before);
    return { r, hits, unchanged };
  }

  for (const [what, owner] of BAD_OWNERS) {
    for (const prop of ["meta", "policy"]) {
      it(`${what}: ${prop} answers 500 internal, and the other verb's is 200`, async () => {
        const { r, hits } = await owned(owner);
        const res = await r.call("GET", `/a/b:bad/${prop}`, { as: "alice" });
        assertFired(hits);
        await assertProblem(res, 500, "internal");
        assert.equal((await r.call("GET", `/a/b:good/${prop}`, { as: "alice" })).status, 200);
      });
    }

    it(`${what}: discovery and the MCP listing leave it out and list the other verb`, async () => {
      const { r, hits } = await owned(owner);
      for (const routes of [routesOf(await listing(r, "alice")), await mcpVerbs(r)]) {
        assert.ok(routes.includes("a/b:good"), "the well-formed verb is listed: " + routes);
        assert.ok(!routes.includes("a/b:bad"), "the malformed verb is left out: " + routes);
      }
      assertFired(hits);
    });

    it(`${what}: a deploy whose calls names it is 500 and writes nothing`, async () => {
      const { r, hits } = await owned(owner);
      const res = await deploy(r, "r:v", {
        as: "alice",
        query: calls("a/b:bad"),
        src: prog(["out", "x"]),
      });
      assertFired(hits);
      await assertProblem(res, 500, "internal");
      assert.equal(await r.innerVerbs.get("r", "v"), undefined, "the refused deploy wrote nothing");
    });

    // Both writes keep the stored owner, so neither can repair the record.
    it(`${what}: a write grantee's deploy and code write are 500 and write nothing`, async () => {
      const { r, hits, unchanged } = await owned(owner);
      await assertProblem(await deploy(r, "a/b:bad", { as: "bob" }), 500, "internal");
      await assertProblem(await putCode(r, "/a/b:bad", { as: "bob" }), 500, "internal");
      assertFired(hits);
      await unchanged();
    });

    it(`${what}: it is nobody's, so alice does not manage, remove or replace it`, async () => {
      const { r, hits, unchanged } = await owned(owner);
      const as = "alice";
      // Her own object, so only the verb's owner can refuse her below.
      assert.equal((await r.call("PUT", "/a/b", { as, body: {} })).status, 201);
      const policy = await putPolicy(r, "/a/b:bad", { read: ["owner"] }, as);
      await assertProblem(policy, 403, "forbidden");
      await assertProblem(await r.call("DELETE", "/a/b:bad/code", { as }), 403, "forbidden");
      await assertProblem(await deploy(r, "a/b:bad", { as }), 403, "forbidden");
      assertFired(hits);
      await unchanged();
    });
  }

  // bob may write the verb and not read it, so a 500 in place of these answers would tell him the record is malformed.
  describe("an owner-only refusal comes before the 500", () => {
    const policy = { read: ["sub:carol"], write: ["sub:bob"] };
    const lent = { kind: "action", runsAs: "owner" };
    const verify = { scheme: "github", secret: REF, acceptedBy: "alice" };
    const gated = { kind: "action", httpVerb: { requestHeaders: [], verify } };
    const over = () => ({
      runsAsOwner: true,
      httpVerbs: {},
      secrets: { mounts: MOUNTS, backend: backendOf() },
      webhooks: { ledger: durableLedger() },
    });
    const redeploy = (query?: string) => (r: Awaited<ReturnType<typeof owned>>["r"]) =>
      deploy(r, "a/b:bad", { as: "bob", ...(query ? { query } : {}) });
    const code: ReturnType<typeof redeploy> = (r) => putCode(r, "/a/b:bad", { as: "bob" });
    const rows = [
      ["a deploy over a verb that runs as its owner", lent, redeploy(), 403, "forbidden"],
      ["a code write over a verb that runs as its owner", lent, code, 403, "forbidden"],
      ["a deploy over a webhook verb", gated, redeploy(), 403, "forbidden"],
      ["a code write over a webhook verb", gated, code, 403, "forbidden"],
      ["a deploy with runs_as=owner", undefined, redeploy("runs_as=owner"), 403, "forbidden"],
      ["a deploy with exec=public", undefined, redeploy("exec=public"), 400, "invalid-input"],
    ] as [
      string,
      Record<string, unknown> | undefined,
      ReturnType<typeof redeploy>,
      number,
      string,
    ][];
    for (const [what, declarations, write, status, problem] of rows) {
      it(what, async () => {
        const bad = { policy, ...(declarations ? { declarations } : {}) };
        const { r, hits, unchanged } = await owned(42, bad, over());
        await assertProblem(await write(r), status, problem);
        assertFired(hits);
        await unchanged();
      });
    }
  });

  it("a code write that would override an inherited one is 500 and writes nothing", async () => {
    const { r } = await owned(42);
    await putRaw(r, "c/{id}:bad", { src: "x", policy: { read: "public" } });
    await assertProblem(await putCode(r, "/c/d:bad", { as: "alice" }), 500, "internal");
    assert.equal(await r.innerVerbs.get("c/d", "bad"), undefined);
  });

  it("the operator removes one at the root scope", async () => {
    const { r } = await owned(42, {}, { operator: aliceOperator });
    await putRaw(r, ":bad", { src: "x" });
    const as = (who: string) => r.call("DELETE", "/:bad/code", { as: who });
    await assertProblem(await as("bob"), 403, "forbidden");
    assert.equal((await as("alice")).status, 204);
    assert.equal(await r.innerVerbs.get("", "bad"), undefined);
  });

  it("control: a null owner is the anonymous one, and meta and policy leave the member out", async () => {
    const { r } = await owned(null);
    for (const prop of ["meta", "policy"]) {
      const res = await r.call("GET", `/a/b:bad/${prop}`, { as: "alice" });
      assert.equal(res.status, 200);
      assert.ok(!("owner" in ((await res.json()) as object)), prop);
    }
  });
});

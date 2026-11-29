// #293, ADR 0025 section 7: a record whose header from candidates is well formed but whose record from get cannot be
// read, and a record whose httpVerb getter throws inside readable declarations, are failed store reads. Every entry
// answers 503 unavailable, never rejects, and never runs the verb.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbRecord, VerbStore } from "../src/index.ts";
import { anchor } from "./binding.helpers.ts";
import { composeRig } from "./compose.helpers.ts";
import { putPolicy } from "./deploy.helpers.ts";
import { listing } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { putRaw, who } from "./invoke.helpers.ts";
import { assertFired, malformedThrough, routesOf, THROWS } from "./storedRecords.helpers.ts";

const OPEN = { read: ["public"], execute: ["public"], write: ["public"] };

// candidates answers the stored header; only get hands back a record whose declarations getter throws.
const getThrows = (hits: { n: number }) => (v: VerbStore) =>
  ({
    ...v,
    get: (p, n) => {
      const rec = v.get(p, n) as VerbRecord | undefined;
      if (!rec || n !== "bad") return rec;
      hits.n++;
      const out = { ...rec } as Record<string, unknown>;
      Object.defineProperty(out, "declarations", { get: THROWS, enumerable: true });
      return out;
    },
  }) as VerbStore;

const trapHttpVerb = (d: Record<string, unknown>) =>
  Object.defineProperty({ ...d }, "httpVerb", { get: THROWS, enumerable: true });

type CR = ReturnType<typeof composeRig>;

async function mcpInvoke(r: CR, route: string) {
  const res = await r.core.fetch(
    new Request(`http://localhost${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-as": "alice" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "invoke_verb", arguments: { route } },
      }),
    }),
    {},
    null,
  );
  const out = (await res.json()) as {
    result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
    error?: unknown;
  };
  assert.equal(out.error, undefined, JSON.stringify(out.error));
  assert.equal(out.result?.isError, true, "a tool error");
  return out.result?.structuredContent ?? {};
}

const ENTRIES_503: [string, (r: CR) => Promise<[number, string]>][] = [
  [
    "core.invoke",
    async (r) => {
      let out: Awaited<ReturnType<CR["core"]["invoke"]>> | undefined;
      await assert.doesNotReject(async () => {
        out = await r.core.invoke("a/b:bad", new Uint8Array([120]), { principal: who("alice") });
      });
      assert.equal(out?.ok, false);
      return out && !out.ok ? [out.status, out.code] : [0, ""];
    },
  ],
  [
    "MCP invoke_verb",
    async (r) => {
      let p: Record<string, unknown> = {};
      await assert.doesNotReject(async () => {
        p = await mcpInvoke(r, "a/b:bad");
      });
      return [Number(p.status), String(p.restact_code)];
    },
  ],
  [
    "HTTP POST",
    async (r) => {
      let res: Response | undefined;
      await assert.doesNotReject(async () => {
        res = await r.call("POST", "/a/b:bad", { as: "alice", body: "x" });
      });
      const b = (await res?.json()) as Record<string, unknown>;
      return [res?.status ?? 0, String(b.restact_code)];
    },
  ],
];

describe("a record whose get answer has a declarations getter that throws, behind a readable header (#293)", () => {
  for (const [entry, run] of ENTRIES_503) {
    it(`${entry} answers 503 unavailable and never runs the verb`, async () => {
      const hits = { n: 0 };
      const r = composeRig({ mcp: true, verbs: getThrows(hits) });
      await putRaw(r, "a/b:bad", { src: "x", policy: OPEN });
      assert.deepEqual(await run(r), [503, "unavailable"]);
      assertFired(hits);
      assert.equal(r.stub.calls.length, 0, "the verb did not run");
    });
  }
});

// An httpVerb that cannot be read cannot be judged: it is not a 501 for a host that lacks the token, nor an omission
// from the answer of an entry that reads it.
for (const [host, over] of [
  ["a host with verb-http-handler", { httpVerbs: {} }],
  ["a host without verb-http-handler", {}],
] as const) {
  describe(`a record whose httpVerb getter throws inside readable declarations, on ${host} (#293)`, () => {
    const scenario = async () => {
      const hits = { n: 0 };
      const r = composeRig({
        mcp: true,
        ...over,
        verbs: malformedThrough(["bad"], trapHttpVerb, hits),
      });
      await anchor(r, "/a/b", "alice");
      await putRaw(r, "a/b:bad", { src: "x", policy: OPEN });
      await putRaw(r, "a/b:good", { src: "x", policy: OPEN });
      return { r, hits };
    };

    it("meta is 503 unavailable and does not reject", async () => {
      const { r, hits } = await scenario();
      let res: Response | undefined;
      await assert.doesNotReject(async () => {
        res = await r.call("GET", "/a/b:bad/meta", { as: "alice" });
      });
      assertFired(hits);
      await assertProblem(res as Response, 503, "unavailable");
    });

    for (const [entry, run] of ENTRIES_503) {
      it(`${entry} is 503 unavailable, not 501, and the verb does not run`, async () => {
        const { r, hits } = await scenario();
        assert.deepEqual(await run(r), [503, "unavailable"]);
        assertFired(hits);
        assert.equal(r.stub.calls.length, 0, "the verb did not run");
      });
    }

    it("PUT policy is 503 unavailable and writes nothing", async () => {
      const { r, hits } = await scenario();
      const before = await r.innerVerbs.get("a/b", "bad");
      let res: Response | undefined;
      await assert.doesNotReject(async () => {
        res = await putPolicy(r, "/a/b:bad", { execute: ["owner"] }, "alice");
      });
      assertFired(hits);
      await assertProblem(res as Response, 503, "unavailable");
      assert.deepEqual(await r.innerVerbs.get("a/b", "bad"), before);
    });

    it("the discovery document and the MCP listing omit it and keep the other verb", async () => {
      const { r, hits } = await scenario();
      let routes: string[] = [];
      await assert.doesNotReject(async () => {
        routes = routesOf(await listing(r, "alice"));
      });
      assertFired(hits);
      assert.ok(routes.includes("a/b:good"), "the good verb is listed: " + routes);
      assert.ok(!routes.includes("a/b:bad"), "the unreadable verb is left out: " + routes);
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
        result?: { structuredContent?: { verbs?: { route: string }[] } };
      };
      const mcp = routesOf(out.result?.structuredContent?.verbs ?? []);
      assert.ok(mcp.includes("a/b:good"), "the good verb is listed over MCP: " + mcp);
      assert.ok(!mcp.includes("a/b:bad"), "the unreadable verb is left out over MCP: " + mcp);
    });
  });
}

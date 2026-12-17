// #291 and #293 over a real socket through an adapter, so the shared core logic is exercised through Hono and Express
// alike: each adapter's test file passes its own mount. A record from another host is written straight to the store.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { Core, Principal } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";
import { assertFired, malformedThrough, routesOf } from "./storedRecords.helpers.ts";

const BASE = "/restact";
export type Mount = (core: Core) => Promise<{ origin: string; close(): Promise<void> }>;

const echoRunner = {
  preempts: true,
  invoke: (_src: string, input: Uint8Array) => Promise.resolve({ ok: true as const, value: input }),
};
const alice: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };
const PLAIN = { requestHeaders: [], produces: [], redirects: "none" };

async function start(t: TestContext, mount: Mount, hits: { n: number }) {
  const m = memoryStore();
  const core = createCore({
    basePath: BASE,
    runner: echoRunner,
    etagKey: "k".repeat(32),
    // The deploys here name no anchor object; the binding rules are covered by the core tests.
    objectBinding: "implicit",
    objects: m.objects,
    verbs: malformedThrough(["bad"], () => null, hits)(m.verbs),
    artifacts: m.artifacts,
    principal: {
      configured: true,
      identityFields: ["authorization"],
      challenge: 'Bearer realm="restact"',
      authenticate: () => Promise.resolve({ principal: alice }),
    },
  } as Parameters<typeof createCore>[0]);
  const srv = await mount(core);
  t.after(() => srv.close());
  const put = async (name: string, declarations: Record<string, unknown>) => {
    const v = await m.verbs.put?.(
      {
        pattern: "a/b",
        name,
        declarations,
        owner: "alice",
        lang: "text/javascript",
        code: new TextEncoder().encode("export default () => 1"),
      },
      null,
    );
    assert.equal(typeof v, "string", "the record is stored");
  };
  const send = (method: string, path: string, init: RequestInit = {}) =>
    fetch(`${srv.origin}${BASE}${path}`, {
      ...init,
      method,
      headers: { authorization: "Bearer t", ...(init.headers as Record<string, string>) },
    });
  return { m, put, send };
}

export function storedRecordsSuite(label: string, mount: Mount) {
  describe(`${label}: records this core did not write (#291, #293)`, () => {
    it("PUT code of a record that carries verify is 501 naming webhook-verification and writes nothing", async (t) => {
      const s = await start(t, mount, { n: 0 });
      await s.put("v", {
        kind: "action",
        httpVerb: { ...PLAIN, verify: { scheme: "standard-webhooks" } },
      });
      const before = await s.m.verbs.get("a/b", "v");
      const res = await s.send("PUT", "/act/a/b:v/code", {
        headers: { "content-type": "text/javascript" },
        body: "export default () => 2",
      });
      assert.equal(res.status, 501, await res.clone().text());
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.restact_code, "unsupported-feature");
      assert.match(String(body.detail), /webhook-verification/);
      assert.deepEqual(await s.m.verbs.get("a/b", "v"), before);
    });

    it("a record with null declarations is left out of discovery and meta answers 500 internal", async (t) => {
      const hits = { n: 0 };
      const s = await start(t, mount, hits);
      await s.put("bad", { kind: "action" });
      await s.put("good", { kind: "action" });
      const doc = await s.send("GET", "/.well-known/restact");
      assert.equal(doc.status, 200, await doc.clone().text());
      const routes = routesOf(((await doc.json()) as { verbs: { route: string }[] }).verbs);
      assertFired(hits);
      assert.ok(routes.includes("a/b:good"), `the well-formed verb is listed: ${routes}`);
      assert.ok(!routes.includes("a/b:bad"), `the malformed verb is left out: ${routes}`);
      const meta = await s.send("GET", "/act/a/b:bad/meta");
      assert.equal(meta.status, 500, await meta.clone().text());
      assert.equal(((await meta.json()) as { restact_code?: string }).restact_code, "internal");
    });
  });
}

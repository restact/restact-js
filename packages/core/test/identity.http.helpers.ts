// ADR 0028 over a real socket through an adapter, so the shared core logic is exercised through Hono and Express
// alike: each adapter's test file passes its own mount.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { type Core, createCore, memoryStore } from "../src/index.ts";
import {
  expectedPairwise,
  identityRunner,
  KEY,
  principal,
  type Seen,
  VECTORS,
} from "./identity.helpers.ts";

const BASE = "/restact";
export type Mount = (core: Core) => Promise<{ origin: string; close(): Promise<void> }>;

// A frame that was handed no identity import reports `absent`; a test about anything else fails with that fact.
const present = (s: Seen): Seen => {
  assert.ok(!s.absent, "the frame was handed no identity import");
  return s;
};

async function start(
  t: TestContext,
  mount: Mount,
  identity: unknown,
  owner: string | null = "alice",
) {
  const m = memoryStore();
  const runner = identityRunner();
  const core = createCore({
    basePath: BASE,
    runner,
    etagKey: "k".repeat(32),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: {
      configured: true,
      identityFields: ["authorization", "x-as"],
      challenge: 'Bearer realm="restact"',
      authenticate: (req) => {
        const as = req.headers.get("x-as");
        return Promise.resolve({ principal: principal(as === "" ? null : as) });
      },
    },
    ...(identity === undefined ? {} : { identity }),
  } as Parameters<typeof createCore>[0]);
  const srv = await mount(core);
  t.after(() => srv.close());
  const v = await m.verbs.put?.(
    {
      pattern: "a",
      name: "v",
      declarations: { kind: "action" },
      owner,
      policy: { read: ["public"], execute: ["public"] },
      lang: "text/javascript",
      code: new TextEncoder().encode("x"),
    },
    null,
  );
  assert.equal(typeof v, "string", "the record is stored");
  const send = (method: string, path: string, as: string | null = "bob") =>
    fetch(`${srv.origin}${BASE}${path}`, {
      method,
      headers: { "x-as": as ?? "" },
      ...(method === "POST" ? { body: "x" } : {}),
    });
  return { runner, send, origin: srv.origin };
}

export function identitySuite(label: string, mount: Mount) {
  describe(`${label}: caller identity (ADR 0028)`, () => {
    for (const v of VECTORS) {
      it(`the draft's value for owner ${JSON.stringify(v.owner)} and caller ${v.caller}`, async (t) => {
        const s = await start(t, mount, { pairwiseKey: KEY }, v.owner);
        const res = await s.send("POST", "/act/a:v", v.caller);
        assert.equal(res.status, 200, await res.clone().text());
        const seen = present((await res.json()) as Seen);
        assert.ok(s.runner.calls.length > 0, "the runner was reached");
        assert.equal(seen.subject, v.result);
        assert.equal(seen.kind, "pairwise");
      });
    }

    it("disclosure: the real subject and kind real", async (t) => {
      const s = await start(t, mount, { discloseRealIdentity: true });
      const seen = present((await (await s.send("POST", "/act/a:v", "bob")).json()) as Seen);
      assert.equal(seen.subject, "bob");
      assert.equal(seen.kind, "real");
    });

    it("anonymous: no subject, anonymous true", async (t) => {
      const s = await start(t, mount, { pairwiseKey: KEY });
      const seen = present((await (await s.send("POST", "/act/a:v", null)).json()) as Seen);
      assert.ok(s.runner.calls.length > 0, "the runner was reached");
      assert.equal(seen.subject, null);
      assert.equal(seen.anonymous, true);
    });

    it("not configured: the verb is handed no identity import", async (t) => {
      const s = await start(t, mount, undefined);
      const seen = (await (await s.send("POST", "/act/a:v", "bob")).json()) as Seen;
      assert.equal(seen.absent, true);
    });

    it("discovery advertises the tokens and lists the interface; the key is in no document", async (t) => {
      const s = await start(t, mount, { pairwiseKey: KEY });
      const body = await (await s.send("GET", "/.well-known/restact", "bob")).text();
      const doc = JSON.parse(body) as {
        service: { features: string[] };
        verbs: { route: string; verb?: { capabilities?: { interfaces?: string[] } } }[];
      };
      for (const f of ["caller-identity", "identity-subject-kind", "caller-groups"])
        assert.ok(doc.service.features.includes(f), f);
      assert.ok(!doc.service.features.includes("identity-real"));
      const entry = doc.verbs.find((e) => e.route.replace(/^\//, "") === "a:v");
      assert.ok(entry?.verb?.capabilities?.interfaces?.includes("rest-act:plugin/identity"), body);
      const metaRes = await s.send("GET", "/act/a:v/meta", "bob");
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.text();
      for (const text of [body, meta]) {
        for (const form of [
          Buffer.from(KEY).toString("hex"),
          Buffer.from(KEY).toString("base64"),
          Buffer.from(KEY).toString("base64url"),
          Buffer.from(KEY).toString("latin1"),
        ])
          assert.ok(!text.includes(form), "the key never appears in a response");
      }
    });

    it("a refused verb answer carries neither the key nor the real subject", async (t) => {
      const s = await start(t, mount, { pairwiseKey: KEY });
      const res = await s.send("POST", "/act/a:missing", "bob-the-caller");
      const text = await res.text();
      assert.ok(res.status >= 400);
      assert.ok(!text.includes(Buffer.from(KEY).toString("base64url")));
      assert.ok(!text.includes(expectedPairwise("alice", "bob-the-caller")));
      assert.ok(!text.includes("bob-the-caller"), "the real subject");
    });
  });
}

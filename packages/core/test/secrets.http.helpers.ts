// The mount rules of ADR 0030 over a real socket through an adapter. The shared core logic is exercised through Hono and
// Express alike: each adapter's test file passes its own mount. Values never leave the request body but for the
// backend, so each case also scans what came back.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { Core, CoreOptions, Principal } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";
import { backendOf, LEAK, OWNER_ONLY, VALUE, VERSION } from "./secrets.helpers.ts";

export const BASE = "/restact";
export type Mount = (core: Core) => Promise<{ origin: string; close(): Promise<void> }>;

const REF = "/vault/db";
const echoRunner = {
  preempts: true,
  invoke: (_s: string, input: Uint8Array) => Promise.resolve({ ok: true as const, value: input }),
};
const who = (sub: string | null): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});

async function start(t: TestContext, mount: Mount, extra: Record<string, unknown> = {}) {
  const m = memoryStore();
  const backend = backendOf();
  const core = createCore({
    basePath: BASE,
    runner: echoRunner,
    etagKey: "k".repeat(32),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    secrets: { mounts: ["vault/{id}"], backend },
    ...extra,
    principal: {
      configured: true,
      identityFields: ["authorization"],
      challenge: 'Bearer realm="restact"',
      authenticate: (req: Request) => Promise.resolve({ principal: who(req.headers.get("x-as")) }),
    },
  } as unknown as CoreOptions);
  const srv = await mount(core);
  t.after(() => srv.close());
  const seen: string[] = [];
  const send = async (
    as: string | null,
    method: string,
    path: string,
    body?: string,
    ct = "application/json",
  ) => {
    const res = await fetch(`${srv.origin}${BASE}/act${path}`, {
      method,
      headers: {
        ...(as ? { "x-as": as } : {}),
        ...(body === undefined ? {} : { "content-type": ct }),
      },
      ...(body === undefined ? {} : { body }),
    });
    seen.push([...res.headers].join("\n") + (await res.clone().text()));
    return res;
  };
  const puts = () => backend.ops.filter((o) => o.op === "put");
  return { m, backend, send, seen, puts, origin: srv.origin };
}
const J = (o: unknown) => JSON.stringify(o);

export function secretsHttpSuite(label: string, mount: Mount) {
  describe(`${label}: the secrets mount over HTTP`, () => {
    it("a value write answers metadata only, stores owner-only metadata and sends the value to the backend", async (t) => {
      const s = await start(t, mount);
      const res = await s.send("alice", "PUT", REF, J({ value: VALUE, label: "db" }));
      assert.equal(res.status, 201);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.value, undefined);
      assert.match(String(body.version), VERSION);
      const stored = await s.m.objects.getObject(REF);
      assert.deepEqual(stored?.members, { label: "db", version: body.version });
      assert.deepEqual(stored?.policy, OWNER_ONLY);
      assert.equal(s.puts().length, 1);
      assert.equal(s.puts()[0]?.value, VALUE);
      assert.equal((await s.send("alice", "GET", REF)).status, 200);
      assert.equal(
        (await s.send("bob", "GET", REF)).status,
        404,
        "another caller cannot see the reference",
      );
    });

    const refusals: [string, unknown, number][] = [
      ["a null value", { value: null }, 400],
      ["a value with a null member", { value: VALUE, a: null }, 400],
      ["a client version", { value: VALUE, version: "mine" }, 400],
      ["a null version", { version: null }, 400],
      ["a null $policy alone", { $policy: null }, 422],
      ["a broader creating policy", { value: VALUE, $policy: { read: ["public"] } }, 400],
    ];
    for (const [name, body, status] of refusals) {
      it(`${name} is ${status} invalid-input, reaches no backend and echoes nothing`, async (t) => {
        const s = await start(t, mount);
        const res = await s.send("alice", "PUT", REF, J(body));
        assert.equal(res.status, status);
        assert.match(res.headers.get("content-type") ?? "", /^application\/problem\+json/);
        assert.equal(
          ((await res.json()) as { restact_code?: string }).restact_code,
          "invalid-input",
        );
        assert.deepEqual(s.backend.ops, []);
        assert.equal(await s.m.objects.getObject(REF), undefined);
        assert.ok(!s.seen.join("\n").includes(VALUE));
      });
    }

    it("an owner without write who pairs value with $policy is 403 and changes nothing", async (t) => {
      const s = await start(t, mount);
      await s.send("alice", "PUT", REF, J({ value: VALUE }));
      const freeze = { read: ["owner"], write: [], delete: ["owner"] };
      assert.ok((await s.send("alice", "PUT", REF, J({ $policy: freeze }))).status < 300);
      const before = (await s.m.objects.getObject(REF))?.members;
      s.backend.ops.length = 0;
      const res = await s.send("alice", "PUT", REF, J({ value: "rotated", $policy: freeze }));
      assert.equal(res.status, 403);
      assert.deepEqual(s.backend.ops, []);
      assert.deepEqual((await s.m.objects.getObject(REF))?.members, before);
    });

    it("a creating $policy with read omitted, or empty, is 400 and reaches no backend", async (t) => {
      const s = await start(t, mount);
      for (const policy of [{ write: ["owner"], delete: ["owner"] }, {}]) {
        const res = await s.send("alice", "PUT", REF, J({ value: VALUE, $policy: policy }));
        assert.equal(res.status, 400);
      }
      assert.deepEqual(s.backend.ops, []);
      assert.equal(await s.m.objects.getObject(REF), undefined);
    });

    it("a non-JSON body is 415", async (t) => {
      const s = await start(t, mount);
      const res = await s.send("alice", "PUT", REF, VALUE, "text/plain");
      assert.equal(res.status, 415);
      assert.deepEqual(s.backend.ops, []);
      assert.ok(!s.seen.join("\n").includes(VALUE));
    });

    it("a backend that fails is 503 unavailable, nothing is stored and its text is dropped", async (t) => {
      const s = await start(t, mount);
      s.backend.opts.failPut = true;
      const res = await s.send("alice", "PUT", REF, J({ value: VALUE }));
      assert.equal(res.status, 503);
      assert.equal(((await res.json()) as { restact_code?: string }).restact_code, "unavailable");
      assert.equal(await s.m.objects.getObject(REF), undefined);
      const all = s.seen.join("\n");
      assert.ok(!all.includes(VALUE) && !all.includes(LEAK));
    });

    it("a rotation changes version and tag; GET never shows the value", async (t) => {
      const s = await start(t, mount);
      const first = await s.send("alice", "PUT", REF, J({ value: VALUE }));
      const v1 = ((await first.json()) as { version: string }).version;
      const second = await s.send("alice", "PUT", REF, J({ value: `${VALUE}-2` }));
      const v2 = ((await second.json()) as { version: string }).version;
      assert.notEqual(v1, v2);
      assert.notEqual(first.headers.get("etag"), second.headers.get("etag"));
      const got = await s.send("alice", "GET", REF);
      assert.deepEqual(await got.json(), { version: v2 });
      assert.deepEqual(
        s.backend.ops.filter((o) => o.op === "delete").map((o) => o.version),
        [v1],
      );
      assert.ok(!s.seen.join("\n").includes(VALUE));
    });

    it("DELETE removes the backend value and then the object", async (t) => {
      const s = await start(t, mount);
      await s.send("alice", "PUT", REF, J({ value: VALUE }));
      assert.equal(s.puts().length, 1, "the value reached the backend");
      assert.equal((await s.send("alice", "DELETE", REF)).status, 204);
      assert.equal(s.backend.kept.size, 0);
      assert.equal(await s.m.objects.getObject(REF), undefined);
    });

    // A non-reader must not tell an existing reference from a free path by the answer to a body the free path refuses.
    it("a non-reader's wide $policy at an existing reference is the free path's 400, not 404", async (t) => {
      const s = await start(t, mount);
      await s.send("alice", "PUT", REF, J({ value: VALUE }));
      s.backend.ops.length = 0;
      const wide = J({ $policy: { read: ["public"] }, a: 2 });
      const hidden = await s.send("bob", "PUT", REF, wide);
      const free = await s.send("bob", "PUT", "/vault/other", wide);
      assert.equal(free.status, 400);
      assert.equal(hidden.status, 400);
      assert.equal(
        ((await hidden.json()) as { restact_code?: string }).restact_code,
        "invalid-input",
      );
      assert.deepEqual(s.backend.ops, []);
    });

    it("discovery advertises secrets-management", async (t) => {
      const s = await start(t, mount);
      const res = await fetch(`${s.origin}${BASE}/.well-known/restact`);
      const doc = (await res.json()) as { service: { features: string[] } };
      assert.ok(doc.service.features.includes("secrets-management"));
    });
  });
}

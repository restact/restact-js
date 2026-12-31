// The strict-binding behaviours of ADR 0027 sections 7 and 8, driven over a real socket through an adapter. The
// shared core logic is exercised through Hono and Express alike: each adapter's test file passes its own mount.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { Core, Principal } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";

export const BASE = "/restact";
export type Mount = (core: Core) => Promise<{ origin: string; close(): Promise<void> }>;

const echoRunner = {
  preempts: true,
  invoke: (_src: string, input: Uint8Array) => Promise.resolve({ ok: true as const, value: input }),
};
const who = (sub: string | null): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});

async function start(t: TestContext, mount: Mount, operator = false) {
  const m = memoryStore();
  let authenticated = 0;
  const core = createCore({
    basePath: BASE,
    runner: echoRunner,
    etagKey: "k".repeat(32),
    ...(operator ? { operator: (p: Principal) => p.sub === "alice" } : {}),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: {
      configured: true,
      identityFields: ["authorization"],
      challenge: 'Bearer realm="restact"',
      authenticate: (req) => {
        authenticated++;
        return Promise.resolve({ principal: who(req.headers.get("x-as")) });
      },
    },
  });
  const srv = await mount(core);
  t.after(() => srv.close());
  const send = (as: string, method: string, path: string, init: RequestInit = {}) =>
    fetch(`${srv.origin}${BASE}/act${path}`, {
      ...init,
      method,
      headers: { "x-as": as, ...(init.headers as Record<string, string>) },
    });
  const rawDeploy = (as: string, route: string) =>
    send(
      as,
      "POST",
      `/modules?verb=${encodeURIComponent(route)}&kind=action&produces=application%2Foctet-stream`,
      { headers: { "content-type": "text/javascript" }, body: "export default () => 1" },
    );
  const deployAs = async (as: string, route: string) => {
    const res = await rawDeploy(as, route);
    assert.equal(res.status, 201, await res.clone().text());
  };
  const putData = (as: string, path: string) =>
    send(as, "PUT", path, { headers: { "content-type": "application/json" }, body: '{"n":1}' });
  return { m, send, deployAs, rawDeploy, putData, authenticated: () => authenticated };
}

export function strictHttpSuite(label: string, mount: Mount) {
  describe(`${label}: strict binding over HTTP`, () => {
    it("DELETE of an object removes the verbs anchored at it", async (t) => {
      const s = await start(t, mount);
      assert.equal((await s.putData("alice", "/pets/fido")).status, 201);
      await s.deployAs("alice", "pets/fido:noise");
      assert.equal((await s.send("alice", "GET", "/pets/fido:noise/code")).status, 200);

      const res = await s.send("alice", "DELETE", "/pets/fido");
      assert.equal(res.status, 204);

      assert.equal((await s.send("alice", "GET", "/pets/fido")).status, 404);
      assert.equal(
        (await s.send("alice", "GET", "/pets/fido:noise/code")).status,
        404,
        "the verb went with it",
      );
      assert.ok(s.authenticated() > 0, "the request went through the adapter's provider");
    });

    it("a verb owned by another principal refuses the DELETE, and nothing is removed", async (t) => {
      const s = await start(t, mount);
      await s.m.objects.putObject?.(
        "/pets/fido",
        {
          owner: "alice",
          members: {},
          policy: { read: ["public"], write: ["owner"], delete: ["public"] },
        },
        null,
      );
      await s.m.verbs.put?.(
        {
          pattern: "pets/fido",
          name: "theirs",
          declarations: { kind: "action" },
          owner: "bob",
          lang: "text/javascript",
          code: new TextEncoder().encode("export default () => 1"),
        },
        null,
      );
      const res = await s.send("alice", "DELETE", "/pets/fido");
      assert.equal(res.status, 403);
      assert.equal(((await res.json()) as { restact_code: string }).restact_code, "forbidden");
      assert.equal(
        (await s.send("bob", "GET", "/pets/fido:theirs/code")).status,
        200,
        "the verb stays",
      );
      assert.equal((await s.send("alice", "GET", "/pets/fido")).status, 200, "the object stays");
    });

    it("a root-scope deploy by a caller who is not the operator is 403, the operator's is 201", async (t) => {
      const s = await start(t, mount, true);
      for (const route of [":v", "{id}:v", "{id}/x:v"]) {
        const res = await s.rawDeploy("bob", route);
        assert.equal(res.status, 403, await res.clone().text());
        assert.equal(((await res.json()) as { restact_code: string }).restact_code, "forbidden");
      }
      assert.equal((await s.send("alice", "GET", "/:v/code")).status, 404, "nothing was written");
      const ok = await s.rawDeploy("alice", ":v");
      assert.equal(ok.status, 201, "the operator predicate was live");
    });

    it("a deploy whose anchor is missing is 409 object-binding, and nothing is written", async (t) => {
      const s = await start(t, mount, true);
      const res = await s.rawDeploy("alice", "pets/fido:noise");
      assert.equal(res.status, 409, await res.clone().text());
      assert.equal(((await res.json()) as { restact_code: string }).restact_code, "object-binding");
      assert.equal((await s.send("alice", "GET", "/pets/fido:noise/code")).status, 404);
    });

    it("creating an object above another principal's is 409 ancestor-claim", async (t) => {
      const s = await start(t, mount);
      assert.equal((await s.putData("bob", "/zoo/rex")).status, 201);
      const res = await s.putData("alice", "/zoo");
      assert.equal(res.status, 409);
      const body = (await res.json()) as { restact_code: string };
      assert.equal(body.restact_code, "ancestor-claim");
      assert.ok(!JSON.stringify(body).includes("bob"), "the answer names no owner");
      assert.equal((await s.send("alice", "GET", "/zoo")).status, 404, "nothing was created");
      assert.equal((await s.putData("alice", "/pets")).status, 201, "a free path is admitted");
    });
  });
}

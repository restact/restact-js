// ADR 0039 over a real socket through an adapter, so dispatch is exercised through Hono and Express alike: each
// adapter's test file passes its own mount. The runner echoes its input, so a body shows which accessor answered.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { Core, Principal } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";

export const BASE = "/restact";
export type Mount = (core: Core) => Promise<{ origin: string; close(): Promise<void> }>;

// The source is the accessor's own name, so an echo of it says which one ran; the input says what it was handed.
const namedRunner = {
  preempts: true,
  invoke: (src: string, input: Uint8Array) =>
    Promise.resolve({
      ok: true as const,
      value: new TextEncoder().encode(`${src}|${new TextDecoder().decode(input)}`),
    }),
};
const who = (sub: string | null): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});
const KIND: Record<string, "function" | "action"> = {
  get: "function",
  list: "function",
  update: "action",
  set: "action",
  create: "action",
  delete: "action",
};
const OBJ = "/pets/fido";

async function start(t: TestContext, mount: Mount, names: string[], ownerOnly: string[] = []) {
  const m = memoryStore();
  const ran: string[] = [];
  const core = createCore({
    basePath: BASE,
    runner: {
      ...namedRunner,
      invoke: (src: string, input: Uint8Array) => {
        ran.push(src);
        return namedRunner.invoke(src, input);
      },
    },
    etagKey: "k".repeat(32),
    accessors: true,
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: {
      configured: true,
      identityFields: ["authorization"],
      challenge: 'Bearer realm="restact"',
      authenticate: (req) => Promise.resolve({ principal: who(req.headers.get("x-as")) }),
    },
  } as Parameters<typeof createCore>[0]);
  const srv = await mount(core);
  t.after(() => srv.close());
  const send = (as: string | null, method: string, path: string, init: RequestInit = {}) =>
    fetch(`${srv.origin}${BASE}/act${path}`, {
      ...init,
      method,
      headers: {
        ...(as === null ? {} : { "x-as": as }),
        ...(init.headers as Record<string, string>),
      },
    });
  // The object first, readable by anyone so a stored answer is distinguishable from a refusal (strict binding wants
  // it as the anchor), then each accessor, as alice.
  const made = await m.objects.putObject?.(
    OBJ,
    { owner: "alice", policy: { read: ["public"] }, members: { n: 1 } } as never,
    null,
  );
  assert.equal(typeof made, "string", "the object was created");
  for (const n of [...names, ...ownerOnly]) {
    const res = await send(
      "alice",
      "POST",
      `/modules?verb=${encodeURIComponent(`pets/fido:${n}`)}&kind=${KIND[n]}&exec=${ownerOnly.includes(n) ? "owner" : "public"}&produces=text%2Fplain`,
      { headers: { "content-type": "text/javascript" }, body: `${n}` },
    );
    assert.equal(res.status, 201, await res.clone().text());
  }
  return { send, ran, m };
}

export function accessorsSuite(label: string, mount: Mount) {
  describe(`${label}: bare-path accessor dispatch (ADR 0039)`, () => {
    it("GET runs get with ?input= and HEAD sends the same fields with no body", async (t) => {
      const s = await start(t, mount, ["get"]);
      const get = await s.send("alice", "GET", `${OBJ}?input=hi`);
      assert.equal(get.status, 200, await get.clone().text());
      assert.equal(await get.text(), "get|hi");
      const head = await s.send("alice", "HEAD", `${OBJ}?input=hi`);
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      assert.equal(head.headers.get("etag"), get.headers.get("etag"));
      assert.deepEqual(s.ran, ["get", "get"]);
    });

    it("GET falls to list when get does not resolve", async (t) => {
      const s = await start(t, mount, ["list"]);
      const res = await s.send("alice", "GET", OBJ);
      assert.equal(await res.text(), "list|");
      assert.deepEqual(s.ran, ["list"]);
    });

    for (const [method, accessor] of [
      ["PUT", "update"],
      ["PATCH", "set"],
      ["POST", "create"],
    ] as const) {
      it(`${method} runs ${accessor} with the body as sent and does not write the object`, async (t) => {
        const s = await start(t, mount, [accessor]);
        const res = await s.send("alice", method, OBJ, {
          headers: { "content-type": "application/json" },
          body: '{"a":null}',
        });
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(await res.text(), `${accessor}|{"a":null}`);
        assert.deepEqual((await s.m.objects.getObject(OBJ))?.members, { n: 1 });
      });
    }

    it("PATCH runs update when set does not resolve", async (t) => {
      const s = await start(t, mount, ["update"]);
      const res = await s.send("alice", "PATCH", OBJ, {
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(await res.text(), "update|{}");
    });

    it("DELETE runs delete and leaves the object in place", async (t) => {
      const s = await start(t, mount, ["delete"]);
      const res = await s.send("alice", "DELETE", OBJ);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await res.text(), "delete|");
      assert.ok(await s.m.objects.getObject(OBJ), "the object is still stored");
    });

    it("OPTIONS answers the Allow the accessors make", async (t) => {
      const s = await start(t, mount, ["update", "create"]);
      const want = "GET, HEAD, PUT, PATCH, POST, DELETE, OPTIONS";
      const opt = await s.send("alice", "OPTIONS", OBJ);
      assert.equal(opt.status, 204);
      assert.equal(opt.headers.get("allow"), want);
    });

    it("with no accessor the object is served from storage, PATCH and POST are 405", async (t) => {
      const s = await start(t, mount, []);
      const got = await s.send("alice", "GET", OBJ);
      assert.deepEqual(await got.json(), { n: 1 });
      for (const m of ["PATCH", "POST"]) {
        const res = await s.send("alice", m, OBJ, { body: "{}" });
        assert.equal(res.status, 405, m);
        assert.equal(res.headers.get("allow"), "GET, HEAD, PUT, DELETE, OPTIONS");
      }
      assert.deepEqual(s.ran, []);
    });

    it("a caller the accessor's execute excludes is refused, and the stored answer is not served instead", async (t) => {
      const s = await start(t, mount, [], ["get"]);
      const bob = await s.send("bob", "GET", OBJ);
      assert.equal(bob.status, 403, await bob.clone().text());
      const anon = await s.send(null, "GET", OBJ);
      assert.equal(anon.status, 401);
      assert.ok(anon.headers.get("www-authenticate"), "the challenge");
      assert.deepEqual(s.ran, []);
      const owner = await s.send("alice", "GET", OBJ);
      assert.equal(await owner.text(), "get|");
    });
  });
}

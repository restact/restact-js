// The mount rules of ADR 0030 over a real socket through an adapter. The shared core logic is exercised through Hono and
// Express alike: each adapter's test file passes its own mount. Values never leave the request body but for the
// backend, so each case also scans what came back.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { Core, CoreOptions, Principal } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";
import {
  backendOf,
  LEAK,
  OWNER_ONLY,
  PUT_VALUE_DETAIL,
  VALUE,
  VERSION,
} from "./secrets.helpers.ts";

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
type S = Awaited<ReturnType<typeof start>>;
const seal = (s: S, as: string | null, body: unknown, path = REF) =>
  s.send(as, "POST", `${path}:seal`, J(body));
const problemOf = async (res: Response) =>
  (await res.json()) as { restact_code?: string; detail?: string };

export function secretsHttpSuite(label: string, mount: Mount) {
  describe(`${label}: the secrets mount over HTTP`, () => {
    it("a seal answers the version alone, stores owner-only metadata and sends the value to the backend", async (t) => {
      const s = await start(t, mount);
      assert.equal((await s.send("alice", "PUT", REF, J({ label: "db" }))).status, 201);
      const res = await seal(s, "alice", { value: VALUE });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(res.headers.get("etag"), null);
      const body = (await res.json()) as Record<string, unknown>;
      assert.deepEqual(Object.keys(body), ["version"]);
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
      assert.ok(!s.seen.join("\n").includes(VALUE));
    });

    it("ifVersion that does not match is 412 and reaches no backend", async (t) => {
      const s = await start(t, mount);
      assert.equal((await seal(s, "alice", { value: VALUE, ifVersion: "0" })).status, 200);
      s.backend.ops.length = 0;
      const res = await seal(s, "alice", { value: VALUE, ifVersion: "0" });
      assert.equal(res.status, 412);
      assert.equal((await problemOf(res)).restact_code, "precondition-failed");
      assert.deepEqual(s.backend.ops, []);
    });

    it("a PUT naming value is 400, names seal and writes nothing", async (t) => {
      const s = await start(t, mount);
      const res = await s.send("alice", "PUT", REF, J({ value: VALUE }));
      assert.equal(res.status, 400);
      assert.equal((await problemOf(res)).detail, PUT_VALUE_DETAIL);
      assert.deepEqual(s.backend.ops, []);
      assert.equal(await s.m.objects.getObject(REF), undefined);
      assert.ok(!s.seen.join("\n").includes(VALUE));
    });

    it("seal is 404 off the mount and 405 for a GET on it", async (t) => {
      const s = await start(t, mount);
      const off = await seal(s, "alice", { value: VALUE }, "/pets/fido");
      assert.equal(off.status, 404);
      const got = await s.send("alice", "GET", `${REF}:seal?input=x`);
      assert.equal(got.status, 405);
      assert.equal(got.headers.get("allow"), "POST, OPTIONS");
      assert.deepEqual(s.backend.ops, []);
    });

    it("a query parameter is refused by name, never by value", async (t) => {
      const s = await start(t, mount);
      const res = await s.send("alice", "POST", `${REF}:seal?value=${VALUE}`, J({ value: VALUE }));
      assert.equal(res.status, 400);
      assert.equal((await problemOf(res)).detail, 'seal takes no query parameter "value"');
      assert.deepEqual(s.backend.ops, []);
      assert.ok(!s.seen.join("\n").includes(VALUE));
    });

    it("an anonymous caller's query parameter changes nothing: 401", async (t) => {
      const s = await start(t, mount);
      const anon = await s.send(null, "POST", `${REF}:seal?x=1`, J({ value: VALUE }));
      assert.equal(anon.status, 401);
      const owner = await s.send("alice", "POST", `${REF}:seal?x=1`, J({ value: VALUE }));
      assert.equal(owner.status, 400);
      const { errors } = (await owner.json()) as { errors?: { source?: unknown }[] };
      assert.deepEqual(errors?.[0]?.source, { parameter: "x" });
      assert.deepEqual(s.backend.ops, []);
    });

    const refusals: [string, unknown, number][] = [
      ["a client version", { version: "mine" }, 400],
      ["a null version", { version: null }, 400],
      ["a null $policy alone", { $policy: null }, 422],
      ["a broader creating policy", { label: "x", $policy: { read: ["public"] } }, 400],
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

    it("an owner without write is 403 on seal and nothing changes", async (t) => {
      const s = await start(t, mount);
      assert.equal((await seal(s, "alice", { value: VALUE })).status, 200);
      const freeze = { read: ["owner"], write: ["sub:rotator"], delete: ["owner"] };
      assert.ok((await s.send("alice", "PUT", REF, J({ $policy: freeze }))).status < 300);
      const before = (await s.m.objects.getObject(REF))?.members;
      s.backend.ops.length = 0;
      const res = await seal(s, "alice", { value: "rotated" });
      assert.equal(res.status, 403);
      assert.deepEqual(s.backend.ops, []);
      assert.deepEqual((await s.m.objects.getObject(REF))?.members, before);
    });

    it("a creating $policy with read omitted, or empty, is 400 and reaches no backend", async (t) => {
      const s = await start(t, mount);
      for (const policy of [{ write: ["owner"], delete: ["owner"] }, {}]) {
        const res = await s.send("alice", "PUT", REF, J({ label: "x", $policy: policy }));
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
      const res = await seal(s, "alice", { value: VALUE });
      assert.equal(res.status, 503);
      assert.equal((await problemOf(res)).restact_code, "unavailable");
      assert.equal(await s.m.objects.getObject(REF), undefined);
      const all = s.seen.join("\n");
      assert.ok(!all.includes(VALUE) && !all.includes(LEAK));
    });

    it("a rotation changes version and tag; GET never shows the value", async (t) => {
      const s = await start(t, mount);
      const first = await seal(s, "alice", { value: VALUE });
      assert.equal(first.status, 200);
      const v1 = ((await first.json()) as { version: string }).version;
      const tag = (await s.send("alice", "GET", REF)).headers.get("etag");
      const second = await seal(s, "alice", { value: `${VALUE}-2`, ifVersion: v1 });
      assert.equal(second.status, 200);
      const v2 = ((await second.json()) as { version: string }).version;
      assert.notEqual(v1, v2);
      const got = await s.send("alice", "GET", REF);
      assert.notEqual(got.headers.get("etag"), tag);
      assert.deepEqual(await got.json(), { version: v2 });
      assert.deepEqual(
        s.backend.ops.filter((o) => o.op === "delete").map((o) => o.version),
        [v1],
      );
      assert.ok(!s.seen.join("\n").includes(VALUE));
    });

    it("DELETE removes the backend value and then the object", async (t) => {
      const s = await start(t, mount);
      assert.equal((await seal(s, "alice", { value: VALUE })).status, 200);
      assert.equal(s.puts().length, 1, "the value reached the backend");
      assert.equal((await s.send("alice", "DELETE", REF)).status, 204);
      assert.equal(s.backend.kept.size, 0);
      assert.equal(await s.m.objects.getObject(REF), undefined);
    });

    // A non-reader must not tell an existing reference from a free path by the answer to a body the free path refuses.
    it("a non-reader's wide $policy at an existing reference is the free path's 400, not 404", async (t) => {
      const s = await start(t, mount);
      assert.equal((await seal(s, "alice", { value: VALUE })).status, 200);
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

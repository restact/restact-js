// Secrets management (ADR 0030) over a real socket through an adapter. The core's rules have their own tests; what an
// adapter can get wrong is here, through Hono and Express alike. Each case also scans what came back for the value.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { Core, CoreOptions, Principal } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";
import { backendOf, LEAK, OWNER_ONLY, VALUE, VERSION } from "./secrets.helpers.ts";

export const BASE = "/restact";
export type Mount = (core: Core) => Promise<{ origin: string; close(): Promise<void> }>;

const ONE = "/secrets/vault/db";
const KEY = "/@secrets/vault/db";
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
    secrets: { backend },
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
    const res = await fetch(`${srv.origin}${BASE}${path}`, {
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
  return { m, backend, send, seen, origin: srv.origin };
}
const J = (o: unknown) => JSON.stringify(o);
const codeOf = async (res: Response) =>
  ((await res.clone().json()) as { restact_code?: string }).restact_code;

export function secretsHttpSuite(label: string, mount: Mount) {
  describe(`${label}: /secrets over HTTP`, () => {
    it("creates, reads, rotates, lists and deletes a secret, and never shows its value", async (t) => {
      const s = await start(t, mount);
      const made = await s.send("alice", "PUT", ONE, J({ value: VALUE, connectors: ["c/pay"] }));
      assert.equal(made.status, 201, await made.clone().text());
      const first = (await made.json()) as { version: string };
      assert.match(first.version, VERSION);
      assert.deepEqual(first, { version: first.version, connectors: ["c/pay"], verifiers: [] });
      assert.deepEqual((await s.m.objects.getObject(KEY))?.policy, OWNER_ONLY);
      assert.deepEqual([...s.backend.kept.values()], [VALUE]);

      const got = await s.send("alice", "GET", ONE);
      assert.equal(got.status, 200);
      assert.equal(got.headers.get("cache-control"), "no-store");
      assert.equal(got.headers.get("etag"), made.headers.get("etag"));
      assert.deepEqual(await got.json(), first);

      const next = await s.send("alice", "PUT", ONE, J({ value: `${VALUE}-2` }));
      assert.equal(next.status, 200);
      const second = (await next.json()) as { version: string };
      assert.notEqual(second.version, first.version);
      const list = await s.send("alice", "GET", "/secrets?prefix=vault/&pageSize=10");
      assert.deepEqual(await list.json(), { secrets: [{ name: "vault/db", ...second }] });

      assert.equal((await s.send("alice", "DELETE", ONE)).status, 204);
      assert.equal((await s.send("alice", "GET", ONE)).status, 404);
      assert.equal(s.backend.kept.size, 0);
      assert.ok(!s.seen.join("\n").includes(VALUE));
    });

    it("refuses an anonymous write, a stranger, another method, a bad name and a parameter", async (t) => {
      const s = await start(t, mount);
      const good = J({ value: VALUE });
      assert.equal((await s.send("alice", "PUT", ONE, good)).status, 201);
      const ops = s.backend.ops.length;
      for (const [as, method, path, status, code] of [
        [null, "PUT", ONE, 401, "unauthorized"],
        ["bob", "PUT", ONE, 404, "not-found"],
        ["bob", "GET", ONE, 404, "not-found"],
        ["bob", "DELETE", ONE, 404, "not-found"],
        ["alice", "POST", ONE, 405, "method-not-allowed"],
        ["alice", "PUT", "/secrets", 405, "method-not-allowed"],
        ["alice", "PUT", "/secrets/a:b", 400, "invalid-input"],
        ["alice", "PUT", "/secrets/%40x", 400, "invalid-input"],
        ["alice", "PUT", `${ONE}?value=${VALUE}`, 400, "invalid-input"],
      ] as const) {
        const sends = method === "PUT" || method === "POST";
        const res = await s.send(as, method, path, sends ? good : undefined);
        assert.equal(res.status, status, `${method} ${path}`);
        assert.equal(await codeOf(res), code);
      }
      const typed = await s.send("alice", "PUT", ONE, VALUE, "text/plain");
      assert.equal(typed.status, 415);
      assert.equal(s.backend.ops.length, ops);
      assert.ok(!s.seen.join("\n").includes(VALUE));
    });

    it("OPTIONS answers 204 with Allow", async (t) => {
      const s = await start(t, mount);
      const one = await s.send(null, "OPTIONS", ONE);
      assert.deepEqual(
        [one.status, one.headers.get("allow")],
        [204, "GET, HEAD, PUT, DELETE, OPTIONS"],
      );
      const all = await s.send(null, "OPTIONS", "/secrets");
      assert.deepEqual([all.status, all.headers.get("allow")], [204, "GET, HEAD, OPTIONS"]);
    });

    it("a backend that fails is 503, stores nothing, and its text is dropped", async (t) => {
      const s = await start(t, mount);
      s.backend.opts.failPut = true;
      const res = await s.send("alice", "PUT", ONE, J({ value: VALUE }));
      assert.equal(res.status, 503);
      assert.equal(await codeOf(res), "unavailable");
      assert.equal(await s.m.objects.getObject(KEY), undefined);
      const all = s.seen.join("\n");
      assert.ok(!all.includes(VALUE) && !all.includes(LEAK));
    });

    it("without a backend every method is 404 and discovery has no secrets-management", async (t) => {
      const features = async (s: Awaited<ReturnType<typeof start>>) => {
        const res = await fetch(`${s.origin}${BASE}/.well-known/restact`);
        return ((await res.json()) as { service: { features: string[] } }).service.features;
      };
      const off = await start(t, mount, { secrets: undefined });
      for (const m of ["GET", "PUT", "DELETE", "POST"]) {
        const body = m === "PUT" || m === "POST" ? J({ value: VALUE }) : undefined;
        for (const path of ["/secrets", ONE]) {
          const res = await off.send("alice", m, path, body);
          assert.equal(res.status, 404, `${m} ${path}`);
          assert.equal(await codeOf(res), "not-found");
        }
      }
      assert.ok(!(await features(off)).includes("secrets-management"));
      assert.ok((await features(await start(t, mount))).includes("secrets-management"));
    });
  });
}

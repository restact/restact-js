// DELETE ?_cascade=refuse over a real socket, shared by the Hono and Express adapters: the query reaches the core as sent.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { Core, Principal } from "../src/index.ts";
import { createCore, memoryStore } from "../src/index.ts";
import { assertProblem } from "./helpers.ts";

export const BASE = "/restact";
export type Mount = (core: Core) => Promise<{ origin: string; close(): Promise<void> }>;

const who = (sub: string | null): Principal => ({
  sub,
  roles: [],
  groups: [],
  scopes: [],
  claims: new Map(),
});

export async function start(t: TestContext, mount: Mount, objectBinding: "strict" | "implicit") {
  t.mock.method(console, "warn", () => {});
  const m = memoryStore();
  const core = createCore({
    basePath: BASE,
    etagKey: "k".repeat(32),
    objectBinding,
    objects: m.objects,
    verbs: m.verbs,
    runner: {
      preempts: true,
      invoke: () => Promise.resolve({ ok: true as const, value: new Uint8Array() }),
    },
    principal: {
      configured: true,
      identityFields: ["authorization"],
      challenge: 'Bearer realm="restact"',
      authenticate: (req) => Promise.resolve({ principal: who(req.headers.get("x-as")) }),
    },
  });
  const srv = await mount(core);
  t.after(() => srv.close());
  const ask = (method: string, path: string, body?: string, type = "application/json") =>
    fetch(`${srv.origin}${BASE}${path}`, {
      method,
      headers: { "x-as": "alice", ...(body === undefined ? {} : { "content-type": type }) },
      ...(body === undefined ? {} : { body }),
    });
  assert.equal((await ask("PUT", "/act/pets/fido", "{}")).status, 201);
  const up = await ask(
    "POST",
    "/act/modules?verb=pets%2Ffido:feed&kind=action",
    "export default () => 1",
    "text/javascript",
  );
  assert.equal(up.status, 201, await up.text());
  return { ask, m };
}

export function cascadeRefuseSuite(name: string, mount: Mount) {
  describe(`${name}: DELETE ?_cascade=refuse`, () => {
    it("409 with the verb listed and nothing removed, then 204 once the verb is gone", async (t) => {
      const { ask, m } = await start(t, mount, "strict");
      for (const q of ["_cascade=refuse", "%5Fcascade=%72efuse"]) {
        const body = await assertProblem(
          await ask("DELETE", `/act/pets/fido?${q}`),
          409,
          "object-binding",
        );
        assert.deepEqual(body.restact_blocking_verbs, ["pets/fido:feed"]);
      }
      assert.ok(await m.objects.getObject("/pets/fido"));
      assert.ok(await m.verbs.get("pets/fido", "feed"));
      assert.equal((await ask("DELETE", "/act/pets/fido:feed/code")).status, 204);
      assert.equal((await ask("DELETE", "/act/pets/fido?_cascade=refuse")).status, 204);
      assert.equal(await m.objects.getObject("/pets/fido"), undefined);
    });

    it("400 for another value, two different ones, and another request", async (t) => {
      const { ask, m } = await start(t, mount, "strict");
      for (const [method, path] of [
        ["DELETE", "/act/pets/fido?_cascade=no"],
        ["DELETE", "/act/pets/fido?_cascade=refuse&_cascade=no"],
        ["GET", "/act/pets/fido?_cascade=refuse"],
        ["DELETE", "/act/pets/fido:feed/code?_cascade=refuse"],
      ] as const)
        await assertProblem(await ask(method, path), 400, "invalid-input");
      assert.ok(await m.objects.getObject("/pets/fido"));
      assert.ok(await m.verbs.get("pets/fido", "feed"));
    });

    it("implicit binding: 204, the verb stays, and the token is advertised under both bindings", async (t) => {
      const { ask, m } = await start(t, mount, "implicit");
      assert.equal((await ask("DELETE", "/act/pets/fido?_cascade=refuse")).status, 204);
      assert.ok(await m.verbs.get("pets/fido", "feed"));
      const strict = await start(t, mount, "strict");
      for (const s of [ask, strict.ask]) {
        const doc = (await (await s("GET", "/.well-known/restact")).json()) as {
          service: { features: string[] };
        };
        assert.ok(doc.service.features.includes("delete-refuse-cascade"));
      }
    });
  });
}

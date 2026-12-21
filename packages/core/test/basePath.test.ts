import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import { routeOf } from "./deploy.helpers.ts";
import { ANON, ensureAnchor, fakeProvider, makeCore } from "./helpers.ts";

// One table-driven file at both mounts, in place of parametrizing every suite (Nathan, 2026-11-16, #26).
const alice = { ...ANON, sub: "alice" };

function mounted(basePath: string) {
  const m = memoryStore();
  const core = makeCore({
    basePath,
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: fakeProvider(() => ({ principal: alice })),
  });
  const call = (method: string, path: string, init: RequestInit = {}) =>
    core.fetch(
      new Request(`http://localhost${basePath}${path}`, { method, ...init }),
      {},
      `${basePath}${path}`,
    );
  return { m, call };
}

const put = async (call: ReturnType<typeof mounted>["call"], route: string) => {
  await ensureAnchor((path, init) => call(init?.method ?? "GET", path, init), route);
  return call("POST", `/act/modules?verb=${encodeURIComponent(route)}&kind=action`, {
    headers: { "content-type": "text/javascript" },
    body: "export default () => 1",
  });
};

for (const basePath of ["", "/restact"]) {
  describe(`base path ${JSON.stringify(basePath)}`, () => {
    it("serves discovery at <base>/.well-known/restact", async () => {
      const res = await mounted(basePath).call("GET", "/.well-known/restact");
      assert.equal(res.status, 200);
    });

    it("an inherited property read names the ancestor in Content-Location, with the base", async () => {
      const { call } = mounted(basePath);
      assert.equal((await put(call, "a:v")).status, 201);
      const res = await call("GET", "/act/a/b:v/code");
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-location"), `${basePath}/act/a:v/code`);
    });

    it("discovery routes and store paths never carry the base", async () => {
      const { m, call } = mounted(basePath);
      assert.equal((await put(call, "animals/dogs/fido:noise")).status, 201);
      const wrote = await call("PUT", "/act/pets/fido", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ n: 1 }),
      });
      assert.equal(wrote.status, 201);

      const doc = (await (await call("GET", "/.well-known/restact")).json()) as {
        verbs: Parameters<typeof routeOf>[0][];
      };
      assert.deepEqual(doc.verbs.map(routeOf), ["animals/dogs/fido:noise"]);

      const held = (await m.verbs.list()).items;
      assert.deepEqual(
        held.map((h) => `${h.pattern}:${h.name}`),
        ["animals/dogs/fido:noise"],
      );
      // The object was reached by its path under /act, so the store sees exactly that path.
      assert.ok(
        await m.objects.getObject("/pets/fido"),
        "stored under /pets/fido, no base and no /act",
      );
    });
  });
}

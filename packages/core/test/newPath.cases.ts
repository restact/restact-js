// The stores can contain old keys. Only the core knows whether a request would create one.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, VerbStore } from "../src/index.ts";
import { rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { deploy, entryFor, putCode, putPolicy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

type Stores = { objects: ObjectStore; verbs: VerbStore };
const name = "private\u200bname";
const path = `/${name}`;
const route = `${name}:run`;
const alice = { as: "alice" };

export async function invalidPath(res: Response, status = 400) {
  const body = await assertProblem(res, status, "invalid-input");
  assert.match(String(body.detail), /blank character/);
  assert.doesNotMatch(JSON.stringify(body), /private|\u200b/);
  return body;
}

export function newPathCases(label: string, make: () => Stores | Promise<Stores>) {
  describe(`${label}: characters of a new path`, () => {
    const setup = async () => {
      const s = await make();
      const r = rig({ objects: () => s.objects, verbs: () => s.verbs, noAnchors: true });
      return { ...r, inner: s.objects, innerVerbs: s.verbs };
    };

    it("gives a denied non-reader the free path's answer and keeps the owner's access", async () => {
      const r = await setup();
      const write = (as: string) => r.call("PUT", path, { as, body: { n: 2 } });
      const free = await write("bob");
      await invalidPath(free.clone());
      assert.equal(await r.inner.getObject(path), undefined);
      await seed(r.inner, path, {
        policy: { read: ["owner"], write: ["owner"], delete: ["owner"] },
      });
      assert.deepEqual(await snapshot(await write("bob")), await snapshot(free));
      assert.equal((await r.call("GET", path, alice)).status, 200);
      assert.equal((await write("alice")).status, 200);
      assert.equal((await r.inner.getObject(path))?.members.n, 2);
      assert.equal((await r.call("DELETE", path, alice)).status, 204);
      for (const method of ["GET", "DELETE"])
        await assertProblem(await r.call(method, path, alice), 404, "not-found");
      await invalidPath(await write("alice"));
    });

    it("lists, reads, manages and deletes a legacy verb but accepts no new code", async () => {
      const r = await setup();
      await seed(r.inner, path);
      await putRaw(r, route);
      const before = await r.innerVerbs.get(name, "run");
      await invalidPath(await deploy(r, route, alice));
      await invalidPath(await putCode(r, `/${route}`, alice));
      assert.deepEqual(await r.innerVerbs.get(name, "run"), before);
      assert.ok(await entryFor(r, route, "alice"));
      assert.equal((await r.call("GET", `/${route}/code`, alice)).status, 200);
      assert.equal((await putPolicy(r, `/${route}`, { execute: "owner" })).status, 200);
      assert.equal((await r.call("DELETE", `/${route}/code`, alice)).status, 204);
      await invalidPath(await deploy(r, route, alice));
      assert.equal(await r.innerVerbs.get(name, "run"), undefined);
    });
  });
}

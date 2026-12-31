// DELETE <object>?_cascade=refuse on one store (Objects draft, "Object Binding"): the decision and the delete are one
// step, and the request never removes a verb. Run on the memory store here and on each SQL store in store-sql.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, VerbStore } from "../src/index.ts";
import { type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";

type Stores = { objects: ObjectStore; verbs: VerbStore };

export const REFUSE = "?_cascade=refuse";
export const refuse = (r: Rig, path = "/pets/fido", as: string | null = "alice", headers = {}) =>
  r.call("DELETE", path + REFUSE, { as, headers });

// The 409, whole: its code, the listed paths in any order, and a detail that names the parameter and says a repeat
// won't help.
export async function assertRefused(res: Response, verbs: string[]) {
  const body = await assertProblem(res, 409, "object-binding");
  assert.deepEqual([...(body.restact_blocking_verbs as string[])].sort(), [...verbs].sort());
  assert.match(String(body.detail), /_cascade=refuse/);
  assert.match(String(body.detail), /again/);
}

// Some members of a verb store replaced; everything else, `anchors` included, is the store's own.
function withMembers(verbs: VerbStore, members: Partial<VerbStore>): VerbStore {
  return new Proxy(verbs, {
    get(t, k) {
      if (Object.hasOwn(members, k)) return members[k as keyof VerbStore];
      const v = Reflect.get(t, k, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

export function cascadeRefuseCases(label: string, make: () => Stores | Promise<Stores>) {
  const open = async (members: (s: Stores) => Partial<VerbStore> = () => ({})) => {
    const s = await make();
    await seed(s.objects, "/pets/fido");
    const r = rig({
      objects: () => s.objects,
      verbs: () => withMembers(s.verbs, members(s)),
      noAnchors: true,
    });
    const has = async (route: string) => {
      const [pattern, name] = route.split(":") as [string, string];
      return (await s.verbs.get(pattern, name)) !== undefined;
    };
    const exists = async (path = "/pets/fido") => (await s.objects.getObject(path)) !== undefined;
    return { s, r, has, exists };
  };
  const up = async (r: Rig, route: string) =>
    assert.equal((await deploy(r, route, { as: "alice" })).status, 201, `deploying ${route}`);

  describe(`${label}: DELETE ?_cascade=refuse`, () => {
    it("lists every anchored verb and removes nothing; without the verbs the object goes", async () => {
      const { r, has, exists } = await open();
      await up(r, "pets/fido:feed");
      await up(r, "pets/fido/{id}:walk");
      await assertRefused(await refuse(r), ["pets/fido:feed", "pets/fido/{id}:walk"]);
      assert.ok(await exists());
      for (const v of ["pets/fido:feed", "pets/fido/{id}:walk"]) {
        assert.ok(await has(v), `${v} stays`);
        assert.equal((await r.call("DELETE", `/${v}/code`, { as: "alice" })).status, 204);
      }
      assert.equal((await refuse(r)).status, 204);
      assert.equal(await exists(), false);
    });

    it("an inherited verb belongs to its ancestor: it blocks that object's DELETE and not this one's", async () => {
      const { s, r, has, exists } = await open();
      await seed(s.objects, "/pets");
      await up(r, "pets/{id}:walk");
      assert.equal((await refuse(r)).status, 204);
      assert.equal(await exists(), false);
      assert.ok(await has("pets/{id}:walk"));
      await assertRefused(await refuse(r, "/pets"), ["pets/{id}:walk"]);
      assert.ok(await exists("/pets"));
    });

    it("a verb deployed after the DELETE read the verbs is refused by name, and stays", async () => {
      let listed = 0;
      const ref: { r?: Rig } = {};
      const { r, has, exists } = await open((s) => ({
        anchored: async (...a) => {
          const page = await (s.verbs.anchored as NonNullable<VerbStore["anchored"]>)(...a);
          if (listed++ === 0) {
            assert.deepEqual(page.items, [], "the first listing has no verb");
            await up(ref.r as Rig, "pets/fido:late");
          }
          return page;
        },
      }));
      ref.r = r;
      await assertRefused(await refuse(r), ["pets/fido:late"]);
      assert.equal(listed, 2, "listed again after the lost delete");
      assert.ok(await exists());
      assert.ok(await has("pets/fido:late"));
    });

    // Both have read the same object version when either writes, so only the store can order them.
    it("a deploy and a DELETE at the same moment: the verb is refused, or the deploy finds no object", async () => {
      for (let n = 0; n < 8; n++) {
        let arrived = 0;
        let release = () => {};
        const both = new Promise<void>((go) => {
          release = go;
        });
        const meet = async () => {
          if (++arrived === 2) release();
          if (arrived <= 2) await both;
        };
        const { r, has, exists } = await open((s) => ({
          anchored: async (...a) => {
            const page = await (s.verbs.anchored as NonNullable<VerbStore["anchored"]>)(...a);
            await meet();
            return page;
          },
          putBound: async (...a) => {
            await meet();
            return (s.verbs.putBound as NonNullable<VerbStore["putBound"]>)(...a);
          },
        }));
        const [gone, made] = await Promise.all([
          refuse(r),
          deploy(r, "pets/fido:late", { as: "alice" }),
        ]);
        assert.ok(arrived >= 2, "both reached the store");
        if (gone.status === 204) {
          await assertProblem(made, 409, "object-binding");
          assert.equal(await exists(), false);
          assert.equal(await has("pets/fido:late"), false, "no verb on an absent object");
        } else {
          await assertRefused(gone, ["pets/fido:late"]);
          assert.equal(made.status, 201);
          assert.ok(await exists());
          assert.ok(await has("pets/fido:late"));
        }
      }
    });

    // A host or a core under implicit binding can store a verb without moving the object's version.
    it("a verb stored past the version check is not removed", async () => {
      const { r, has, exists } = await open((s) => ({
        anchored: async (...a) => {
          const page = await (s.verbs.anchored as NonNullable<VerbStore["anchored"]>)(...a);
          await s.verbs.put?.(
            {
              pattern: "pets/fido",
              name: "planted",
              declarations: { kind: "action" },
              owner: "alice",
              lang: "text/javascript",
              code: new TextEncoder().encode("export default () => 1"),
            },
            null,
          );
          return page;
        },
      }));
      assert.equal((await refuse(r)).status, 204);
      assert.equal(await exists(), false);
      assert.ok(await has("pets/fido:planted"));
    });
  });
}

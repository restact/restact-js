// A verb's delete on one SQL store: the object goes and no verb does, a delete after a set leaves nothing, strict
// binding refuses the delete of an anchoring object, and a delete that loses a race to another writer is decided again.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, VerbStore } from "@restact/core";
import { seed } from "../../core/test/dataPlane.helpers.ts";
import { deploy } from "../../core/test/deploy.helpers.ts";
import { assertProblem } from "../../core/test/helpers.ts";
import { type Obj, objectRig, refusal, run, text } from "../../core/test/object.helpers.ts";

type Stores = { objects: ObjectStore; verbs: VerbStore };
type Race = (inner: ObjectStore, path: string, call: number) => Promise<void>;

export function verbDeleteCases(label: string, make: () => Stores | Promise<Stores>) {
  // `race` runs before each conditional delete the store is asked for, to move the object under it.
  const open = async (race?: Race) => {
    const s = await make();
    const deletes: string[] = [];
    const objects: ObjectStore = new Proxy(s.objects, {
      get(t, k) {
        const v = Reflect.get(t, k, t);
        if (k !== "deleteObject") return typeof v === "function" ? v.bind(t) : v;
        return async (path: string, version: string) => {
          deletes.push(path);
          await race?.(t, path, deletes.length);
          return t.deleteObject?.(path, version);
        };
      },
    });
    await seed(s.objects, "/pets");
    await seed(s.objects, "/pets/rex", { members: { n: 1 } });
    await seed(s.objects, "/pets/fido");
    const r = objectRig({ objects: () => objects, verbs: () => s.verbs, objectBinding: "strict" });
    const up = async (route: string) =>
      assert.equal((await deploy(r, route, { as: "alice" })).status, 201, `deploying ${route}`);
    const has = async (p: string) => (await s.objects.getObject(p)) !== undefined;
    const verbAt = async (route: string) => {
      const [pattern, name] = route.split(":") as [string, string];
      return (await s.verbs.get(pattern, name)) !== undefined;
    };
    return { r, up, has, verbAt, deletes, inner: s.objects };
  };
  // Another writer's change: the version the core read is now stale, and the store itself must refuse it.
  const touch: Race = async (inner, path, n) => {
    const o = await inner.getObject(path);
    assert.ok(o);
    const { version, ...rest } = o;
    await inner.putObject?.(path, { ...rest, members: { ...rest.members, raced: n } }, version);
  };

  // A stub verb that names what the import lacks, so that a red shows it and not a bare 500.
  const lacking = (o: Obj) =>
    !("delete" in o && "deleteAt" in o) ? "no delete import" : undefined;

  describe(`${label}: a verb deletes an object`, () => {
    it("delete removes a record under a pattern anchor and leaves the verb", async () => {
      const { r, up, has, verbAt, deletes } = await open();
      await up("pets/{id}:rm");
      r.use(async (o) => {
        const missing = lacking(o);
        if (missing) return missing;
        await o.delete?.();
        return "done";
      });
      const res = await run(r, "pets/rex:rm");
      assert.deepEqual([res.status, res.out], [200, "done"]);
      assert.equal(await has("/pets/rex"), false);
      assert.ok(await verbAt("pets/{id}:rm"));
      assert.deepEqual(deletes, ["/pets/rex"], "the store's conditional delete was used");
    });

    it("a delete after a set leaves no object, for the bound path and for one that held none", async () => {
      const { r, up, has } = await open();
      await up("pets/{id}:rm");
      r.use(async (o) => {
        const missing = lacking(o);
        if (missing) return missing;
        await o.set?.("n", text("2"));
        await o.delete?.();
        return (await o.get?.("n")) === undefined ? "absent" : "present";
      });
      for (const path of ["pets/rex", "pets/new"]) {
        const res = await run(r, `${path}:rm`);
        assert.deepEqual([res.status, res.out], [200, "absent"], path);
        assert.equal(await has(`/${path}`), false, path);
      }
    });

    it("strict binding refuses the delete of an anchoring object, and object and verb stay", async () => {
      const { r, up, has, verbAt, deletes } = await open();
      await up("pets/fido:feed");
      await up("pets:rm");
      const seen: { code: string; message: string }[] = [];
      r.use(async (o) => {
        seen.push(await refusal(() => o.deleteAt?.("pets/fido")));
        return "done";
      });
      assert.equal((await run(r, "pets:rm")).status, 200);
      assert.equal(seen[0]?.code, "object-binding");
      assert.doesNotMatch(String(seen[0]?.message), /feed/);
      assert.ok(await has("/pets/fido"));
      assert.ok(await verbAt("pets/fido:feed"));
      assert.deepEqual(deletes, []);
    });

    for (const [what, target, call] of [
      ["delete, decided at the commit", "/pets/rex", (o: Obj) => o.delete?.()],
      ["deleteAt, decided at the call", "/pets/fido", (o: Obj) => o.deleteAt?.("pets/fido")],
    ] as const) {
      it(`${what}: one lost race is retried on a fresh read`, async () => {
        const { r, up, has, deletes } = await open(async (inner, p, n) => {
          if (n === 1) await touch(inner, p, n);
        });
        await up("pets/{id}:rm");
        r.use(async (o) => {
          const missing = lacking(o);
          if (missing) return missing;
          await call(o);
          return "done";
        });
        const res = await run(r, "pets/rex:rm");
        assert.deepEqual([res.status, res.out], [200, "done"]);
        assert.equal(await has(target), false);
        assert.deepEqual(deletes, [target, target]);
      });

      it(`${what}: a race lost every time is 409 conflict, and the object stays`, async () => {
        const { r, up, has, deletes } = await open(touch);
        await up("pets/{id}:rm");
        r.use(async (o) => {
          const missing = lacking(o);
          if (missing) return missing;
          await call(o);
          return "done";
        });
        const res = await run(r, "pets/rex:rm");
        assert.notEqual(res.out, "no delete import");
        await assertProblem(res.res, 409, "conflict");
        assert.ok(await has(target));
        assert.ok(deletes.length > 1, `retried: ${deletes.length}`);
      });
    }
  });

  describe(`${label}: an object gone or hidden at a held delete's commit`, () => {
    const gone = async (inner: ObjectStore, path: string) => {
      const o = await inner.getObject(path);
      assert.ok(o);
      await inner.deleteObject?.(path, o.version);
    };
    const hide = async (inner: ObjectStore, path: string) => {
      const o = await inner.getObject(path);
      assert.ok(o);
      const { version, ...rest } = o;
      const policy = { read: ["owner"], write: ["owner"], delete: ["owner"] };
      await inner.putObject?.(path, { ...rest, owner: "carol", policy }, version);
    };
    for (const [when, atCommit] of [
      ["during the verb", false],
      ["at the store's conditional delete", true],
    ] as const) {
      it(`changed ${when}: the same 409 conflict for both`, async () => {
        const answers = [];
        for (const change of [gone, hide]) {
          const { r, up, deletes, inner } = await open(
            atCommit
              ? async (i, p, n) => {
                  if (n === 1) await change(i, p);
                }
              : undefined,
          );
          await up("pets/{id}:rm");
          r.use(async (o) => {
            await o.delete?.();
            if (!atCommit) await change(inner, "/pets/rex");
            return "done";
          });
          const { res } = await run(r, "pets/rex:rm");
          assert.equal(deletes.length, atCommit ? 1 : 0);
          await assertProblem(res.clone(), 409, "conflict");
          answers.push(await res.text());
        }
        assert.equal(answers[0], answers[1]);
      });
    }

    it("two calls that each delete the same object: exactly one succeeds", async () => {
      const { r, up, has } = await open();
      await up("pets/{id}:rm");
      let held = 0;
      let release = () => {};
      const both = new Promise<void>((done) => {
        release = done;
      });
      r.use(async (o) => {
        await o.delete?.();
        if (++held === 2) release();
        await both;
        return "done";
      });
      const answers = await Promise.all([run(r, "pets/rex:rm"), run(r, "pets/rex:rm")]);
      assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
      assert.equal(await has("/pets/rex"), false);
    });
  });
}

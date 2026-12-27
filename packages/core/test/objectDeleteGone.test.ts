// A held delete of a stored object is decided again at the commit. No object stored there by then, or one the caller may
// neither read nor delete, is 409 conflict, and the two answer alike.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import { act, type Ctx, enc, nrig } from "./native.helpers.ts";
import { composeFrom } from "./nativeCompose.helpers.ts";
import { json, type ORig, objectRig, refusal, run, seed } from "./object.helpers.ts";
import {
  count,
  del,
  delAt,
  drop,
  exists,
  HIDDEN,
  losingDelete,
  members,
  OPEN,
  replace,
  STORES,
  seen,
} from "./objectDelete.helpers.ts";
import { PUBLIC, pipeRig, ready, send } from "./webhookPipeline.helpers.ts";

type Change = (i: ObjectStore, path: string) => void;
const GONE: Change = drop;
const HIDE: Change = (i, path) => replace(i, path, { policy: HIDDEN });
const CHANGES = [GONE, HIDE];

// Carol's object, which anyone may delete until it is changed.
const theirs = { owner: "carol", policy: OPEN, members: { n: 1 } };

// The whole answers for a gone object and a hidden one, checked to be one 409 conflict that carries no output.
const oneConflict = async (of: (change: Change) => Promise<Response>) => {
  const answers = [];
  for (const change of CHANGES) {
    const res = await of(change);
    await assertProblem(res.clone(), 409, "conflict");
    const a = await seen(res);
    assert.ok(!a.body.includes("secret-"), "the output is dropped");
    answers.push(a);
  }
  assert.deepEqual(answers[0], answers[1]);
};

const httpVerb = async (r: ORig, route: string) => {
  const d = await deploy(r, route, { as: "alice", query: "http=true&exec=public" });
  assert.equal(d.status, 201, await d.clone().text());
};

for (const [store, wrap] of STORES) {
  describe(`delete() of the bound object, gone or hidden at the commit (${store})`, () => {
    it("is one conflict", async () => {
      await oneConflict(async (change) => {
        const r = objectRig({ objects: wrap });
        await seed(r.inner, "/a/b", theirs);
        r.use(async (o) => {
          const c = await del(o);
          change(r.inner, "/a/b");
          return `secret-${c}`;
        });
        await put(r, "a/b:v", { query: "exec=public" });
        return r.call("POST", "/a/b:v", { as: "bob", body: "x" });
      });
    });

    it("is one conflict when it changes only after a lost race inside the commit", async () => {
      await oneConflict(async (change) => {
        let lost = 0;
        const r = objectRig({
          objects: (i) =>
            wrap(
              losingDelete(1, (inner) => {
                lost++;
                change(inner, "/a/b");
              })(i),
            ),
        });
        await seed(r.inner, "/a/b", theirs);
        r.use(async (o) => `secret-${await del(o)}`);
        await put(r, "a/b:v", { query: "exec=public" });
        const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
        assert.equal(lost, 1, "the intercept fired");
        return res;
      });
    });

    // Both calls hold the delete before either commits.
    it("two calls that each delete the same object: exactly one succeeds", async () => {
      const r = objectRig({ objects: wrap });
      await seed(r.inner, "/a/b", theirs);
      const codes: string[] = [];
      let release = () => {};
      const both = new Promise<void>((done) => {
        release = done;
      });
      r.use(async (o) => {
        codes.push(await del(o));
        if (codes.length === 2) release();
        await both;
        return "done";
      });
      await put(r, "a/b:v", { query: "exec=public" });
      const answers = await Promise.all([run(r, "a/b:v", "bob"), run(r, "a/b:v", "alice")]);
      assert.deepEqual(codes, ["ok", "ok"]);
      assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
      const loser = answers.find((a) => a.status === 409);
      await assertProblem(loser?.res as Response, 409, "conflict");
      assert.equal(await exists(r, "/a/b"), false);
    });
  });
}

describe("a held deleteAt in an HTTP frame", () => {
  for (const [when, lostRace] of [
    ["during the verb", false],
    ["after a lost race inside the commit", true],
  ] as const) {
    it(`gone or hidden ${when}: one conflict, the earlier commits stay and the later are not attempted`, async () => {
      await oneConflict(async (change) => {
        let lost = 0;
        const r = objectRig({
          http: true,
          ...(lostRace
            ? {
                objects: losingDelete(1, (inner) => {
                  lost++;
                  change(inner, "/x/2");
                }),
              }
            : {}),
        });
        for (const p of ["/x/1", "/x/2", "/x/3"]) await seed(r.inner, p, theirs);
        let codes: unknown;
        r.use(async (o) => {
          codes = [
            (await refusal(() => o.setAt?.("x/1", "n", json("2")))).code,
            await delAt(o, "x/2"),
            (await refusal(() => o.setAt?.("x/3", "n", json("2")))).code,
          ];
          if (!lostRace) change(r.inner, "/x/2");
          return "secret-";
        });
        await httpVerb(r, "z:h");
        const res = await r.call("POST", "/z:h", { as: "bob", body: "x" });
        assert.deepEqual(codes, ["ok", "ok", "ok"]);
        assert.equal(lost, lostRace ? 1 : 0);
        assert.deepEqual(await members(r, "/x/1"), { n: 2 });
        assert.deepEqual(await members(r, "/x/3"), { n: 1 });
        return res;
      });
    });
  }
});

describe("what the commit does not refuse", () => {
  it("a caller who may delete but no longer read still deletes", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", theirs);
    r.use(async (o) => {
      const c = await del(o);
      replace(r.inner, "/a/b", { policy: { ...HIDDEN, delete: ["public"] } });
      return c;
    });
    await put(r, "a/b:v", { query: "exec=public" });
    assert.deepEqual([(await run(r, "a/b:v", "bob")).out, await exists(r, "/a/b")], ["ok", false]);
  });

  it("a delete that only dropped sets of a free path is no refusal, though a hidden object is there by then", async () => {
    const r = objectRig();
    let codes: unknown;
    r.use(async (o) => {
      codes = [(await refusal(() => o.set?.("n", json("2")))).code, await del(o)];
      await seed(r.inner, "/a/b", { owner: "carol", policy: HIDDEN, members: { theirs: 1 } });
      return "done";
    });
    await put(r, "a/b:v", { query: "exec=public" });
    assert.equal((await run(r, "a/b:v", "bob")).status, 200);
    assert.deepEqual(codes, ["ok", "ok"]);
    assert.equal(count(r, "deleteObject"), 0);
    assert.deepEqual(await members(r, "/a/b"), { theirs: 1 });
  });
});

describe("a native verb's held delete", () => {
  it("gone or hidden at the commit is one conflict", async () => {
    await oneConflict(async (change) => {
      const entry = act("a/b:w", async (c: Ctx) => {
        await c.objects.delete();
        change(r.inner, "/a/b");
        return enc("secret-");
      });
      const r = nrig([entry], { objectBinding: "implicit", noAnchors: true });
      await seed(r.inner, "/a/b", theirs);
      return r.call("POST", "/a/b:w", { as: "bob", body: "x" });
    });
  });
});

describe("a composed child whose held delete is refused at its return", () => {
  it("the parent sees one conflict for gone and hidden, and no output", async () => {
    const got: unknown[] = [];
    for (const change of CHANGES) {
      const r = objectRig();
      await seed(r.inner, "/c/d", theirs);
      let childCode: unknown;
      r.use(async (o, c) => {
        if (c.source === "child") {
          childCode = await del(o);
          change(r.inner, "/c/d");
          return "secret-";
        }
        try {
          const out = await composeFrom(c, "c/d:v");
          got.push({ out: new TextDecoder().decode(out) });
        } catch (e) {
          const { code, message } = e as { code: string; message: string };
          got.push({ code, message });
        }
        return "p";
      });
      await put(r, "c/d:v", { src: "child", query: "exec=public" });
      await put(r, "a/b:v", { src: "parent", query: "exec=public&calls=c%2Fd%3Av" });
      assert.equal((await run(r, "a/b:v", "bob")).status, 200);
      assert.equal(childCode, "ok");
    }
    assert.equal((got[0] as { code?: string }).code, "conflict", JSON.stringify(got));
    assert.deepEqual(got[0], got[1]);
  });
});

describe("a webhook delivery whose held delete is refused at the commit", () => {
  it("is one conflict for gone and hidden, writes nothing and releases the claim", async () => {
    await oneConflict(async (change) => {
      let writes = 0;
      const r = pipeRig({
        configured: false,
        objects: (i) => ({
          ...i,
          deleteObject: (p, v) => {
            writes++;
            return i.deleteObject?.(p, v) ?? false;
          },
        }),
      });
      // The hook is anonymous, so the object it deletes admits everyone.
      await ready(r, { policy: { ...PUBLIC, delete: ["public"] } });
      r.run((o) => {
        o.delete?.();
        change(r.inner, "/a/b");
        return "secret-";
      });
      // one instant for both deliveries, so nothing but the change differs
      const res = await send(r, { t: Math.floor(Date.now() / 1000) });
      await r.rec.until(
        () => r.rec.accepts.length + r.rec.releases.length >= 1,
        1500,
        "the finish",
      );
      assert.deepEqual([r.rec.accepts.length, r.rec.releases.length, writes], [0, 1, 0]);
      return res;
    });
  });
});

// #703: a verb's delete under strict binding. After the authority decision, any verb anchored at the object refuses it
// with object-binding, whoever owns the verb, and the store is asked for nothing that could remove a verb.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbStore } from "../src/index.ts";
import { FAILS, lateDeploy, over, verbIds } from "./cascade.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putPublic, putRaw } from "./invoke.helpers.ts";
import { enc, fn } from "./native.helpers.ts";
import { json, type Obj, type ORig, objectRig, refusal, run, seed } from "./object.helpers.ts";
import { count, del, delAt, exists, HIDDEN, SHOWN, seen } from "./objectDelete.helpers.ts";

const strict = (o: Parameters<typeof objectRig>[0] = {}) =>
  objectRig({ objectBinding: "strict", ...o });
const owned = (r: ORig, ...paths: string[]) =>
  Promise.all(paths.map((p) => seed(r.inner, p, { owner: "alice", members: {} })));
// The verb store was asked for nothing that removes a verb.
const noVerbRemoval = (r: ORig) =>
  assert.equal(r.verbs.calls.filter((c) => c === "delete" || c === "deleteBound").length, 0);
const listed = (r: ORig) => r.verbs.calls.filter((c) => c === "anchored").length;

describe("a verb anchored at the object refuses its delete", () => {
  it("the running verb at the literal route: object-binding, object and verb left", async () => {
    const r = strict();
    await owned(r, "/x/y");
    r.use((o) => del(o));
    await put(r, "x/y:v");
    r.verbs.calls.length = 0;
    const res = await run(r, "x/y:v");
    assert.deepEqual([res.status, res.out], [200, "object-binding"]);
    assert.ok(listed(r) >= 1, "the anchored listing was read");
    assert.equal(await exists(r, "/x/y"), true);
    assert.deepEqual(await verbIds(r), ["x/y:v"]);
    noVerbRemoval(r);
  });

  it("a verb whose pattern is anchored there: object-binding", async () => {
    const r = strict();
    await owned(r, "/z", "/notes");
    r.use((o) => delAt(o, "notes"));
    await put(r, "z:v");
    await put(r, "notes/{id}:archive");
    assert.equal((await run(r, "z:v")).out, "object-binding");
    assert.equal(await exists(r, "/notes"), true);
    noVerbRemoval(r);
  });

  it("another owner's verb gives the same answer as the caller's own, and no verb is named", async () => {
    const answers = async (owner: string, caught: boolean) => {
      const r = strict();
      await owned(r, "/z", "/x/y");
      r.use((o) => (caught ? refusal(() => o.deleteAt?.("x/y")) : o.deleteAt?.("x/y")));
      await put(r, "z:v");
      await putRaw(r, "x/y:secretverb", { owner });
      const res = await seen(await r.call("POST", "/z:v", { as: "alice", body: "x" }));
      assert.equal(await exists(r, "/x/y"), true);
      assert.ok(!res.body.includes("secretverb"), res.body);
      assert.ok(!res.body.includes("restact_blocking_verbs"), res.body);
      return res;
    };
    for (const caught of [true, false]) {
      const bob = await answers("bob", caught);
      assert.equal(bob.status, caught ? 200 : 409);
      assert.ok(bob.body.includes("object-binding"), bob.body);
      assert.deepEqual(await answers("alice", caught), bob);
    }
  });

  it("a native verb anchored there: object-binding", async () => {
    const r = strict({ nativeVerbs: [fn("x/y:builtin", () => enc("n"))] });
    await owned(r, "/z", "/x/y");
    r.use((o) => delAt(o, "x/y"));
    await put(r, "z:v");
    assert.equal((await run(r, "z:v")).out, "object-binding");
    assert.equal(await exists(r, "/x/y"), true);
  });

  it("a record under a pattern has no anchored verb and is deleted, the pattern verb left", async () => {
    const r = strict();
    await owned(r, "/notes", "/notes/42");
    r.use((o) => del(o));
    await put(r, "notes/{id}:archive");
    assert.equal((await run(r, "notes/42:archive")).out, "ok");
    assert.equal(await exists(r, "/notes/42"), false);
    assert.deepEqual(await verbIds(r), ["notes/{id}:archive"]);
    noVerbRemoval(r);
  });

  it("authority comes first: a caller without delete learns nothing of the anchored verb", async () => {
    for (const [policy, want] of [
      [SHOWN, "forbidden"],
      [HIDDEN, "not-found"],
    ] as const) {
      const r = strict();
      await owned(r, "/z");
      await seed(r.inner, "/x/y", { owner: "carol", policy });
      r.use((o) => delAt(o, "x/y"));
      await put(r, "z:v");
      await putRaw(r, "x/y:other", { owner: "carol" });
      r.verbs.calls.length = 0;
      assert.equal((await run(r, "z:v")).out, want);
      assert.equal(listed(r), 0, "no listing for a refused caller");
    }
  });

  for (const [what, anchored] of [
    ["throws", FAILS.throws],
    ["rejects", FAILS.rejects],
    ["is malformed", () => ({ items: [{ pattern: "x/y", name: "odd", owner: 7 }] })],
    ["is no page", () => null],
  ] as const) {
    it(`an anchored listing that ${what} is unavailable and nothing is deleted`, async () => {
      let asked = 0;
      const r = strict({
        verbs: (i) =>
          over<VerbStore>(i, {
            anchored: () => {
              asked++;
              return anchored();
            },
          }),
      });
      await owned(r, "/z", "/x/y");
      r.use((o) => delAt(o, "x/y"));
      await put(r, "z:v");
      assert.equal((await run(r, "z:v")).out, "unavailable");
      assert.ok(asked >= 1);
      assert.equal(await exists(r, "/x/y"), true);
      assert.equal(count(r, "deleteObject"), 0);
    });
  }

  // An empty page is not the end of the listing while it names a next one.
  for (const [what, second, want] of [
    ["holds a verb", undefined, "object-binding"],
    ["fails", FAILS.throws, "unavailable"],
    ["is malformed", () => null, "unavailable"],
  ] as const) {
    it(`an empty first page followed by one that ${what} is ${want} and nothing is deleted`, async () => {
      const asked: unknown[] = [];
      const r = strict({
        verbs: (i) =>
          over<VerbStore>(i, {
            anchored: (real: VerbStore, form: never, cursor: never, o: never) => {
              asked.push(cursor);
              if (cursor === undefined) return { items: [], next: "c1" };
              return second ? second() : real.anchored?.(form, undefined, o);
            },
          }),
      });
      await owned(r, "/z", "/x/y");
      r.use((o) => delAt(o, "x/y"));
      await put(r, "z:v");
      await putRaw(r, "x/y:held", { owner: "bob" });
      assert.equal((await run(r, "z:v")).out, want);
      assert.deepEqual(asked, [undefined, "c1"]);
      assert.equal(await exists(r, "/x/y"), true);
      assert.equal(count(r, "deleteObject"), 0);
    });
  }

  it("under implicit binding there is no listing: a verb at the route does not hold the object", async () => {
    const r = objectRig();
    await owned(r, "/x/y");
    r.use((o) => del(o));
    await put(r, "x/y:v");
    r.verbs.calls.length = 0;
    assert.equal((await run(r, "x/y:v")).out, "ok");
    assert.equal(listed(r), 0);
    assert.equal(await exists(r, "/x/y"), false);
    assert.deepEqual(await verbIds(r), ["x/y:v"]);
    noVerbRemoval(r);
  });
});

describe("a verb deployed between the decision and the store's delete", () => {
  // The deploy lands inside the first deleteObject call, bound to the anchor as the store holds it then.
  const late = (path: string) => {
    const state: { r?: ORig; calls: number } = { calls: 0 };
    const r = strict({
      objects: (i) =>
        over(i, {
          deleteObject: async (real: typeof i, p: never, v: never) => {
            if (state.calls++ === 0) await lateDeploy(state.r as ORig, path, "late");
            return real.deleteObject?.(p, v);
          },
        }),
    });
    state.r = r;
    return { r, state };
  };

  it("at the call: object-binding, the object and the verb both left", async () => {
    const { r, state } = late("/x/y");
    await owned(r, "/z", "/x/y");
    r.use((o) => delAt(o, "x/y"));
    await put(r, "z:v");
    r.verbs.calls.length = 0;
    assert.equal((await run(r, "z:v")).out, "object-binding");
    assert.equal(state.calls, 1, "the intercept fired, once");
    assert.equal(await exists(r, "/x/y"), true);
    assert.deepEqual(await verbIds(r), ["x/y:late", "z:v"]);
    noVerbRemoval(r);
  });

  it("at the commit: 409 object-binding, the output dropped, the object and the verb both left", async () => {
    const { r, state } = late("/notes/42");
    await owned(r, "/notes", "/notes/42");
    r.use(async (o: Obj) => {
      await o.delete?.();
      return "secret-output";
    });
    await put(r, "notes/{id}:v");
    r.verbs.calls.length = 0;
    const res = await r.call("POST", "/notes/42:v", { as: "alice", body: "x" });
    assert.ok(!(await res.clone().text()).includes("secret-output"));
    await assertProblem(res, 409, "object-binding");
    assert.equal(state.calls, 1, "the intercept fired, once");
    assert.equal(await exists(r, "/notes/42"), true);
    assert.deepEqual(await verbIds(r), ["notes/42:late", "notes/{id}:v"]);
    noVerbRemoval(r);
  });

  it("a verb anchored between a held delete and the commit refuses it", async () => {
    const r = strict();
    await owned(r, "/notes", "/notes/42");
    r.use(async (o) => {
      const c = await del(o);
      await putRaw(r, "notes/42:other", { owner: "bob" });
      return c;
    });
    await putPublic(r, "notes/{id}:v");
    await assertProblem(
      await r.call("POST", "/notes/42:v", { as: "alice", body: "x" }),
      409,
      "object-binding",
    );
    assert.equal(await exists(r, "/notes/42"), true);
  });

  it("an anchored verb is the answer even when the call's deletes are spent", async () => {
    // Room for one deleted path of 18 bytes and its 32.
    const r = strict({ maxObjectBytes: 60 });
    const first = `d/${"x".repeat(16)}`;
    await owned(r, "/z", `/${first}`, "/x/y");
    r.use(async (o) => [await delAt(o, first), await delAt(o, "x/y")]);
    await put(r, "z:v");
    await putRaw(r, "x/y:other", { owner: "bob" });
    assert.deepEqual((await run(r, "z:v")).out, ["ok", "object-binding"]);
  });

  it("a refused delete leaves the frame's other writes in place", async () => {
    const r = strict();
    await owned(r, "/x/y", "/x/z");
    r.use(async (o) => [
      (await refusal(() => o.setAt?.("x/z", "n", json("1")))).code,
      await del(o),
    ]);
    await put(r, "x/y:v");
    assert.deepEqual((await run(r, "x/y:v")).out, ["ok", "object-binding"]);
    assert.deepEqual((await r.inner.getObject("/x/z"))?.members, { n: 1 });
  });
});

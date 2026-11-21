// ADR 0018 section 5 (Q2): the data-plane PUT is a member-wise merge, and a null member removes its property.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PATH, rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";

const members = async (r: ReturnType<typeof rig>) => (await r.inner.getObject(PATH))?.members;
const put = (r: ReturnType<typeof rig>, as: string | null, body: unknown, headers = {}) =>
  r.call("PUT", PATH, { as, body, headers });

describe("merge", () => {
  it("a member the body names is written and the others are kept", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members: { a: 1 } });
    const res = await put(r, "alice", { b: 2 });
    assert.equal(res.status, 200);
    assert.deepEqual(await members(r), { a: 1, b: 2 });
    assert.deepEqual(await res.json(), { a: 1, b: 2 }, "the answer is the merged representation");
  });

  it("a null removes the member and keeps the rest", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members: { a: 1, b: 2 } });
    assert.equal((await put(r, "alice", { a: null })).status, 200);
    assert.deepEqual(await members(r), { b: 2 });
  });

  it("a mixed set, overwrite and removal is one write", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members: { a: "1", b: "2" } });
    r.spy.calls.length = 0;
    assert.equal((await put(r, "alice", { a: "9", b: null, c: "3" })).status, 200);
    assert.deepEqual(await members(r), { a: "9", c: "3" });
    assert.equal(r.spy.calls.filter((c) => c === "putObject").length, 1);
  });

  it("a null for an unset member answers 200 and changes nothing else", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members: { a: 1 } });
    assert.equal((await put(r, "alice", { zz: null })).status, 200);
    assert.deepEqual(await members(r), { a: 1 });
    assert.equal((await r.inner.getObject(PATH))?.owner, "alice");
  });

  it("a null for an unset member still needs write authority: a reader without it is 403", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members: { a: 1 } }); // default policy: bob reads, only alice writes
    await assertProblem(await put(r, "bob", { zz: null }), 403, "forbidden");
    assert.deepEqual(await members(r), { a: 1 });
  });

  it("a null for an unset member by a caller who may not read gets the free-path answer", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members: { a: 1 }, policy: { read: ["owner"] } });
    await assertProblem(await put(r, "bob", { zz: null }), 404, "not-found");
    assert.deepEqual(await members(r), { a: 1 });
  });

  it("an all-null PUT at a free path creates {} owned by the caller", async () => {
    const r = rig();
    const res = await put(r, "bob", { a: null, b: null });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), {});
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, {});
    assert.equal(got?.owner, "bob");
  });

  it("removing the last member keeps the object, its owner and its policy", async () => {
    const r = rig();
    const policy = { read: ["public"], write: ["public"], delete: ["owner"] };
    await seed(r.inner, PATH, { owner: "alice", members: { n: 1 }, policy });
    const res = await put(r, "bob", { n: null });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {});
    const got = await r.inner.getObject(PATH);
    assert.ok(got, "a removal never deletes the object");
    assert.deepEqual(got.members, {});
    assert.equal(got.owner, "alice");
    assert.deepEqual(got.policy, policy);
  });

  it("a PUT of {} changes nothing and is 200", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members: { a: 1 } });
    assert.equal((await put(r, "alice", {})).status, 200);
    assert.deepEqual(await members(r), { a: 1 });
  });
});

describe("a null for a reserved name", () => {
  for (const body of [
    { $owner: null },
    { $x: null },
    { a: 1, $x: null },
    { $policy: 1, a: null },
  ]) {
    for (const exists of [true, false]) {
      // $policy: 1 is not a policy either: the 400 holds whatever else the body says
      it(`${JSON.stringify(body)} is 400 with no store call${exists ? "" : " at a free path"}`, async () => {
        const r = rig();
        if (exists) await seed(r.inner, PATH, { members: { a: 1 } });
        await assertProblem(await put(r, "alice", body), 400, "invalid-input");
        assert.deepEqual(r.spy.calls, []);
        if (exists) assert.deepEqual(await members(r), { a: 1 });
      });
    }
  }

  it("a null for an @ name is 400 as any @ name is", async () => {
    const r = rig();
    await assertProblem(await put(r, "alice", { "@x": null }), 400, "invalid-input");
    assert.deepEqual(r.spy.calls, []);
  });
});

describe('"$policy": null', () => {
  const policy = { read: ["public"], write: ["public"], delete: ["owner"] };

  it("by the owner removes the policy, keeps the members, and answers 204 with no body", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", members: { a: 1 }, policy });
    const res = await put(r, "alice", { $policy: null });
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, { a: 1 });
    assert.equal(got?.policy, undefined, "the default rules apply again");
  });

  it("by the owner beside members removes the policy and merges the members", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", members: { a: 1, b: 2 }, policy });
    const res = await put(r, "alice", { $policy: null, a: 5, b: null });
    assert.equal(res.status, 200);
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, { a: 5 });
    assert.equal(got?.policy, undefined);
  });

  it("by a writer who is not the owner is 403 and nothing changes", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", members: { a: 1 }, policy });
    await assertProblem(await put(r, "bob", { $policy: null }), 403, "forbidden");
    await assertProblem(await put(r, "bob", { $policy: null, a: 2 }), 403, "forbidden");
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, { a: 1 });
    assert.deepEqual(got?.policy, policy);
  });

  it("by a caller who may not read gets the free-path answer and nothing changes", async () => {
    const r = rig();
    const hidden = { read: ["owner"], write: ["public"] };
    await seed(r.inner, PATH, { owner: "alice", members: { a: 1 }, policy: hidden });
    // the free-path answer for a non-owner who claims owner authority: where it is success, not-found
    await assertProblem(await put(r, "bob", { $policy: null }), 404, "not-found");
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, { a: 1 });
    assert.deepEqual(got?.policy, hidden);
  });

  it("an anonymous caller on an open server owns the anonymous object and may remove its policy", async () => {
    const r = rig({ configured: false });
    await seed(r.inner, PATH, { owner: null, members: { a: 1 }, policy });
    assert.equal((await put(r, null, { $policy: null })).status, 204);
    assert.equal((await r.inner.getObject(PATH))?.policy, undefined);
  });

  it("at a free path alone it is PUT {}: it creates {} with no policy", async () => {
    const r = rig();
    const res = await put(r, "alice", { $policy: null });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), {});
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, {});
    assert.equal(got?.owner, "alice");
    assert.equal(got?.policy, undefined);
  });

  it("at a free path beside members it creates them with no policy", async () => {
    const r = rig();
    const res = await put(r, "alice", { a: 1, $policy: null });
    assert.equal(res.status, 201);
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, { a: 1 });
    assert.equal(got?.policy, undefined);
  });

  it("at a free path it is the same answer as the PUT {} the draft says it is", async () => {
    const a = await snapshot(await put(rig(), "alice", { $policy: null }));
    const b = await snapshot(await put(rig(), "alice", {}));
    assert.deepEqual(a, b);
  });
});

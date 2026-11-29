// ADR 0027 section 7: under strict binding an object DELETE also removes the verbs anchored at that object, and
// refuses the whole request, removing nothing, when the caller does not own every one of them. Section 10: a caller
// who may not read gets the answer an absent object gets.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { objectExists, over, policyBlind, policyOpen, verbIds } from "./cascade.helpers.ts";
import { ok, PATH, rig, seed, snapshot, tagNow } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";

const del = (
  r: ReturnType<typeof rig>,
  as: string | null = "alice",
  headers: Record<string, string> = {},
) => r.call("DELETE", PATH, { ...(as === null ? {} : { as }), headers });

describe("the cascade removes the verbs anchored at the object", () => {
  it("removes exact and descendant patterns, keeps the parent's, the inherited and the below-object verbs", async () => {
    const r = rig();
    await put(r, "pets:parent");
    await put(r, "pets/{id}:inherited");
    await put(r, "pets/fido:exact");
    await put(r, "pets/fido:exact2");
    await put(r, "pets/fido/{id}:desc");
    await put(r, "pets/fido/{id}/y:deep");
    await put(r, "pets/fido/bark:below");
    await put(r, "pets/fido2:sibling");
    await put(r, "pets/rex:other");
    const before = await verbIds(r);
    assert.equal(before.length, 9, "every verb was deployed");
    assert.ok(await objectExists(r, PATH), "the anchor exists");

    const res = await del(r);
    assert.ok(ok(res), `DELETE answered ${res.status}`);

    assert.equal(await objectExists(r, PATH), false, "the object is gone");
    assert.deepEqual(await verbIds(r), [
      "pets/fido/bark:below",
      "pets/fido2:sibling",
      "pets/rex:other",
      "pets/{id}:inherited",
      "pets:parent",
    ]);
  });

  it("a creator of the same path afterwards inherits no verb", async () => {
    const r = rig();
    await put(r, "pets/fido:exact");
    assert.ok(ok(await del(r)));
    assert.ok(ok(await r.call("PUT", PATH, { as: "bob", body: { n: 1 } })), "bob creates the path");
    const res = await r.call("POST", "/pets/fido:exact", { as: "bob", body: "x" });
    assert.equal(res.status, 404, "the old definition is not found");
  });

  it("under implicit binding the DELETE removes data only", async () => {
    const r = rig({ objectBinding: "implicit" });
    await put(r, "pets/fido:exact");
    await put(r, "pets/fido/{id}:desc");
    const before = await verbIds(r);
    assert.equal(before.length, 2);
    assert.ok(ok(await del(r)));
    assert.equal(await objectExists(r, PATH), false);
    assert.deepEqual(await verbIds(r), before, "the verbs stay");
  });

  it("an object with no anchored verb is deleted as before", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice" });
    assert.ok(ok(await del(r)));
    assert.equal(await objectExists(r, PATH), false);
  });
});

describe("a verb the caller does not own refuses the whole DELETE", () => {
  async function world(foreign: { owner: string | null }) {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: policyOpen });
    await put(r, "pets/fido:mine");
    await putRaw(r, "pets/fido:theirs", { owner: foreign.owner });
    return r;
  }
  const strangers: [string, string | null][] = [
    ["owned by another principal", "bob"],
    ["with a null owner", null],
  ];
  for (const [what, owner] of strangers) {
    it(`403 forbidden to a reader, and nothing is removed: a verb ${what}`, async () => {
      const r = await world({ owner });
      const before = await verbIds(r);
      assert.equal(before.length, 2);
      const res = await del(r, "alice");
      await assertProblem(res, 403, "forbidden");
      assert.deepEqual(await verbIds(r), before, "no verb removed");
      assert.ok(await objectExists(r, PATH), "the object stays");
    });
  }

  it("a caller who is not the owner of the object but of every verb is not helped by the verbs", async () => {
    // bob owns a verb on alice's object; alice's delete rule admits bob, who owns the verb but not the other one
    const r = await world({ owner: "bob" });
    const res = await del(r, "bob");
    await assertProblem(res, 403, "forbidden");
    assert.equal((await verbIds(r)).length, 2);
  });

  it("a verb store without delete refuses the same way when a verb is anchored", async () => {
    const r = rig({ verbs: (i) => over(i, { delete: undefined }) });
    await seed(r.inner, PATH, { owner: "alice", policy: policyOpen });
    // straight into the store: a registry without delete is read-only to the deploy route
    await putRaw(r, "pets/fido:mine");
    const res = await del(r);
    await assertProblem(res, 403, "forbidden");
    assert.deepEqual(await verbIds(r), ["pets/fido:mine"]);
    assert.ok(await objectExists(r, PATH));
  });

  it("a verb store without delete still lets an object with no anchored verb go", async () => {
    const r = rig({ verbs: (i) => over(i, { delete: undefined }) });
    await seed(r.inner, PATH, { owner: "alice" });
    assert.ok(ok(await del(r)));
  });
});

describe("a caller who may not read gets the absent object's answer (section 10)", () => {
  const preconds: [string, Record<string, string>][] = [
    ["no precondition", {}],
    ["If-Match: *", { "if-match": "*" }],
    ["If-Match: a tag", { "if-match": '"x"' }],
  ];
  for (const [pname, headers] of preconds) {
    it(`byte-identical to a path with no object, and nothing is removed: ${pname}`, async () => {
      const r = rig();
      await seed(r.inner, PATH, { owner: "alice", policy: policyBlind });
      await put(r, "pets/fido:mine");
      const before = await verbIds(r);
      assert.equal(before.length, 1);
      const got = await snapshot(await del(r, "carol", headers));
      const absent = await snapshot(await del(rig(), "carol", headers));
      assert.deepEqual(got, absent);
      assert.equal(got.status, 404);
      assert.deepEqual(await verbIds(r), before);
      assert.ok(await objectExists(r, PATH));
    });
  }
});

describe("the precondition is evaluated after authority (section 7 step 4)", () => {
  it("a stale If-Match from an authorized caller is 412 and removes no verb", async () => {
    const r = rig();
    await put(r, "pets/fido:mine");
    const before = await verbIds(r);
    const res = await del(r, "alice", { "if-match": '"stale"' });
    assert.equal(res.status, 412);
    assert.deepEqual(await verbIds(r), before, "the verb stays");
    assert.ok(await objectExists(r, PATH));
  });

  it("the matching tag succeeds and removes the verbs", async () => {
    const r = rig();
    await put(r, "pets/fido:mine");
    const tag = await tagNow(r, PATH, "alice");
    assert.ok(ok(await del(r, "alice", { "if-match": tag })));
    assert.deepEqual(await verbIds(r), []);
  });

  it("a stale If-Match from a caller who owns not every verb is the authority refusal, not 412", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: policyOpen });
    await putRaw(r, "pets/fido:theirs", { owner: "bob" });
    const res = await del(r, "alice", { "if-match": '"stale"' });
    await assertProblem(res, 403, "forbidden");
  });
});

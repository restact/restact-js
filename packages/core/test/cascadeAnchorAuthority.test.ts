// Objects draft O l.262-265 and ADR 0027 sections 4 and 7: removing a verb on an existing object needs write
// authorization on that object, so the cascade refuses a caller who may delete the object and owns every anchored
// verb but may not write the object. An object with no anchored verb follows the delete rule alone.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { objectExists, over, policyBlind, policyOpen, verbIds } from "./cascade.helpers.ts";
import { ok, PATH, rig, seed } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

const delAs = (r: ReturnType<typeof rig>, who: string) => r.call("DELETE", PATH, { as: who });

// alice owns the object; bob owns every verb anchored at it.
async function world(policy: Record<string, unknown>) {
  const r = rig();
  await seed(r.inner, PATH, { owner: "alice", policy });
  await putRaw(r, "pets/fido:one", { owner: "bob" });
  await putRaw(r, "pets/fido/{id}:two", { owner: "bob" });
  return r;
}

describe("the cascade needs write authority on the object", () => {
  it("403 to a reader who may delete and owns every verb but may not write; nothing is removed", async () => {
    const r = await world(policyOpen);
    const before = await verbIds(r);
    assert.equal(before.length, 2);
    const res = await delAs(r, "bob");
    await assertProblem(res, 403, "forbidden");
    assert.deepEqual(await verbIds(r), before, "no verb removed");
    assert.ok(await objectExists(r, PATH), "the object stays");
  });

  it("404, the answer for an absent object, to a non-reader in the same position", async () => {
    const r = await world(policyBlind);
    const before = await verbIds(r);
    const res = await delAs(r, "bob");
    const absent = await delAs(rig(), "bob");
    assert.equal(res.status, 404);
    assert.equal(await res.text(), await absent.text());
    assert.deepEqual(await verbIds(r), before);
    assert.ok(await objectExists(r, PATH));
  });

  it("a caller the write rule admits and who owns every verb removes them with the object", async () => {
    const r = await world({ read: ["public"], write: ["public"], delete: ["public"] });
    const res = await delAs(r, "bob");
    assert.ok(ok(res), `answered ${res.status}`);
    assert.deepEqual(await verbIds(r), []);
    assert.equal(await objectExists(r, PATH), false);
  });

  it("with no anchored verb a delete-grantee who may not write still deletes the object", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: policyOpen });
    const res = await delAs(r, "bob");
    assert.ok(ok(res), `answered ${res.status}`);
    assert.equal(await objectExists(r, PATH), false);
  });

  it("the owner of the object and of the verbs is unaffected", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: policyOpen });
    await putRaw(r, "pets/fido:mine", { owner: "alice" });
    assert.ok(ok(await delAs(r, "alice")));
    assert.deepEqual(await verbIds(r), []);
  });
});

describe("the ancestor-claim detail does not say the object below is someone else's", () => {
  const withRead = (v: "found" | "bound") =>
    rig({ objects: (i) => over(i, { foreignBelow: () => v }) });
  const create = (r: ReturnType<typeof rig>) =>
    r.call("PUT", "/zoo", { as: "alice", body: { n: 1 } });

  it("is the same text for a found and a bound read, and carries no ownership wording", async () => {
    const details: string[] = [];
    for (const v of ["found", "bound"] as const) {
      const r = withRead(v);
      const res = await create(r);
      assert.ok(r.spy.calls.includes("foreignBelow"), "the guard read fired");
      const body = await assertProblem(res, 409, "ancestor-claim");
      details.push(String(body.detail));
    }
    assert.equal(details[0], details[1]);
    assert.doesNotMatch(
      details[0] as string,
      /not yours|\byours?\b|someone else|another (user|principal|caller)/i,
    );
    assert.match(details[0] as string, /resubmitting will not succeed/);
  });
});

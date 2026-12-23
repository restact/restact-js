// ADR 0027 section 9: past the request deadline a store call the binding gate, the cascade or the guard is waiting
// on answers 504 with the fixed detail.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { objectExists, verbIds } from "./cascade.helpers.ts";
import { PATH, rig, seed } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, DETAIL, MS, slowStore, until } from "./deadline.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

// Real time, short: a read that is never made fails here and not after the helper's ten seconds.
const reached = (slow: ReturnType<typeof slowStore>, key: string) =>
  until(() => slow.methods().includes(key), `a call of ${key}`, 1500);

describe("a store call held past the deadline is 504", () => {
  it("the anchor's getAccess in a deploy", async (t) => {
    const c = clock(t);
    const slow = slowStore(t);
    const r = rig({ objects: slow.objects, verbs: slow.verbs, requestTimeoutMs: MS });
    await seed(r.inner, PATH, { owner: "alice" });
    slow.hold("objects.getAccess");
    const p = deploy(r, "pets/fido:noise", { as: "alice" });
    await reached(slow, "objects.getAccess");
    await c.advance(MS);
    const res = await answeredAfter(p);
    assert.equal((await assertProblem(res, 504, "timeout")).detail, DETAIL);
    assert.deepEqual(await verbIds(r), [], "no verb written");
  });

  it("anchored in the cascade", async (t) => {
    const c = clock(t);
    const slow = slowStore(t);
    const r = rig({ objects: slow.objects, verbs: slow.verbs, requestTimeoutMs: MS });
    await seed(r.inner, PATH, { owner: "alice" });
    await putRaw(r, "pets/fido:mine");
    slow.hold("verbs.anchored");
    const p = r.call("DELETE", PATH, { as: "alice" });
    await reached(slow, "verbs.anchored");
    await c.advance(MS);
    const res = await answeredAfter(p);
    assert.equal((await assertProblem(res, 504, "timeout")).detail, DETAIL);
    assert.ok(await objectExists(r, PATH), "the object stays");
    assert.deepEqual(await verbIds(r), ["pets/fido:mine"], "the verb stays");
  });

  it("deleteBound in the cascade", async (t) => {
    const c = clock(t);
    const slow = slowStore(t);
    const r = rig({ objects: slow.objects, verbs: slow.verbs, requestTimeoutMs: MS });
    await seed(r.inner, PATH, { owner: "alice" });
    slow.hold("verbs.deleteBound");
    const p = r.call("DELETE", PATH, { as: "alice" });
    await reached(slow, "verbs.deleteBound");
    await c.advance(MS);
    const res = await answeredAfter(p);
    assert.equal((await assertProblem(res, 504, "timeout")).detail, DETAIL);
  });

  it("foreignBelow in a create", async (t) => {
    const c = clock(t);
    const slow = slowStore(t);
    const r = rig({ objects: slow.objects, verbs: slow.verbs, requestTimeoutMs: MS });
    await seed(r.inner, "/zoo/rex", { owner: "alice" });
    slow.hold("objects.foreignBelow");
    const p = r.call("PUT", "/zoo", { as: "alice", body: { n: 1 } });
    await reached(slow, "objects.foreignBelow");
    await c.advance(MS);
    const res = await answeredAfter(p);
    assert.equal((await assertProblem(res, 504, "timeout")).detail, DETAIL);
    assert.equal(await objectExists(r, "/zoo"), false, "nothing created");
  });
});

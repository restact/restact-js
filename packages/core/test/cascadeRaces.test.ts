// ADR 0027 section 7 steps 6 and 7: verbs go before the object, a lost race starts the next attempt, and the third
// loss is 409 conflict.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, VerbStore } from "../src/index.ts";
import { FAILS, lateDeploy, objectExists, over, verbIds } from "./cascade.helpers.ts";
import { ok, PATH, type Rig, rig } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";

const del = (r: Rig) => r.call("DELETE", PATH, { as: "alice" });
const count = (r: Rig, method: string) => r.verbs.calls.filter((c) => c === method).length;

describe("the verbs and the object go in one deleteBound call", () => {
  it("the core removes no verb and no object on its own", async () => {
    const r = rig();
    await put(r, "pets/fido:a");
    await put(r, "pets/fido:b");
    const res = await del(r);
    assert.ok(ok(res), `DELETE answered ${res.status}`);
    assert.equal(count(r, "deleteBound"), 1);
    assert.equal(count(r, "delete"), 0);
    assert.ok(!r.spy.calls.includes("deleteObject"));
    assert.deepEqual(await verbIds(r), []);
    assert.equal(await objectExists(r, PATH), false);
  });

  it("an object without a verb goes the same way", async () => {
    const r = rig();
    await put(r, "pets/fido:a");
    assert.ok(ok(await r.call("DELETE", "/pets/fido:a/code", { as: "alice" })));
    assert.ok(ok(await del(r)));
    assert.equal(count(r, "deleteBound"), 1);
    assert.ok(!r.spy.calls.includes("deleteObject"));
  });

  for (const [how, fail] of Object.entries(FAILS)) {
    it(`a deleteBound that ${how} is 503 and removes nothing`, async () => {
      const r = rig({ verbs: (i) => over(i, { deleteBound: fail }) });
      await put(r, "pets/fido:a");
      await assertProblem(await del(r), 503, "unavailable");
      assert.deepEqual(await verbIds(r), ["pets/fido:a"]);
      assert.ok(await objectExists(r, PATH));
    });
  }

  it("three lost races are 409 conflict, and every verb and the object stay", async () => {
    const r = rig({ verbs: (i) => over(i, { deleteBound: () => false }) });
    await put(r, "pets/fido:a");
    await assertProblem(await del(r), 409, "conflict");
    assert.equal(count(r, "deleteBound"), 3);
    assert.deepEqual(await verbIds(r), ["pets/fido:a"]);
    assert.ok(await objectExists(r, PATH));
  });

  it("only true counts as removed", async () => {
    const r = rig({ verbs: (i) => over(i, { deleteBound: () => "yes" }) });
    await put(r, "pets/fido:a");
    await assertProblem(await del(r), 409, "conflict");
  });

  it("under implicit binding the object goes alone", async () => {
    const r = rig({ objectBinding: "implicit" });
    await put(r, "pets/fido:a");
    assert.ok(ok(await del(r)));
    assert.equal(count(r, "deleteBound"), 0);
    assert.deepEqual(await verbIds(r), ["pets/fido:a"]);
  });
});

describe("on a store without deleteBound, verbs are removed before the object", () => {
  it("a failure after some verb deletes leaves the object in place and no verb on an absent object", async () => {
    let deletes = 0;
    const r = rig({
      verbs: (i) =>
        over(i, {
          deleteBound: undefined,
          delete: (real: VerbStore, ...a: never[]) => {
            deletes++;
            if (deletes === 2) throw new Error("store down");
            return (real.delete as (...x: unknown[]) => unknown)(...a);
          },
        }),
    });
    await put(r, "pets/fido:a");
    await put(r, "pets/fido:b");
    await put(r, "pets/fido:c");
    const res = await del(r);
    assert.ok(deletes >= 2, "the injected failure fired");
    await assertProblem(res, 503, "unavailable");
    assert.ok(await objectExists(r, PATH), "the object stays");
    assert.ok(!r.spy.calls.includes("deleteObject"), "the object was never deleted");
    const left = await verbIds(r);
    assert.ok(left.length >= 1 && left.length <= 2, `some verbs went, not all: ${left}`);
  });

  it("the object is deleted only after every listed verb is", async () => {
    const order: string[] = [];
    const r = rig({
      verbs: (i) =>
        over(i, {
          deleteBound: undefined,
          delete: (real: VerbStore, ...a: never[]) => {
            order.push("verb");
            return (real.delete as (...x: unknown[]) => unknown)(...a);
          },
        }),
      objects: (i) =>
        over(i, {
          deleteObject: (real: ObjectStore, ...a: never[]) => {
            order.push("object");
            return (real.deleteObject as (...x: unknown[]) => unknown)(...a);
          },
        }),
    });
    await put(r, "pets/fido:a");
    await put(r, "pets/fido:b");
    const res = await del(r);
    assert.ok(ok(res), `DELETE answered ${res.status}`);
    assert.deepEqual(order, ["verb", "verb", "object"]);
  });
});

describe("a lost race starts the next attempt", () => {
  it("a verb delete that loses its race is retried against a fresh listing", async () => {
    let lost = 0;
    const r = rig({
      verbs: (i) =>
        over(i, {
          deleteBound: undefined,
          delete: (real: VerbStore, ...a: never[]) => {
            if (lost++ === 0) return false;
            return (real.delete as (...x: unknown[]) => unknown)(...a);
          },
        }),
    });
    await put(r, "pets/fido:a");
    const res = await del(r);
    assert.equal(lost >= 2, true, "the first delete lost and a second was attempted");
    assert.ok(ok(res), `DELETE answered ${res.status}`);
    assert.deepEqual(await verbIds(r), []);
    assert.equal(await objectExists(r, PATH), false);
    assert.ok(count(r, "anchored") >= 2, "the listing was read again");
  });

  it("a deploy that lands after the listing restarts the cascade and the new verb is removed too", async () => {
    const ref: { r?: Rig } = {};
    let landed = 0;
    const r = rig({
      verbs: (i) =>
        over(i, {
          anchored: async (real: VerbStore, ...a: never[]) => {
            const page = await (real.anchored as (...x: unknown[]) => unknown)(...a);
            if (landed === 0) {
              landed++;
              const v = await lateDeploy(ref.r as Rig, PATH, "late");
              assert.equal(typeof v, "string", "the late deploy committed");
            }
            return page;
          },
        }),
    });
    ref.r = r;
    await put(r, "pets/fido:first");
    const res = await del(r);
    assert.equal(landed, 1, "the late deploy ran between the listing and the object delete");
    assert.ok(ok(res), `DELETE answered ${res.status}`);
    assert.deepEqual(await verbIds(r), [], "the late verb is gone too");
    assert.equal(await objectExists(r, PATH), false);
    assert.equal(count(r, "anchored"), 2, "listed twice");
  });

  it("the third lost race is 409 conflict and the object stays", async () => {
    const ref: { r?: Rig } = {};
    let landed = 0;
    const r = rig({
      verbs: (i) =>
        over(i, {
          anchored: async (real: VerbStore, ...a: never[]) => {
            const page = await (real.anchored as (...x: unknown[]) => unknown)(...a);
            await lateDeploy(ref.r as Rig, PATH, `late${++landed}`);
            return page;
          },
        }),
    });
    ref.r = r;
    await put(r, "pets/fido:first");
    const res = await del(r);
    assert.equal(landed, 3, "a deploy landed after each of three listings");
    await assertProblem(res, 409, "conflict");
    assert.ok(await objectExists(r, PATH), "the object stays");
  });
});

// ADR 0027 section 7 steps 5 and 6: verbs go before the object, a lost race starts the next attempt, and the third
// loss is 409 conflict.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { type BoundVerbs, lateDeploy, objectExists, over, verbIds } from "./cascade.helpers.ts";
import { ok, PATH, type Rig, rig } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";

const del = (r: Rig) => r.call("DELETE", PATH, { as: "alice" });
const count = (r: Rig, method: string) => r.verbs.calls.filter((c) => c === method).length;

describe("verbs are removed before the object", () => {
  it("a failure after some verb deletes leaves the object in place and no verb on an absent object", async () => {
    let deletes = 0;
    const r = rig({
      verbs: (i) =>
        over(i, {
          delete: (real: BoundVerbs, ...a: never[]) => {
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
          delete: (real: BoundVerbs, ...a: never[]) => {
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
          delete: (real: BoundVerbs, ...a: never[]) => {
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
          anchored: async (real: BoundVerbs, ...a: never[]) => {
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
          anchored: async (real: BoundVerbs, ...a: never[]) => {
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

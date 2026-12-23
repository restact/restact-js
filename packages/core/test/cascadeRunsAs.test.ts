// ADR 0027 section 7 and the Objects draft's "Object Binding": under strict binding an object DELETE never removes a
// verb that runs as its owner. It is refused 409 object-binding, names the verbs and removes nothing.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbStore } from "../src/index.ts";
import {
  lateDeploy,
  objectExists,
  over,
  policyBlind,
  policyOpen,
  verbIds,
} from "./cascade.helpers.ts";
import { ok, PATH, type Rig, rig, seed, tagNow } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";

const del = (r: Rig, as = "alice", headers: Record<string, string> = {}) =>
  r.call("DELETE", PATH, { as, headers });
const OWNER_RUN = { declarations: { kind: "action", runsAs: "owner", runsAsBy: "alice" } };

// The 409, whole: its code, the listed paths and a detail that says a repeat won't help.
async function assertBlocked(res: Response, verbs: string[]) {
  const body = (await res.clone().json()) as { restact_blocking_verbs?: unknown; detail?: string };
  await assertProblem(res, 409, "object-binding");
  assert.deepEqual(body.restact_blocking_verbs, verbs);
  assert.match(body.detail ?? "", /again/);
  assert.match(body.detail ?? "", /delete/i);
}

describe("a verb that runs as its owner refuses the cascade", () => {
  it("409 lists every such verb, not the ordinary ones, and nothing is removed", async () => {
    const r = rig();
    await put(r, "pets/fido:plain");
    await putRaw(r, "pets/fido:guard", OWNER_RUN);
    await putRaw(r, "pets/fido/{id}:audit", OWNER_RUN);
    await put(r, "pets/fido/{id}:other");
    await putRaw(r, "pets/rex:elsewhere", OWNER_RUN);
    const before = await verbIds(r);
    const res = await del(r);
    const { restact_blocking_verbs: got } = (await res.clone().json()) as {
      restact_blocking_verbs: string[];
    };
    await assertBlocked(res, got);
    assert.deepEqual([...got].sort(), ["pets/fido/{id}:audit", "pets/fido:guard"]);
    assert.equal(res.headers.get("cache-control"), "private");
    assert.deepEqual(await verbIds(r), before, "no verb removed");
    assert.ok(await objectExists(r, PATH), "the object stays");
  });

  it("deleting the listed verb and then the object works, and the ordinary verb goes with it", async () => {
    const r = rig();
    await put(r, "pets/fido:plain");
    await putRaw(r, "pets/fido:guard", OWNER_RUN);
    await assertBlocked(await del(r), ["pets/fido:guard"]);
    const one = await r.call("DELETE", "/pets/fido:guard/code", { as: "alice" });
    assert.ok(ok(one), `deleting the verb answered ${one.status}`);
    const res = await del(r);
    assert.equal(res.status, 204);
    assert.deepEqual(await verbIds(r), []);
    assert.equal(await objectExists(r, PATH), false);
  });

  it("any value of runsAs counts, and a record without one does not", async () => {
    for (const runsAs of ["owner", "someone", null, 0]) {
      const r = rig();
      await seed(r.inner, PATH, { owner: "alice" });
      await putRaw(r, "pets/fido:odd", { declarations: { kind: "action", runsAs } });
      await assertBlocked(await del(r), ["pets/fido:odd"]);
    }
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice" });
    await putRaw(r, "pets/fido:plain", { declarations: { kind: "action" } });
    assert.equal((await del(r)).status, 204);
  });

  it("a record that cannot be read is 503, and nothing is removed", async () => {
    let bad = false;
    const r = rig({
      verbs: (i) =>
        over(i, {
          anchored: async (real: VerbStore, ...a: never[]) => {
            const page = (await (real.anchored as (...x: unknown[]) => unknown)(...a)) as {
              items: object[];
            };
            if (!bad) return page;
            const declarations = {
              get runsAs() {
                throw new Error("unreadable");
              },
            };
            return { ...page, items: page.items.map((h) => ({ ...h, declarations })) };
          },
        }),
    });
    await put(r, "pets/fido:plain");
    bad = true;
    await assertProblem(await del(r), 503, "unavailable");
    assert.deepEqual(await verbIds(r), ["pets/fido:plain"]);
    assert.ok(await objectExists(r, PATH));
  });

  it("the list stops at 16", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice" });
    for (let n = 0; n < 17; n++) await putRaw(r, `pets/fido:v${n}`, OWNER_RUN);
    const res = await del(r);
    const body = (await res.clone().json()) as { restact_blocking_verbs: string[] };
    await assertProblem(res, 409, "object-binding");
    assert.equal(body.restact_blocking_verbs.length, 16);
    assert.equal(new Set(body.restact_blocking_verbs).size, 16);
    assert.equal((await verbIds(r)).length, 17);
  });

  it("under implicit binding the DELETE removes the data and leaves the verb", async () => {
    const r = rig({ objectBinding: "implicit" });
    await seed(r.inner, PATH, { owner: "alice" });
    await putRaw(r, "pets/fido:guard", OWNER_RUN);
    assert.equal((await del(r)).status, 204);
    assert.deepEqual(await verbIds(r), ["pets/fido:guard"]);
  });
});

describe("the refusal follows every other one", () => {
  it("403 to a reader who does not own every verb, with no list", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: policyOpen });
    await putRaw(r, "pets/fido:guard", OWNER_RUN);
    await putRaw(r, "pets/fido:theirs", { owner: "bob" });
    const res = await del(r);
    assert.ok(!(await res.clone().text()).includes("restact_blocking_verbs"));
    await assertProblem(res, 403, "forbidden");
  });

  it("404 to a caller who may not read the object", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: policyBlind });
    await putRaw(r, "pets/fido:guard", OWNER_RUN);
    const res = await del(r, "carol");
    assert.ok(!(await res.clone().text()).includes("guard"));
    await assertProblem(res, 404, "not-found");
  });

  it("412 on a stale If-Match, 409 on the matching one", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice" });
    await putRaw(r, "pets/fido:guard", OWNER_RUN);
    await assertProblem(
      await del(r, "alice", { "if-match": '"stale"' }),
      412,
      "precondition-failed",
    );
    const tag = await tagNow(r, PATH, "alice");
    await assertBlocked(await del(r, "alice", { "if-match": tag }), ["pets/fido:guard"]);
  });
});

describe("a deploy that lands during the DELETE is decided on the new list", () => {
  // An owner-run verb lands once, right after the first listing.
  function racing(members: Parameters<typeof over>[1] = {}) {
    const ref: { r?: Rig; listed: number } = { listed: 0 };
    ref.r = rig({
      verbs: (i) =>
        over(i, {
          anchored: async (real: VerbStore, ...a: never[]) => {
            const page = await (real.anchored as (...x: unknown[]) => unknown)(...a);
            if (ref.listed++ === 0) {
              const v = await lateDeploy(ref.r as Rig, PATH, "late", OWNER_RUN.declarations);
              assert.equal(typeof v, "string", "the late deploy committed");
            }
            return page;
          },
          ...members,
        }),
    });
    return ref as { r: Rig; listed: number };
  }

  it("an owner-run verb that lands after the listing is 409 and nothing is removed", async () => {
    const ref = racing();
    await put(ref.r, "pets/fido:plain");
    const res = await del(ref.r);
    assert.equal(ref.listed, 2, "listed twice");
    await assertBlocked(res, ["pets/fido:late"]);
    assert.deepEqual(await verbIds(ref.r), ["pets/fido:late", "pets/fido:plain"]);
    assert.ok(await objectExists(ref.r, PATH), "the object stays");
  });

  it("on a store without deleteBound the object and that verb stay, and an ordinary verb is gone", async () => {
    const ref = racing({ deleteBound: undefined });
    await put(ref.r, "pets/fido:plain");
    const res = await del(ref.r);
    assert.equal(ref.listed, 2, "listed twice");
    await assertBlocked(res, ["pets/fido:late"]);
    assert.deepEqual(await verbIds(ref.r), ["pets/fido:late"]);
    assert.ok(await objectExists(ref.r, PATH), "the object stays");
  });
});

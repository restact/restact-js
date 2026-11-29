// ADR 0027 section 8, data plane: under strict binding with a provider, creating an object above an object another
// principal owns (or one with a null owner) is 409 ancestor-claim, with one fixed detail that names no object or owner.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { objectExists } from "./cascade.helpers.ts";
import { aliceOperator, ok, type Rig, rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";

const create = (r: Rig, path = "/zoo", as = "alice", extra: Record<string, string> = {}) =>
  r.call("PUT", path, { as, body: { n: 1 }, headers: extra });
const calls = (r: Rig) => r.spy.calls.filter((c) => c === "foreignBelow").length;

// The refusal a create above bob's /zoo/rex gets: the baseline the other refusals are compared to.
async function claim() {
  const r = rig();
  await seed(r.inner, "/zoo/rex", { owner: "bob" });
  const res = await create(r);
  await assertProblem(res.clone(), 409, "ancestor-claim");
  return snapshot(res);
}

describe("a create above another principal's object is 409 ancestor-claim", () => {
  it("is refused with a fixed detail that names no object or owner, and creates nothing", async () => {
    const r = rig();
    await seed(r.inner, "/zoo/rex", { owner: "bob" });
    const res = await create(r);
    const body = await assertProblem(res, 409, "ancestor-claim");
    const text = JSON.stringify(body);
    for (const leak of ["bob", "rex", "/zoo/rex"]) {
      assert.ok(!text.includes(leak), `the answer names ${leak}`);
    }
    assert.equal(typeof body.detail, "string");
    assert.equal(calls(r), 1, "the guard read once (the intercept fired)");
    assert.equal(await objectExists(r, "/zoo"), false);
  });

  it("answers the same bytes whichever object below is foreign, and whoever owns it", async () => {
    const base = await claim();
    for (const [path, owner] of [
      ["/zoo/rex", null],
      ["/zoo/a/b/c/d", "carol"],
      ["/zoo/other", "bob"],
    ] as const) {
      const r = rig();
      await seed(r.inner, path, { owner });
      assert.deepEqual(await snapshot(await create(r)), base, `${path} owned by ${owner}`);
    }
  });

  it("is refused when the caller's own objects and one foreign object are below", async () => {
    const r = rig();
    await seed(r.inner, "/zoo/mine", { owner: "alice" });
    await seed(r.inner, "/zoo/x/deep", { owner: "alice" });
    await seed(r.inner, "/zoo/rex", { owner: "bob" });
    await assertProblem(await create(r), 409, "ancestor-claim");
  });

  it("is refused for a store holding a null-owner object below", async () => {
    const r = rig();
    await seed(r.inner, "/zoo/orphan", { owner: null });
    await assertProblem(await create(r), 409, "ancestor-claim");
  });

  it("holds for an operator: the guard has no exemption", async () => {
    const r = rig({ operator: aliceOperator });
    await seed(r.inner, "/zoo/rex", { owner: "bob" });
    await assertProblem(await create(r), 409, "ancestor-claim");
  });
});

describe("a create the guard admits", () => {
  it("above the creator's own objects", async () => {
    const r = rig();
    await seed(r.inner, "/zoo/a", { owner: "alice" });
    await seed(r.inner, "/zoo/b/c", { owner: "alice" });
    const res = await create(r);
    assert.ok(ok(res), `answered ${res.status}`);
    assert.equal((await r.inner.getObject("/zoo"))?.owner, "alice");
    assert.equal(calls(r), 1);
  });

  it("at a path whose neighbour /zooa is foreign, which is not below it", async () => {
    const r = rig();
    await seed(r.inner, "/zooa", { owner: "bob" });
    await seed(r.inner, "/zooa/rex", { owner: "bob" });
    assert.ok(ok(await create(r)));
  });

  it("below an existing object of another principal", async () => {
    const r = rig();
    await seed(r.inner, "/zoo", { owner: "bob", policy: { read: ["public"], write: ["public"] } });
    assert.ok(ok(await create(r, "/zoo/rex")));
  });

  it("an update of an existing object does not consult the guard", async () => {
    const r = rig();
    await seed(r.inner, "/zoo", { owner: "alice" });
    await seed(r.inner, "/zoo/rex", { owner: "bob" });
    const res = await create(r);
    assert.ok(ok(res), `answered ${res.status}`);
    assert.equal(calls(r), 0, "no foreignBelow on an update");
  });
});

describe("the guard reads at most 1000 records and refuses a larger tree even when it is all the caller's", () => {
  async function tree(n: number) {
    const r = rig();
    for (let i = 0; i < n; i++) await seed(r.inner, `/zoo/o${i}`, { owner: "alice", members: {} });
    return r;
  }
  it("1000 of the caller's objects below are admitted", async () => {
    assert.ok(ok(await create(await tree(1000))));
  });
  it("1001 of the caller's objects below are refused with the bytes of a foreign claim", async () => {
    const base = await claim();
    const res = await create(await tree(1001));
    assert.deepEqual(await snapshot(res), base);
  });
});

describe("the guard comes after every other refusal the write can draw", () => {
  it("a failed If-Match precondition on the free path is the answer a clean store gives", async () => {
    const r = rig();
    await seed(r.inner, "/zoo/rex", { owner: "bob" });
    const hdr = { "if-match": '"x"' };
    const got = await snapshot(await create(r, "/zoo", "alice", hdr));
    const clean = await snapshot(await create(rig(), "/zoo", "alice", hdr));
    assert.deepEqual(got, clean);
    assert.notEqual(got.status, 409);
  });

  it("a body over the object cap is the 413 a clean store gives", async () => {
    const big = { s: "x".repeat(200) };
    const run = async (r: Rig) => snapshot(await r.call("PUT", "/zoo", { as: "alice", body: big }));
    const r = rig({ maxObjectBytes: 64 });
    await seed(r.inner, "/zoo/rex", { owner: "bob" });
    const got = await run(r);
    assert.deepEqual(got, await run(rig({ maxObjectBytes: 64 })));
    assert.equal(got.status, 413);
  });
});

describe("no guard without strict binding and a provider", () => {
  const cases: [string, Parameters<typeof rig>[0]][] = [
    ["implicit binding", { objectBinding: "implicit" }],
    ["no authentication", { configured: false }],
    ["strict binding and no authentication", { configured: false, objectBinding: "strict" }],
  ];
  for (const [name, over] of cases) {
    it(`${name}: a create above a foreign object is admitted and foreignBelow is not called`, async () => {
      const r = rig(over);
      await seed(r.inner, "/zoo/rex", { owner: "bob" });
      const res = await r.call("PUT", "/zoo", {
        ...(over?.configured === false ? {} : { as: "alice" }),
        body: { n: 1 },
      });
      assert.ok(ok(res), `answered ${res.status}`);
      assert.equal(calls(r), 0);
    });
  }
});

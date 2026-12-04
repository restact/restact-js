// ADR 0027 section 8, object import: an unbuffered setAt that would create an object above another principal's
// reports ancestor-claim to the verb as that write's error; a bound write that commits at return answers the frame
// 409 ancestor-claim and earlier commits stay (ADR 0013). Core-owned /@shared records are outside the guard.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem } from "./helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";
import { json, objectRig, refusal, run, seed } from "./object.helpers.ts";

const OPEN = { read: ["public"], write: ["public"] };
const members = async (r: { inner: { getObject(p: string): unknown } }, path: string) =>
  ((await r.inner.getObject(path)) as { members?: unknown } | undefined)?.members;

// A strict rig with the anchor /a made by alice, and a verb on pattern "a" (it resolves for /a and below).
async function world(over: Parameters<typeof objectRig>[0] = {}) {
  const r = objectRig({ objectBinding: "strict", ...over });
  await seed(r.inner, "/a", { owner: "alice", members: { n: 1 }, policy: OPEN });
  return r;
}

describe("an unbuffered setAt above another principal's object", () => {
  it("raises ancestor-claim to the verb, which can catch it, and creates nothing", async () => {
    const r = await world();
    await seed(r.inner, "/x/y", { owner: "bob" });
    r.use(async (o) => (await refusal(() => o.setAt?.("x", "k", json("1")))).code);
    await put(r, "a:v");
    const res = await run(r, "a:v");
    assert.equal(res.out, "ancestor-claim");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    assert.equal(await members(r, "/x"), undefined, "nothing was created");
  });

  it("above a null-owner object is refused the same way", async () => {
    const r = await world();
    await seed(r.inner, "/x/y", { owner: null });
    r.use(async (o) => (await refusal(() => o.setAt?.("x", "k", json("1")))).code);
    await put(r, "a:v");
    assert.equal((await run(r, "a:v")).out, "ancestor-claim");
  });

  it("is admitted above the caller's own objects", async () => {
    const r = await world();
    await seed(r.inner, "/x/y", { owner: "alice" });
    r.use(async (o) => (await refusal(() => o.setAt?.("x", "k", json("1")))).code);
    await put(r, "a:v");
    assert.equal((await run(r, "a:v")).out, "ok");
    assert.deepEqual(await members(r, "/x"), { k: 1 });
  });

  it("is admitted at a free path with nothing below", async () => {
    const r = await world();
    r.use(async (o) => (await refusal(() => o.setAt?.("w", "k", json("1")))).code);
    await put(r, "a:v");
    assert.equal((await run(r, "a:v")).out, "ok");
  });
});

describe("a bound write that creates its object at return", () => {
  // The verb is on pattern "a" and runs at /a/b, which has no object: its buffered write creates it at return.
  const body = (r: Awaited<ReturnType<typeof world>>) =>
    r.use(async (o) => {
      await o.setAt?.("x/z", "k", json("1")); // commits at the call
      await o.set?.("n", json("2")); // held until return
      return "done";
    });

  it("answers the frame 409 ancestor-claim when a foreign object is below, and earlier commits stay", async () => {
    const r = await world();
    await seed(r.inner, "/a/b/c", { owner: "bob" });
    body(r);
    await put(r, "a:v");
    const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
    await assertProblem(res, 409, "ancestor-claim");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    assert.equal(await members(r, "/a/b"), undefined, "the held create did not land");
    assert.deepEqual(await members(r, "/x/z"), { k: 1 }, "the commit made at the call stays");
  });

  it("commits when the objects below are the caller's own", async () => {
    const r = await world();
    await seed(r.inner, "/a/b/c", { owner: "alice" });
    body(r);
    await put(r, "a:v");
    const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
    assert.equal(res.status, 200);
    assert.deepEqual(await members(r, "/a/b"), { n: 2 });
  });

  it("commits under implicit binding whoever owns the objects below", async () => {
    const r = await world({ objectBinding: "implicit" });
    await seed(r.inner, "/a/b/c", { owner: "bob" });
    body(r);
    await put(r, "a:v");
    const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
    assert.equal(res.status, 200);
    assert.deepEqual(await members(r, "/a/b"), { n: 2 });
  });
});

describe("core-owned /@shared records never trip the guard", () => {
  it("a shared record written above another shared record is committed", async () => {
    const decls = [
      { pattern: "a", name: "c", scope: "shared", acl: { write: ["public"] } },
      { pattern: "a/b", name: "c", scope: "shared", acl: { write: ["public"] } },
    ];
    const r = await world({ dataProperties: decls });
    await seed(r.inner, "/a/b", { owner: "alice", members: {}, policy: OPEN });
    r.use(async (o) => {
      await o.set?.("c", json("1"));
      return "done";
    });
    await put(r, "a/b:w");
    await put(r, "a:v");
    // /@shared/a/b first, then /@shared/a above it: its owner is not the caller
    assert.equal((await run(r, "a/b:w")).status, 200);
    assert.ok(await r.inner.getObject("/@shared/a/b"), "the lower shared record exists");
    assert.equal((await run(r, "a:v")).status, 200);
    assert.ok(await r.inner.getObject("/@shared/a"), "the upper shared record exists");
  });
});

// #404: the write of a caller who may not read an existing object answers what a free path answers, and a create at a
// free path above a foreign object is ancestor-claim; a not-found here would tell the hidden object from an absent one.
describe("a non-reader's setAt gets the free path's ancestor-claim (#404)", () => {
  const HIDDEN = { read: ["owner"], write: ["owner"] };

  it("a hidden object with an object below that bob does not own answers as a free path with one does", async () => {
    const r = await world();
    await seed(r.inner, "/x", { owner: "alice", policy: HIDDEN });
    await seed(r.inner, "/x/y", { owner: "alice" });
    await seed(r.inner, "/w/y", { owner: "alice" });
    r.use(async (o) => [
      (await refusal(() => o.setAt?.("w", "k", json("1")))).code, // the free path
      (await refusal(() => o.setAt?.("x", "k", json("1")))).code, // the hidden object
    ]);
    await putRaw(r, "a:v");
    const res = await run(r, "a:v", "bob");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    assert.deepEqual(res.out, ["ancestor-claim", "ancestor-claim"]);
    assert.deepEqual(await members(r, "/x"), { n: 1 }, "the hidden object is untouched");
    assert.equal(await members(r, "/w"), undefined, "nothing was created");
  });

  it("control: with nothing foreign below, the hidden object is not-found and the free path is ok", async () => {
    const r = await world();
    await seed(r.inner, "/x", { owner: "alice", policy: HIDDEN });
    r.use(async (o) => [
      (await refusal(() => o.setAt?.("w", "k", json("1")))).code,
      (await refusal(() => o.setAt?.("x", "k", json("1")))).code,
    ]);
    await putRaw(r, "a:v");
    assert.deepEqual((await run(r, "a:v", "bob")).out, ["ok", "not-found"]);
  });
});

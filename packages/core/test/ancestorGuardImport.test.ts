// ADR 0027 section 8, object import: an unbuffered setAt that would create an object above another principal's
// reports ancestor-claim to the verb as that write's error; a bound write that commits at return answers the frame
// 409 ancestor-claim and earlier commits stay (ADR 0013). Core-owned /@shared records are outside the guard.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";
import { json, type Obj, objectRig, refusal, run, seed, text } from "./object.helpers.ts";
import { PAIR, rigWith, sRig, verbOf } from "./setSubject.helpers.ts";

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
    await putRaw(r, "a:v", { policy: { execute: "public" } });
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
    await putRaw(r, "a:v", { policy: { execute: "public" } });
    assert.deepEqual((await run(r, "a:v", "bob")).out, ["ok", "not-found"]);
  });
});

// #404: the rest of the non-reader rule in the import tier. A hidden path answers what a free path answers for every
// refusal that does not depend on what is stored there; each case reads the free-path answer in the same verb run.
describe("a non-reader's import write gets the free path's answer (#404)", () => {
  const HIDDEN = { read: ["owner"], write: ["owner"] };

  it("setAtIf expecting none runs the ancestor guard, as a free path does", async () => {
    const r = await world();
    await seed(r.inner, "/x", { owner: "alice", policy: HIDDEN });
    await seed(r.inner, "/x/y", { owner: "alice" });
    await seed(r.inner, "/w/y", { owner: "alice" });
    r.use(async (o) => [
      (await refusal(() => o.setAtIf?.("w", "k", json("1"), undefined))).code, // the free path
      (await refusal(() => o.setAtIf?.("x", "k", json("1"), undefined))).code, // the hidden object
    ]);
    await putRaw(r, "a:v", { policy: { execute: "public" } });
    const res = await run(r, "a:v", "bob");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    assert.deepEqual(res.out, ["ancestor-claim", "ancestor-claim"]);
    assert.deepEqual(await members(r, "/x"), { n: 1 }, "the hidden object is untouched");
  });

  it("control: setAtIf expecting none with nothing foreign below is ok at a free path and not-found at the hidden one", async () => {
    const r = await world();
    await seed(r.inner, "/x", { owner: "alice", policy: HIDDEN });
    r.use(async (o) => [
      (await refusal(() => o.setAtIf?.("w", "k", json("1"), undefined))).code,
      (await refusal(() => o.setAtIf?.("x", "k", json("1"), undefined))).code,
    ]);
    await putRaw(r, "a:v", { policy: { execute: "public" } });
    assert.deepEqual((await run(r, "a:v", "bob")).out, ["ok", "not-found"]);
  });

  // The guard comes before the quota at a free path, so a full caller still learns the claim first.
  it("a full caller gets ancestor-claim before the quota at the hidden path, as at a free path", async () => {
    const r = await world({ ownerQuota: { objects: 0 } });
    await seed(r.inner, "/x", { owner: "alice", policy: HIDDEN });
    await seed(r.inner, "/x/y", { owner: "alice" });
    await seed(r.inner, "/w/y", { owner: "alice" });
    r.use(async (o) => [
      (await refusal(() => o.setAt?.("w", "k", json("1")))).code,
      (await refusal(() => o.setAt?.("x", "k", json("1")))).code,
    ]);
    await putRaw(r, "a:v", { policy: { execute: "public" } });
    const res = await run(r, "a:v", "bob");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    assert.deepEqual(res.out, ["ancestor-claim", "ancestor-claim"]);
  });

  // An HTTP verb's buffered writes: the free path refuses past the frame's limits, so the hidden path must too.
  describe("buffered writes past the frame's limits", () => {
    const hold = async (
      opts: Parameters<typeof objectRig>[0],
      steps: (o: never) => Promise<string[]>,
    ) => {
      const r = objectRig({ http: true, ...opts });
      await seed(r.inner, "/a/b", { members: { n: 1 } });
      await seed(r.inner, "/hid/x", { owner: "carol", policy: HIDDEN });
      const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
      assert.equal(d.status, 201, await d.clone().text());
      let seen: string[] = [];
      r.use(async (o, c) => {
        seen = await steps(o as never);
        (c.opts.imports as { response: { setStatus(n: number): unknown } }).response.setStatus(201);
        return "made";
      });
      await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
      return seen;
    };
    type O = { setAt?: (p: string, k: string, v: ReturnType<typeof text>) => unknown };

    it("the 64-path count: hidden and free both answer object-too-large", async () => {
      const seen = await hold({}, async (o: O) => {
        for (let i = 0; i < 64; i++) await o.setAt?.(`h/p${i}`, "v", text("1"));
        return [
          (await refusal(() => o.setAt?.("free/x", "v", text("1")))).code,
          (await refusal(() => o.setAt?.("hid/x", "v", text("1")))).code,
        ];
      });
      assert.deepEqual(seen, ["object-too-large", "object-too-large"]);
    });

    it("the byte budget: hidden and free both answer object-too-large", async () => {
      const v = "x".repeat(60);
      const seen = await hold({ maxObjectBytes: 186 }, async (o: O) => {
        await o.setAt?.("h/a", "v", text(v));
        await o.setAt?.("h/b", "v", text(v));
        return [
          (await refusal(() => o.setAt?.("free/x", "v", text("")))).code,
          (await refusal(() => o.setAt?.("hid/x", "v", text("")))).code,
        ];
      });
      assert.deepEqual(seen, ["object-too-large", "object-too-large"]);
    });

    it("control: under both limits the free path buffers and the hidden path is not-found", async () => {
      const seen = await hold({}, async (o: O) => [
        (await refusal(() => o.setAt?.("free/x", "v", text("1")))).code,
        (await refusal(() => o.setAt?.("hid/x", "v", text("1")))).code,
      ]);
      assert.deepEqual(seen, ["ok", "not-found"]);
    });
  });

  // No provider means every caller is anonymous, and an anonymous write is forbidden at a free path.
  for (const binding of ["implicit", "strict"] as const) {
    it(`an anonymous setSubjectAt gets the free path's forbidden at a hidden path, under ${binding} binding`, async () => {
      const r = rigWith(PAIR, { configured: false, objectBinding: binding });
      await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
      await seed(r.inner, "/hid/x", { owner: "alice", policy: HIDDEN });
      await verbOf(r, "a/b:v", null, [
        ["setSubjectAt", "free/x", "for"],
        ["setSubjectAt", "hid/x", "for"],
      ]);
      const out = (await run(r, "a/b:v", null)).out as { codes: string[] };
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
      assert.deepEqual(out.codes, ["forbidden", "forbidden"]);
    });
  }

  // The anonymous branches the unheld short-name test above never reaches. Each compares the hidden path with a live
  // free-path baseline, so the hidden answer is pinned to the free path's, not to a literal.
  const HTTP = {
    kind: "action",
    httpVerb: { requestHeaders: [], produces: [], redirects: "none" },
  };
  // An HTTP verb holds every write until return; it sets a subject at a free and at a hidden path.
  const heldPair = async (max: number | undefined, name: string) => {
    const r = sRig(PAIR, {
      configured: false,
      http: true,
      ...(max ? { maxObjectBytes: max } : {}),
    });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
    await seed(r.inner, "/hid/x", { owner: "alice", policy: HIDDEN });
    await putRaw(r, "a/b:h", {
      owner: "alice",
      policy: { execute: ["public"] },
      declarations: HTTP,
    });
    let seen: string[] = [];
    r.use(async (o: Obj, c) => {
      seen = [
        (await refusal(() => o.setSubjectAt?.("free/x", name))).code,
        (await refusal(() => o.setSubjectAt?.("hid/x", name))).code,
      ];
      (c.opts.imports as { response: { setStatus(n: number): unknown } }).response.setStatus(201);
      return "made";
    });
    const res = await r.call("POST", "/a/b:h", { body: "x" });
    assert.equal(
      r.imports().length,
      1,
      "the verb ran (the intercept fired): " + (await res.clone().text()),
    );
    // The refusal must leave the verb's own answer; a frame-ending refusal would turn the hidden path into a 403.
    return [...seen, res.status] as [string, string, number];
  };

  it("a held anonymous setSubjectAt gets the free path's forbidden at a hidden path", async () => {
    const [free, hidden, status] = await heldPair(undefined, "for");
    assert.equal(free, "forbidden");
    assert.equal(hidden, free);
    assert.equal(status, 201);
  });

  it("a held anonymous name too big for an object gets the free path's forbidden at a hidden path", async () => {
    const [free, hidden, status] = await heldPair(64, "n".repeat(60));
    assert.equal(free, "forbidden");
    assert.equal(hidden, free);
    assert.equal(status, 201);
  });

  it("an unheld anonymous name too big for an object gets the free path's forbidden at a hidden path", async () => {
    const r = rigWith(PAIR, { configured: false, maxObjectBytes: 64 });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN });
    await seed(r.inner, "/hid/x", { owner: "alice", policy: HIDDEN });
    const n = "n".repeat(60);
    await verbOf(r, "a/b:v", null, [
      ["setSubjectAt", "free/x", n],
      ["setSubjectAt", "hid/x", n],
    ]);
    const out = (await run(r, "a/b:v", null)).out as { codes: string[] };
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    assert.equal(out.codes[0], "forbidden");
    assert.equal(out.codes[1], out.codes[0]);
  });
});

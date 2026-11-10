import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bodyOf, isPrivate, PATH, rig, seed, snapshot, varyHas } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";

// §non-reader: a caller who may not read gets, to the byte, what the same request gets at a path that
// holds no object; where that would be a success it is the 404 a GET of an absent path gets.
// Two cores with the same path, one holding an object: the only difference is the stored data.
const hidden = [
  {
    owner: "alice",
    members: { n: 1 },
    policy: { read: ["owner"], write: ["public"], delete: ["public"] },
  },
  // other data, owner and size: the answer must not move with any of it
  {
    owner: "zed",
    members: { big: "x".repeat(50_000), list: [1, 2, 3] },
    policy: { read: ["sub:zed"], write: ["public"], delete: ["public"] },
  },
  // a non-public read the caller does not match, with a public write: only read decides the answer
  {
    owner: "alice",
    members: { n: 1 },
    policy: { read: ["role:x"], write: ["public"], delete: ["public"] },
  },
];

const preconds: [string, Record<string, string>][] = [
  ["no precondition", {}],
  ["If-Match: *", { "if-match": "*" }],
  ["If-Match: a tag", { "if-match": '"x"' }],
  ["If-None-Match: *", { "if-none-match": "*" }],
  ["If-None-Match: a tag", { "if-none-match": '"x"' }],
];

describe("a non-reader's answer equals the absent-path answer", () => {
  for (const [i, obj] of hidden.entries()) {
    for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
      for (const [pname, headers] of preconds) {
        it(`#${i} ${method}, ${pname}`, async () => {
          const withObj = rig();
          await seed(withObj.inner, PATH, obj as never);
          const empty = rig();
          const init = { as: "bob", headers, ...(method === "PUT" ? { body: { n: 2 } } : {}) };

          const got = await snapshot(await withObj.call(method, PATH, init));
          const absent = await snapshot(await empty.call(method, PATH, init));

          // Where the request would succeed at a free path, the answer is the 404 of a GET there.
          const expected =
            absent.status < 300 || absent.status === 304
              ? await snapshot(await rig().call("GET", PATH, { as: "bob" }))
              : absent;
          const want = method === "HEAD" ? { ...expected, body: "" } : expected;
          assert.deepEqual(got, want);
          assert.ok(
            got.headers.every(([k]) => k !== "etag"),
            "no ETag of the stored object",
          );
          assert.ok(got.status >= 400, `status ${got.status}`);
          if (got.status === 404) {
            const h = new Headers(got.headers);
            assert.ok(isPrivate({ headers: h } as Response), "data-plane 404 is private");
            assert.ok(varyHas({ headers: h } as Response, "authorization"));
          }

          // The would-be create did not happen, and nothing stored changed.
          const after = await withObj.inner.getObject(PATH);
          assert.deepEqual(after?.members, obj.members);
          assert.equal(after?.owner, obj.owner);
          assert.ok(
            !withObj.spy.calls.includes("putObject") && !withObj.spy.calls.includes("deleteObject"),
          );
        });
      }
    }
  }

  it("the plain cases are the not-found answers (anchors the loop above to real statuses)", async () => {
    const r = rig();
    await seed(r.inner, PATH, hidden[0] as never);
    await assertProblem(await r.call("GET", PATH, { as: "bob" }), 404, "not-found");
    await assertProblem(await r.call("PUT", PATH, { as: "bob", body: { n: 2 } }), 404, "not-found");
    await assertProblem(await r.call("DELETE", PATH, { as: "bob" }), 404, "not-found");
    const absent = rig();
    await assertProblem(
      await absent.call("PUT", PATH, { as: "bob", body: { n: 2 }, headers: { "if-match": '"x"' } }),
      412,
      "precondition-failed",
    );
    await assertProblem(
      await absent.call("DELETE", PATH, { as: "bob", headers: { "if-match": '"x"' } }),
      412,
      "precondition-failed",
    );
  });

  it("an oversized body gets the absent path's answer, whatever is stored", async () => {
    const big = bodyOf(1025);
    const withObj = rig({ maxObjectBytes: 1024 });
    await seed(withObj.inner, PATH, hidden[0] as never);
    const a = await snapshot(await withObj.call("PUT", PATH, { as: "bob", body: big }));
    const b = await snapshot(
      await rig({ maxObjectBytes: 1024 }).call("PUT", PATH, { as: "bob", body: big }),
    );
    assert.equal(a.status, 413);
    assert.deepEqual(a, b);
  });

  it("reads no members: one access read and nothing else, so cost does not follow the object's size", async () => {
    const r = rig();
    await seed(r.inner, PATH, hidden[1] as never);
    r.spy.calls.length = 0;
    await r.call("PUT", PATH, { as: "bob", body: { n: 2 }, headers: { "if-none-match": "*" } });
    await r.call("DELETE", PATH, { as: "bob", headers: { "if-match": '"x"' } });
    assert.deepEqual(r.spy.calls, ["getAccess", "getAccess"]);
  });

  it("the caller who may read the same object still gets 403, so the loop above separates the two", async () => {
    const r = rig();
    await seed(r.inner, PATH, {
      owner: "alice",
      policy: { read: ["public"], write: ["owner"], delete: ["owner"] },
    });
    await assertProblem(await r.call("PUT", PATH, { as: "bob", body: { n: 2 } }), 403, "forbidden");
    await assertProblem(await r.call("DELETE", PATH, { as: "bob" }), 403, "forbidden");
  });

  it("a non-reader who has write authority is still refused: PUT never creates or replaces", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: { read: ["owner"], write: ["public"] } });
    const res = await r.call("PUT", PATH, { as: "bob", body: { n: 99 } });
    assert.equal(res.status, 404);
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
  });

  it("a non-reader with delete authority cannot delete either", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: { read: ["owner"], delete: ["public"] } });
    assert.equal((await r.call("DELETE", PATH, { as: "bob" })).status, 404);
    assert.ok(await r.inner.getObject(PATH));
  });

  it("holds without getAccess too (the store reads the whole object)", async () => {
    const strip = (inner: import("../src/index.ts").ObjectStore) => {
      const { getAccess: _g, ...rest } = inner;
      return rest;
    };
    const withObj = rig({ objects: strip });
    await seed(withObj.inner, PATH, hidden[0] as never);
    const a = await snapshot(await withObj.call("PUT", PATH, { as: "bob", body: { n: 2 } }));
    const b = await snapshot(await rig({ objects: strip }).call("GET", PATH, { as: "bob" }));
    assert.equal(a.status, 404);
    assert.deepEqual(a, b);
    assert.ok(!withObj.spy.calls.includes("putObject"));
  });
});

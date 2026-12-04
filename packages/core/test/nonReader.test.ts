import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  bodyOf,
  isPrivate,
  PATH,
  rig,
  SHARED_KEY,
  seed,
  snapshot,
  tagNow,
  varyHas,
} from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";

// §non-reader: a caller who may not read gets, to the byte, what the same request gets at a path that
// holds no object; where that would be a success it is the 404 a GET of an absent path gets.
// Two cores with the same path, one holding an object: the only difference is the stored data.
// Only a REFUSED write or delete gets that answer: an authorized one proceeds (see the drop-box block).
const hidden = [
  {
    owner: "alice",
    members: { n: 1 },
    policy: { read: ["owner"], write: ["owner"], delete: ["owner"] },
  },
  // other data, owner and size: the answer must not move with any of it
  {
    owner: "zed",
    members: { big: "x".repeat(50_000), list: [1, 2, 3] },
    policy: { read: ["sub:zed"], write: ["sub:zed"], delete: ["sub:zed"] },
  },
  // a read the caller does not match, and writes and deletes the caller does not match either
  {
    owner: "alice",
    members: { n: 1 },
    policy: { read: ["role:x"], write: ["role:x"], delete: ["role:x"] },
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
    // an unconditional DELETE of an absent path is 404, and RFC 9110 13.2.1 puts the 404 before If-Match
    await assertProblem(
      await absent.call("DELETE", PATH, { as: "bob", headers: { "if-match": '"x"' } }),
      404,
      "not-found",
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

  it("reads no members: an access read and the free path's ancestor check only, so cost does not follow the object's size", async () => {
    const r = rig();
    await seed(r.inner, PATH, hidden[1] as never);
    r.spy.calls.length = 0;
    await r.call("PUT", PATH, { as: "bob", body: { n: 2 }, headers: { "if-none-match": "*" } });
    await r.call("DELETE", PATH, { as: "bob", headers: { "if-match": '"x"' } });
    // The PUT runs the free path's ancestor guard (one foreignBelow, independent of the stored object); no member read.
    assert.deepEqual(r.spy.calls, ["getAccess", "foreignBelow", "getAccess"]);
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
});

// §non-reader: a request the caller is authorized to make proceeds whether or not the caller may read.
describe("an authorized non-reader proceeds (drop-box)", () => {
  const dropBox = {
    owner: "alice",
    policy: { read: ["owner"], write: ["public"], delete: ["public"] },
  };

  it("PUT merges: 200, a member the body leaves out is kept unread, and the owner is kept", async () => {
    const r = rig();
    await seed(r.inner, PATH, { ...dropBox, members: { n: 1, m: 2 } });
    const res = await r.call("PUT", PATH, { as: "bob", body: { n: 99 } });
    assert.equal(res.status, 200);
    // the body is what bob sent: the kept member he may not read is not echoed, and there is no tag
    assert.deepEqual(await res.json(), { n: 99 });
    assert.equal(res.headers.get("etag"), null);
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, { n: 99, m: 2 });
    assert.equal(got?.owner, "alice");
  });

  it("a non-owner claiming $owner or setting $policy gets the free-path answer, nothing written", async () => {
    const r = rig();
    await seed(r.inner, PATH, { ...dropBox, members: { n: 1 } });
    const want = await snapshot(await rig().call("GET", PATH, { as: "bob" }));
    for (const body of [{ $owner: "bob", n: 3 }, { $policy: { read: "public" } }]) {
      assert.deepEqual(await snapshot(await r.call("PUT", PATH, { as: "bob", body })), want);
    }
    // Naming someone else is 403 at a free path too, so the answers still match.
    const other = { $owner: "alice", n: 3 };
    await assertProblem(await r.call("PUT", PATH, { as: "bob", body: other }), 403, "forbidden");
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
  });

  // §non-reader: the server MUST NOT send that caller the object's ETag (restact-conformance
  // AUTHZ/NONREADER-PRECONDITION).
  it("PUT by a non-reader carries no ETag; the owner's PUT does", async () => {
    const r = rig();
    await seed(r.inner, PATH, dropBox);
    const res = await r.call("PUT", PATH, { as: "bob", body: { n: 99 } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("etag"), null);
    const own = await r.call("PUT", PATH, { as: "alice", body: { n: 100 } });
    assert.equal(own.status, 200);
    assert.ok(own.headers.get("etag"));
  });

  it("PUT creates at a free path: 201", async () => {
    assert.equal((await rig().call("PUT", PATH, { as: "bob", body: { n: 1 } })).status, 201);
  });

  it("DELETE removes: 204", async () => {
    const r = rig();
    await seed(r.inner, PATH, dropBox);
    assert.equal((await r.call("DELETE", PATH, { as: "bob" })).status, 204);
    assert.equal(await r.inner.getObject(PATH), undefined);
  });

  it("write authority alone does not let the caller read or delete", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: { read: ["owner"], write: ["public"] } });
    await assertProblem(await r.call("GET", PATH, { as: "bob" }), 404, "not-found");
    await assertProblem(await r.call("DELETE", PATH, { as: "bob" }), 404, "not-found");
    assert.ok(await r.inner.getObject(PATH));
  });

  // Interim rule (spec question pending): no representation is visible to a non-reader, so If-Match never matches.
  it("If-Match never matches for a caller who may not read: 412 and nothing written", async () => {
    for (const method of ["PUT", "DELETE"]) {
      for (const tag of ["*", "current"]) {
        const r = rig();
        await seed(r.inner, PATH, dropBox);
        const res = await r.call(method, PATH, {
          as: "bob",
          headers: { "if-match": tag === "*" ? tag : await tagNow(r, PATH, "alice") },
          ...(method === "PUT" ? { body: { n: 2 } } : {}),
        });
        await assertProblem(res, 412, "precondition-failed");
        assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 }, `${method} ${tag}`);
        assert.ok(!r.spy.calls.includes("putObject") && !r.spy.calls.includes("deleteObject"));
        // control: without the header the same caller is authorized, so the 412 is the precondition's doing
        const plain = await r.call(method, PATH, {
          as: "bob",
          ...(method === "PUT" ? { body: { n: 2 } } : {}),
        });
        assert.ok(
          plain.status === 200 || plain.status === 204,
          `control ${method} ${plain.status}`,
        );
      }
    }
  });

  it("If-None-Match: * is judged against existence as usual: 412 on an existing object, 201 on a free path", async () => {
    const r = rig();
    await seed(r.inner, PATH, dropBox);
    const h = { "if-none-match": "*" };
    await assertProblem(
      await r.call("PUT", PATH, { as: "bob", body: { n: 2 }, headers: h }),
      412,
      "precondition-failed",
    );
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
    assert.equal(
      (await rig().call("PUT", PATH, { as: "bob", body: { n: 2 }, headers: h })).status,
      201,
    );
  });
});

describe("a non-reader's refused write", () => {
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

// #71: the owner's `$policy` is judged on ownership alone, so an owner left out of read and write still manages it
// (draft l.892-894, l.969-970), and the answer reveals nothing of the object.
describe("an owner who may neither read nor write", () => {
  const locked = {
    owner: "alice",
    members: { n: 1 },
    policy: { read: ["sub:bob"], write: ["sub:bob"], delete: ["sub:bob"] },
  };
  const next = { read: ["owner"], write: ["owner"] };

  it("a $policy-only PUT lands: 204, no body, no ETag, members kept", async () => {
    const r = rig();
    await seed(r.inner, PATH, locked);
    const res = await r.call("PUT", PATH, { as: "alice", body: { $policy: next } });
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
    assert.equal(res.headers.get("etag"), null, "the owner may not read, so no tag is sent");
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, { n: 1 });
    assert.deepEqual(got?.policy, next);
  });

  it("$policy beside a member is 404 and stores nothing", async () => {
    const r = rig();
    await seed(r.inner, PATH, locked);
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: { n: 2, $policy: next } }),
      404,
      "not-found",
    );
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, { n: 1 });
    assert.deepEqual(got?.policy, locked.policy);
    assert.ok(!r.spy.calls.includes("putObject"));
  });

  it("$owner beside $policy is 404 and stores nothing", async () => {
    const r = rig();
    await seed(r.inner, PATH, locked);
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: { $owner: "alice", $policy: next } }),
      404,
      "not-found",
    );
    assert.deepEqual((await r.inner.getObject(PATH))?.policy, locked.policy);
    assert.ok(!r.spy.calls.includes("putObject"));
  });

  it("the tag is never compared: If-Match with the current tag is 412, If-None-Match with it is 204 and no ETag", async () => {
    const a = rig({ etagKey: SHARED_KEY });
    await seed(a.inner, PATH, locked);
    const tag = await tagNow(a, PATH, "bob");
    await assertProblem(
      await a.call("PUT", PATH, {
        as: "alice",
        body: { $policy: next },
        headers: { "if-match": tag },
      }),
      412,
      "precondition-failed",
    );
    assert.deepEqual((await a.inner.getObject(PATH))?.policy, locked.policy);
    const b = rig({ etagKey: SHARED_KEY });
    await seed(b.inner, PATH, locked);
    const res = await b.call("PUT", PATH, {
      as: "alice",
      body: { $policy: next },
      headers: { "if-none-match": tag },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("etag"), null);
  });

  it("a refused If-Match never reads the object: 412 even when the store cannot be read", async () => {
    const r = rig({
      objects: (inner) => ({
        ...inner,
        getObject: async () => {
          throw new Error("store down");
        },
      }),
    });
    await seed(r.inner, PATH, locked);
    await assertProblem(
      await r.call("PUT", PATH, {
        as: "alice",
        body: { $policy: next },
        headers: { "if-match": '"not-a-real-tag"' },
      }),
      412,
      "precondition-failed",
    );
    assert.ok(!r.spy.calls.includes("putObject"));
  });

  it("a non-owner's $policy-only PUT is still the free-path 404 and stores nothing", async () => {
    const r = rig();
    await seed(r.inner, PATH, { ...locked, policy: { read: ["role:x"], write: ["public"] } });
    const want = await snapshot(await rig().call("GET", PATH, { as: "carol" }));
    const got = await snapshot(await r.call("PUT", PATH, { as: "carol", body: { $policy: next } }));
    assert.deepEqual(got, want);
    assert.equal(got.status, 404);
    assert.ok(!r.spy.calls.includes("putObject"));
  });

  it("the answer carries nothing of the members, even when the stored object is large", async () => {
    const r = rig();
    await seed(r.inner, PATH, {
      ...locked,
      members: { secret: "s3cret", pad: "x".repeat(50_000) },
    });
    const res = await r.call("PUT", PATH, { as: "alice", body: { $policy: next } });
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
    assert.equal(res.headers.get("etag"), null);
  });
});

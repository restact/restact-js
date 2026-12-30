import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Stored } from "../src/index.ts";
import { over } from "./cascade.helpers.ts";
import {
  bodyOf,
  isPrivate,
  ok,
  PATH,
  rig,
  seed,
  snapshot,
  tagNow,
  varyHas,
} from "./dataPlane.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";

// `n` containers in all: the top-level object holds arrays nested to the depth asked for.
const deep = (n: number) => `{"a":${"[".repeat(n - 1)}1${"]".repeat(n - 1)}}`;

const members = { name: "Fido", age: 3, tags: ["a", "b"] };

describe("GET, HEAD", () => {
  it("returns the members as JSON with a strong HMAC ETag", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members });
    const res = await r.call("GET", PATH, { as: "bob" });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^application\/(restact\+)?json/);
    assert.deepEqual(await res.json(), members);
    const tag = res.headers.get("etag") ?? "";
    assert.doesNotMatch(tag, /^W\//, "strong");
    // lowercase hex HMAC-SHA-256, quoted
    assert.match(tag, /^"[0-9a-f]{64}"$/);
  });

  it("gives the same tag for the same data whatever the key order, and another tag for other data", async () => {
    const a = rig({ etagKey: "same-key-padded-to-32-bytes-or-more" });
    const b = rig({ etagKey: "same-key-padded-to-32-bytes-or-more" });
    const v = await seed(a.inner, PATH, { members: { x: 1, y: 2 } });
    await seed(b.inner, PATH, { members: { y: 2, x: 1 } });
    const ta = (await a.call("GET", PATH)).headers.get("etag");
    assert.ok(ta);
    assert.equal((await b.call("GET", PATH)).headers.get("etag"), ta);
    const now = (await a.inner.getObject(PATH)) as Stored;
    await a.inner.putObject?.(PATH, { ...now, members: { x: 1, y: 3 } }, v);
    const changed = await a.call("GET", PATH);
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.get("etag"), ta);
  });

  it("never returns $policy, $owner or the store's version", async () => {
    const r = rig();
    const version = await seed(r.inner, PATH, { policy: { read: ["public"] } });
    const res = await r.call("GET", PATH);
    const text = await res.text();
    assert.doesNotMatch(text, /\$policy|\$owner|alice/);
    assert.ok(!text.includes(version) && !(res.headers.get("etag") ?? "").includes(`"${version}"`));
  });

  it("HEAD has the GET status and fields and no body", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members });
    const g = await r.call("GET", PATH);
    const h = await r.call("HEAD", PATH);
    assert.equal(h.status, 200);
    assert.equal(h.headers.get("etag"), g.headers.get("etag"));
    assert.equal(await h.text(), "");
  });

  it("a matching If-None-Match is 304 with the ETag, for GET and HEAD", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members });
    const tag = await tagNow(r);
    for (const m of ["GET", "HEAD"]) {
      const res = await r.call(m, PATH, { headers: { "if-none-match": tag } });
      assert.equal(res.status, 304);
      assert.equal(res.headers.get("etag"), tag);
    }
  });

  it("If-Match on GET and HEAD: a mismatch is 412, a match or * is 200 (RFC 9110 13.1.1)", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members });
    const tag = await tagNow(r);
    for (const m of ["GET", "HEAD"]) {
      const bad = await r.call(m, PATH, { headers: { "if-match": '"nope"' } });
      if (m === "GET") await assertProblem(bad, 412, "precondition-failed");
      else assert.equal(bad.status, 412);
      assert.equal((await r.call(m, PATH, { headers: { "if-match": tag } })).status, 200);
      assert.equal((await r.call(m, PATH, { headers: { "if-match": "*" } })).status, 200);
    }
  });

  it("an absent path is 404 not-found, with no ETag", async () => {
    const r = rig();
    const res = await r.call("GET", "/nope");
    await assertProblem(res, 404, "not-found");
    assert.equal(res.headers.get("etag"), null);
  });
});

describe("caching fields on caller-dependent answers (ADR 0006)", () => {
  const idf = ["authorization", "cookie"];
  for (const m of ["GET", "HEAD"]) {
    it(`${m} of an object only some principals may read is private and varies on the identity fields`, async () => {
      const r = rig({ identityFields: idf });
      await seed(r.inner, PATH, { policy: { read: ["owner"] } });
      const res = await r.call(m, PATH, { as: "alice" });
      assert.equal(res.status, 200);
      assert.ok(isPrivate(res), `cache-control: ${res.headers.get("cache-control")}`);
      for (const f of ["authorization", "cookie"])
        assert.ok(varyHas(res, f), `vary: ${res.headers.get("vary")}`);
    });
  }

  it("GET 412 on an object only some principals may read is private and varies too", async () => {
    const r = rig({ identityFields: idf });
    await seed(r.inner, PATH, { policy: { read: ["owner"] } });
    const res = await r.call("GET", PATH, { as: "alice", headers: { "if-match": '"stale"' } });
    assert.equal(res.status, 412);
    assert.ok(isPrivate(res), `cache-control: ${res.headers.get("cache-control")}`);
    for (const f of ["authorization", "cookie"]) assert.ok(varyHas(res, f));
  });

  const four04: [string, string, string, unknown?][] = [
    ["GET of an absent path", "GET", "/nope"],
    ["HEAD of an absent path", "HEAD", "/nope"],
    ["DELETE of an absent path", "DELETE", "/nope"],
    ["GET by a non-reader", "GET", PATH],
    ["HEAD by a non-reader", "HEAD", PATH],
    ["PUT by a non-reader", "PUT", PATH, { n: 2 }],
    ["DELETE by a non-reader", "DELETE", PATH],
  ];
  for (const [name, method, path, body] of four04) {
    it(`${name}: the 404 is private and varies on the identity fields`, async () => {
      const r = rig({ identityFields: idf });
      // write and delete refuse bob: an authorized non-reader proceeds instead (nonReader.test.ts)
      await seed(r.inner, PATH, {
        policy: { read: ["owner"], write: ["owner"], delete: ["owner"] },
      });
      const res = await r.call(method, path, { as: "bob", ...(body ? { body } : {}) });
      assert.equal(res.status, 404);
      assert.ok(isPrivate(res), `cache-control: ${res.headers.get("cache-control")}`);
      for (const f of ["authorization", "cookie"]) assert.ok(varyHas(res, f));
    });
  }
});

describe("PUT: create, replace, ownership", () => {
  it("creates with the caller as owner, returns the new ETag, and stores the members", async () => {
    const r = rig();
    const res = await r.call("PUT", PATH, { as: "alice", body: members });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("etag"), await tagNow(r));
    const got = await r.inner.getObject(PATH);
    assert.equal(got?.owner, "alice");
    assert.deepEqual(got?.members, members);
    assert.deepEqual(await (await r.call("GET", PATH, { as: "alice" })).json(), members);
  });

  it("creating passes create-only (ifVersion null) to the store", async () => {
    const seen: (string | null)[] = [];
    const r = rig({
      objects: (i) => ({
        ...i,
        putObject: (p, n, v) => {
          seen.push(v);
          return i.putObject?.(p, n, v) as string;
        },
      }),
    });
    await r.call("PUT", PATH, { as: "alice", body: members });
    assert.deepEqual(seen, [null]);
  });

  it("replaces with the version the access read returned, and keeps the owner", async () => {
    const seen: (string | null)[] = [];
    const r = rig({
      objects: (i) => ({
        ...i,
        putObject: (p, n, v) => {
          seen.push(v);
          return i.putObject?.(p, n, v) as string;
        },
      }),
    });
    const v = await seed(r.inner, PATH, {
      owner: "alice",
      policy: { read: ["public"], write: ["public"] },
    });
    const res = await r.call("PUT", PATH, { as: "bob", body: { n: 9 } });
    assert.equal(res.status, 200, "a replace is 200, not 201");
    assert.equal(res.headers.get("etag"), await tagNow(r, PATH, "bob"));
    assert.deepEqual(seen, [v]);
    const got = await r.inner.getObject(PATH);
    assert.equal(got?.owner, "alice", "first writer owns, whoever writes later");
    assert.deepEqual(got?.members, { n: 9 });
  });

  // ADR 0018 section 5 supersedes ADR 0005's full replace.
  it("is a merge: a member the body leaves out is kept, and a named one is overwritten", async () => {
    const r = rig();
    await r.call("PUT", PATH, { as: "alice", body: { a: 1, b: 2 } });
    const res = await r.call("PUT", PATH, { as: "alice", body: { a: 3 } });
    assert.equal(res.status, 200);
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { a: 3, b: 2 });
  });

  it("an anonymous creator on an open server owns as the anonymous identity", async () => {
    const r = rig({ configured: false });
    assert.ok(ok(await r.call("PUT", PATH, { body: { a: 1 } })));
    assert.equal((await r.inner.getObject(PATH))?.owner, null);
    assert.ok(
      ok(await r.call("PUT", PATH, { body: { a: 2 } })),
      "owner matcher admits anonymous here",
    );
    await assertProblem(await r.call("PUT", PATH, { as: "bob", body: { a: 3 } }), 403, "forbidden");
  });

  it("the anonymous owner on an open server may set $policy", async () => {
    const r = rig({ configured: false });
    assert.ok(ok(await r.call("PUT", PATH, { body: { a: 1 } })));
    assert.equal(
      (await r.call("PUT", PATH, { body: { a: 2, $policy: { read: ["owner"] } } })).status,
      200,
    );
    assert.deepEqual((await r.inner.getObject(PATH))?.policy, { read: ["owner"] });
  });

  it("an authenticated non-owner may not set $policy on an object with no owner", async () => {
    const open = rig({ configured: false });
    await seed(open.inner, PATH, { owner: null });
    const body = { a: 2, $policy: { read: ["public"] } };
    const before = await open.inner.getObject(PATH);
    await assertProblem(await open.call("PUT", PATH, { as: "bob", body }), 403, "forbidden");
    assert.deepEqual(await open.inner.getObject(PATH), before);
    // configured: bob may not read, so the refusal is the free-path answer
    const conf = rig();
    await seed(conf.inner, PATH, { owner: null, policy: { read: ["owner"], write: ["public"] } });
    await assertProblem(await conf.call("PUT", PATH, { as: "bob", body }), 404, "not-found");
    assert.deepEqual((await conf.inner.getObject(PATH))?.policy, {
      read: ["owner"],
      write: ["public"],
    });
  });

  it("a reader without write authority gets 403 and nothing is written", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    await assertProblem(await r.call("PUT", PATH, { as: "bob", body: { n: 2 } }), 403, "forbidden");
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
    assert.ok(!r.spy.calls.includes("putObject"));
  });
});

describe("$policy and $owner on PUT", () => {
  it("an object created without $policy stores none and is its owner's alone", async () => {
    const r = rig();
    await r.call("PUT", PATH, { as: "alice", body: { n: 1 } });
    assert.equal((await r.inner.getObject(PATH))?.policy, undefined);
    assert.equal((await r.call("GET", PATH, { as: "alice" })).status, 200);
    await assertProblem(await r.call("GET", PATH, { as: "bob" }), 404, "not-found");
    await assertProblem(await r.call("PUT", PATH, { as: "bob", body: { n: 2 } }), 404, "not-found");
    await assertProblem(await r.call("DELETE", PATH, { as: "bob" }), 404, "not-found");
  });

  it("$policy sets the policy beside the members, not inside them", async () => {
    const r = rig();
    const policy = { read: ["owner"], write: ["owner"], delete: ["owner"] };
    assert.ok(ok(await r.call("PUT", PATH, { as: "alice", body: { n: 1, $policy: policy } })));
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.policy, policy);
    assert.deepEqual(got?.members, { n: 1 });
    assert.equal(
      (await r.call("GET", PATH, { as: "bob" })).status,
      404,
      "the new policy is enforced",
    );
    assert.deepEqual(await (await r.call("GET", PATH, { as: "alice" })).json(), { n: 1 });
  });

  it("a PUT without $policy keeps the stored policy", async () => {
    const r = rig();
    const policy = { read: ["owner"] };
    await seed(r.inner, PATH, { policy });
    assert.ok(ok(await r.call("PUT", PATH, { as: "alice", body: { n: 2 } })));
    assert.deepEqual((await r.inner.getObject(PATH))?.policy, policy);
  });

  it("a $policy the core cannot parse or does not know is 400 before any store call", async () => {
    for (const bad of [
      { read: ["bogus:x"] },
      { read: [42] },
      "public",
      { read: ["readers:a/b"] },
      { read: ["prop:a=b"] }, // not a matcher of the simple profile
      { read: ["public"], deny: { read: ["sub:bob"] } }, // deny rules: see policy.test.ts
    ]) {
      const r = rig();
      await assertProblem(
        await r.call("PUT", PATH, { as: "alice", body: { n: 1, $policy: bad } }),
        400,
        "invalid-input",
      );
      assert.deepEqual(r.spy.calls, []);
    }
  });

  it("the owner may replace the policy of an existing object", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice" });
    const policy = { read: ["owner"] };
    assert.ok(ok(await r.call("PUT", PATH, { as: "alice", body: { n: 2, $policy: policy } })));
    assert.deepEqual((await r.inner.getObject(PATH))?.policy, policy);
  });

  it("only the owner sets $policy: a non-owner who may read and write gets 403 and nothing is written", async () => {
    const r = rig();
    await seed(r.inner, PATH, {
      owner: "alice",
      policy: { read: ["public"], write: ["public"] },
    });
    const res = await r.call("PUT", PATH, {
      as: "bob",
      body: { n: 2, $policy: { read: ["public"], write: ["public"], delete: ["public"] } },
    });
    await assertProblem(res, 403, "forbidden");
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, { n: 1 });
    assert.deepEqual(got?.policy, { read: ["public"], write: ["public"] });
    assert.ok(!r.spy.calls.includes("putObject"));
    // control: the same non-owner's PUT without $policy is allowed, so the 403 above is about $policy
    assert.equal((await r.call("PUT", PATH, { as: "bob", body: { n: 3 } })).status, 200);
  });

  it("a non-owner who may not read gets the free-path answer for a $policy, and nothing is written", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", policy: { read: ["owner"], write: ["public"] } });
    const res = await snapshot(
      await r.call("PUT", PATH, { as: "bob", body: { n: 2, $policy: { read: ["public"] } } }),
    );
    const want = await snapshot(await rig().call("GET", PATH, { as: "bob" }));
    assert.deepEqual(res, want);
    assert.equal(res.status, 404);
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, { n: 1 });
    assert.deepEqual(got?.policy, { read: ["owner"], write: ["public"] });
  });

  it("$policy is stored with 'inherit: false' as sent, which grants and removes nothing", async () => {
    const r = rig();
    const policy = { read: ["owner"], inherit: false };
    assert.equal(
      (await r.call("PUT", PATH, { as: "alice", body: { n: 1, $policy: policy } })).status,
      201,
    );
    assert.deepEqual((await r.inner.getObject(PATH))?.policy, policy);
    assert.equal((await r.call("GET", PATH, { as: "bob" })).status, 404);
    assert.equal((await r.call("GET", PATH, { as: "alice" })).status, 200);
  });

  it("restating $owner as the owner is accepted and changes nothing", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice" });
    assert.ok(ok(await r.call("PUT", PATH, { as: "alice", body: { n: 2, $owner: "alice" } })));
    const got = await r.inner.getObject(PATH);
    assert.equal(got?.owner, "alice");
    assert.deepEqual(got?.members, { n: 2 }, "$owner is not stored as a member");
  });

  it("any other $owner from a reader is 403 and writes nothing, even one naming the caller", async () => {
    const r = rig();
    await seed(r.inner, PATH, {
      owner: "alice",
      policy: { read: ["public"], write: ["public"] },
    });
    for (const who of ["bob", "alice"]) {
      const res = await r.call("PUT", PATH, { as: who, body: { n: 2, $owner: "bob" } });
      await assertProblem(res, 403, "forbidden");
    }
    const got = await r.inner.getObject(PATH);
    assert.equal(got?.owner, "alice");
    assert.deepEqual(got?.members, { n: 1 });
  });

  it("a $owner that is neither null nor a string is 403 and writes nothing", async () => {
    for (const bad of [5, true, {}, [], ["alice"]]) {
      const r = rig();
      await seed(r.inner, PATH, { owner: "alice" });
      await assertProblem(
        await r.call("PUT", PATH, { as: "alice", body: { n: 2, $owner: bad } }),
        403,
        "forbidden",
      );
      assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 }, JSON.stringify(bad));
      assert.ok(!r.spy.calls.includes("putObject"));
    }
  });

  it("$policy has no owner member: any owner in it is 400, a restatement included (restactd)", async () => {
    for (const owner of [5, "alice", "bob"]) {
      const r = rig();
      await seed(r.inner, PATH, { policy: { read: ["owner"] } });
      const body = { n: 2, $policy: { read: ["owner"], owner } };
      await assertProblem(await r.call("PUT", PATH, { as: "alice", body }), 400, "invalid-input");
      const got = await r.inner.getObject(PATH);
      assert.deepEqual(got?.members, { n: 1 });
      assert.deepEqual(got?.policy, { read: ["owner"] });
    }
  });

  it("a null $owner is 400 whoever sends it, before any store call", async () => {
    for (const who of ["alice", "bob"]) {
      const r = rig();
      await seed(r.inner, PATH);
      await assertProblem(
        await r.call("PUT", PATH, { as: who, body: { $owner: null } }),
        400,
        "invalid-input",
      );
      assert.deepEqual(r.spy.calls, []);
    }
  });
});

describe("representation refusals (nothing written, no store call)", () => {
  const raw: [string, string][] = [
    ["a duplicate member name", '{"a":1,"a":2}'],
    ["a nested duplicate member name", '{"a":{"b":1,"b":2}}'],
    ["an integer above 2^53-1", '{"n":9007199254740993}'],
    ["an integer below -(2^53-1)", '{"n":-9007199254740992}'],
    ["a large integer inside an array", '{"n":[1,[9007199254740993]]}'],
    ["a non-finite number", '{"n":1e999}'],
    // a null member removes it now (putNull.test.ts); only a null for a reserved name stays refused
    ["a null $-prefixed member", '{"$x":null}'],
    ["a null @-prefixed member", '{"@x":null}'],
    ["a $-prefixed member", '{"$uid":"x"}'],
    ["an @-prefixed member", '{"@internal":1}'],
    ["a body that is not an object", "[1,2]"],
    ["a body that is not JSON", "{nope"],
    ["an empty body", ""],
    ["a lone high surrogate in a string", '{"s":"\\ud800"}'],
    ["a lone low surrogate in a string", '{"s":"\\udc00"}'],
    ["a high surrogate followed by a non-surrogate", '{"s":"\\ud800x"}'],
    ["a lone surrogate in a member name", '{"\\ud800":1}'],
    ["a lone surrogate in a nested string", '{"a":[{"b":"\\udfff"}]}'],
    ["nesting of 65 levels", deep(65)],
    ["nesting of 10000 levels", deep(10_000)],
  ];
  for (const [name, text] of raw) {
    it(`${name} is 400 invalid-input`, async () => {
      const r = rig();
      await seed(r.inner, PATH);
      const res = await r.call("PUT", PATH, {
        as: "alice",
        body: text,
        headers: { "content-type": "application/json" },
      });
      await assertProblem(res, 400, "invalid-input");
      assert.deepEqual(r.spy.calls, [], "refused before the store is read");
      assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
    });
  }

  it("a refusal that does not depend on stored data is the same for a non-reader and an absent path", async () => {
    const withObj = rig();
    await seed(withObj.inner, PATH, { policy: { read: ["owner"] } });
    const empty = rig();
    const init = { as: "bob", body: '{"a":1,"a":2}' };
    const a = await snapshot(await withObj.call("PUT", PATH, init));
    const b = await snapshot(await empty.call("PUT", PATH, init));
    assert.equal(a.status, 400);
    assert.deepEqual(a, b);
  });

  it("accepts the 2^53-1 boundary and stores an integral double as an integer and -0 as 0", async () => {
    const r = rig();
    const res = await r.call("PUT", PATH, {
      as: "alice",
      body: '{"max":9007199254740991,"d":2.0,"z":-0}',
    });
    assert.ok(ok(res), `status ${res.status}`);
    const m = (await r.inner.getObject(PATH))?.members as Record<string, number>;
    assert.equal(m.max, 9007199254740991);
    assert.equal(m.d, 2);
    assert.ok(Object.is(m.z, 0), "-0 is stored as 0");
  });

  it("nesting of 64 levels is accepted, and a valid surrogate pair is too", async () => {
    const r = rig();
    assert.equal((await r.call("PUT", PATH, { as: "alice", body: deep(64) })).status, 201);
    const p = rig();
    const res = await p.call("PUT", PATH, { as: "alice", body: '{"s":"\\ud83d\\ude00"}' });
    assert.equal(res.status, 201);
    assert.deepEqual((await p.inner.getObject(PATH))?.members, { s: "\u{1F600}" });
  });

  it("a string reads back as the same string", async () => {
    const r = rig();
    const s = 'héllo \u0000 😀 "q"';
    await r.call("PUT", PATH, { as: "alice", body: { s } });
    assert.deepEqual(await (await r.call("GET", PATH, { as: "alice" })).json(), { s });
  });

  it("object data over the per-object cap is 413 object-too-large and nothing is written", async () => {
    const r = rig({ maxObjectBytes: 1024 });
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: bodyOf(1025) }),
      413,
      "object-too-large",
    );
    assert.ok(!r.spy.calls.includes("putObject"));
    assert.equal(await r.inner.getObject(PATH), undefined);
  });

  it("data exactly at the cap is accepted", async () => {
    const r = rig({ maxObjectBytes: 1024 });
    assert.equal((await r.call("PUT", PATH, { as: "alice", body: bodyOf(1024) })).status, 201);
  });

  it("the default cap is 1 MiB", async () => {
    const r = rig();
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: bodyOf(1024 * 1024 + 1) }),
      413,
      "object-too-large",
    );
    assert.equal(await r.inner.getObject(PATH), undefined);
  });
});

describe("preconditions", () => {
  it("If-Match with the current ETag writes; a stale one is 412 precondition-failed and writes nothing", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members });
    const stale = await r.call("PUT", PATH, {
      as: "alice",
      body: { n: 2 },
      headers: { "if-match": '"nope"' },
    });
    await assertProblem(stale, 412, "precondition-failed");
    assert.deepEqual((await r.inner.getObject(PATH))?.members, members);
    const good = await r.call("PUT", PATH, {
      as: "alice",
      body: { n: 2 },
      headers: { "if-match": await tagNow(r) },
    });
    assert.ok(ok(good));
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { ...members, n: 2 });
  });

  it("If-Match: * writes an existing object and is 412 for an absent one", async () => {
    const r = rig();
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: { n: 1 }, headers: { "if-match": "*" } }),
      412,
      "precondition-failed",
    );
    assert.equal(await r.inner.getObject(PATH), undefined);
    await seed(r.inner, PATH);
    assert.ok(
      ok(await r.call("PUT", PATH, { as: "alice", body: { n: 2 }, headers: { "if-match": "*" } })),
    );
  });

  it("If-None-Match: * is create-only: it creates, then the second is 412 and changes nothing", async () => {
    const r = rig();
    const h = { "if-none-match": "*" };
    assert.ok(ok(await r.call("PUT", PATH, { as: "alice", body: { n: 1 }, headers: h })));
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: { n: 2 }, headers: h }),
      412,
      "precondition-failed",
    );
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
  });

  it("DELETE at an absent path with If-Match is 404, as without it (RFC 9110 13.2.1); PUT there is 412", async () => {
    const r = rig();
    const headers = { "if-match": '"x"' };
    await assertProblem(
      await r.call("DELETE", "/nope", { as: "alice", headers }),
      404,
      "not-found",
    );
    await assertProblem(
      await r.call("PUT", "/nope", { as: "alice", body: { n: 1 }, headers }),
      412,
      "precondition-failed",
    );
  });

  it("DELETE honours If-Match", async () => {
    const r = rig();
    await seed(r.inner, PATH, { members });
    await assertProblem(
      await r.call("DELETE", PATH, { as: "alice", headers: { "if-match": '"nope"' } }),
      412,
      "precondition-failed",
    );
    assert.ok(await r.inner.getObject(PATH));
    assert.ok(
      ok(await r.call("DELETE", PATH, { as: "alice", headers: { "if-match": await tagNow(r) } })),
    );
    assert.equal(await r.inner.getObject(PATH), undefined);
  });

  it("authority is decided before a precondition: a reader without write authority gets 403, not 412", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    const res = await r.call("PUT", PATH, {
      as: "bob",
      body: { n: 2 },
      headers: { "if-match": '"nope"' },
    });
    await assertProblem(res, 403, "forbidden");
    const del = await r.call("DELETE", PATH, { as: "bob", headers: { "if-match": '"nope"' } });
    await assertProblem(del, 403, "forbidden");
  });

  it("a precondition is checked before the size cap", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    const big = `{"s":"${"x".repeat(64 * 1024 * 1024)}"}`;
    const res = await r.call("PUT", PATH, {
      as: "alice",
      body: big,
      headers: { "if-match": '"nope"' },
    });
    await assertProblem(res, 412, "precondition-failed");
  });
});

describe("DELETE", () => {
  for (const member of ["deleteBound", "deleteObject"] as const) {
    it(`removes the object and passes ${member} the version the access read returned`, async () => {
      const seen: string[] = [];
      const r = rig({
        verbs: (i) =>
          over(i, {
            deleteBound:
              member === "deleteObject"
                ? undefined
                : (real, a: { path: string; version: string }) => {
                    seen.push(`deleteBound ${a.version}`);
                    return real.deleteBound?.(a);
                  },
          }),
        objects: (i) => ({
          ...i,
          deleteObject: (p, v) => {
            seen.push(`deleteObject ${v}`);
            return i.deleteObject?.(p, v) as boolean;
          },
        }),
      });
      const v = await seed(r.inner, PATH);
      const del = await r.call("DELETE", PATH, { as: "alice" });
      assert.equal(del.status, 204);
      assert.equal(await del.text(), "");
      assert.deepEqual(seen, [`${member} ${v}`]);
      assert.equal(await r.inner.getObject(PATH), undefined);
      await assertProblem(await r.call("GET", PATH, { as: "alice" }), 404, "not-found");
    });
  }

  it("a later create at the path is owned by its creator, nothing of the old owner remains", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice" });
    await r.call("DELETE", PATH, { as: "alice" });
    await r.call("PUT", PATH, { as: "bob", body: { n: 5 } });
    assert.equal((await r.inner.getObject(PATH))?.owner, "bob");
  });

  it("a reader without delete authority gets 403 and the object stays", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    await assertProblem(await r.call("DELETE", PATH, { as: "bob" }), 403, "forbidden");
    assert.ok(await r.inner.getObject(PATH));
    assert.ok(!r.spy.calls.includes("deleteObject"));
  });

  it("an absent path is 404 not-found", async () => {
    await assertProblem(await rig().call("DELETE", "/nope", { as: "alice" }), 404, "not-found");
  });
});

describe("anonymous mutation on a configured server", () => {
  it("PUT and DELETE are 401 with the provider's challenge, before any store call", async () => {
    const r = rig();
    await seed(r.inner, PATH, { policy: { read: ["owner"] } });
    r.spy.calls.length = 0;
    for (const [m, init] of [
      ["PUT", { body: { n: 2 } }],
      ["DELETE", {}],
    ] as const) {
      const res = await r.call(m, PATH, init);
      await assertProblem(res, 401, "unauthorized");
      assert.equal(res.headers.get("www-authenticate"), r.provider.challenge);
    }
    assert.deepEqual(r.spy.calls, []);
  });

  it("is the same 401 at an existing path, a non-reader's included, and an absent one", async () => {
    const withObj = rig();
    await seed(withObj.inner, PATH, { policy: { read: ["owner"] } });
    const empty = rig();
    const a = await snapshot(await withObj.call("PUT", PATH, { body: { n: 2 } }));
    const b = await snapshot(await empty.call("PUT", PATH, { body: { n: 2 } }));
    assert.equal(a.status, 401);
    assert.deepEqual(a, b);
  });

  it("anonymous reads stay open", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    assert.equal((await r.call("GET", PATH)).status, 200);
  });
});

describe("object path grammar is refused 400 before any store call", () => {
  const bad = [
    "/pets/@internal",
    "/@x",
    "/pets/@a/fido",
    // fail closed: a segment that begins with @ after percent-decoding
    "/pets/%40x",
    "/%40x",
    "/pets/%40a/fido",
    "/pets/%2e",
    "/pets/%2E%2e/x",
    "/pets/.%2E/x",
    // survive verbatim in request.url and the raw target: only the decoded-segment rule catches them (#29 notes)
    "/a%2F..%2Fb",
    "/a%2f%2e%2e%2fb",
    "/a%2F.%2Fb",
    "/pets/..:verb",
    "/pets/.:verb",
    "/..:verb",
    // a segment that does not percent-decode
    "/pets/%zz",
    "/pets/%E0%A4",
  ];
  for (const path of bad) {
    for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
      it(`${method} ${path}`, async () => {
        const r = rig();
        const res = await r.call(method, path, {
          as: "alice",
          ...(method === "PUT" ? { body: { n: 1 } } : {}),
        });
        if (method !== "HEAD") await assertProblem(res, 400, "invalid-input");
        else assert.equal(res.status, 400);
        assert.deepEqual(r.spy.calls, [], "no object store call");
        assert.deepEqual(r.verbs.calls, [], "no verb store call");
      });
    }
  }

  it("control: a good path reaches the store, so the empty call lists above mean something", async () => {
    const r = rig();
    await r.call("GET", "/pets/fido");
    assert.ok(r.spy.calls.length > 0);
  });
});

describe("read-only stores answer 405 without calling a write method", () => {
  const variants: [
    string,
    (i: import("../src/index.ts").ObjectStore) => import("../src/index.ts").ObjectStore,
  ][] = [
    ["no write methods", ({ putObject: _p, deleteObject: _d, ...rest }) => rest],
    ["write methods but atomicConditional false", (i) => ({ ...i, atomicConditional: false })],
  ];
  for (const [name, wrap] of variants) {
    describe(name, () => {
      const make = () => {
        mock.method(console, "warn", () => {});
        try {
          return rig({ objects: wrap });
        } finally {
          mock.restoreAll();
        }
      };

      it("PUT and DELETE are 405 method-not-allowed with Allow naming GET and not PUT or DELETE", async () => {
        const r = make();
        await seed(r.inner, PATH);
        r.spy.calls.length = 0;
        for (const [m, init] of [
          ["PUT", { body: { n: 2 } }],
          ["DELETE", {}],
        ] as const) {
          const res = await r.call(m, PATH, { as: "alice", ...init });
          await assertProblem(res, 405, "method-not-allowed");
          const allow = (res.headers.get("allow") ?? "").split(/\s*,\s*/);
          assert.ok(allow.includes("GET"), `allow: ${allow}`);
          assert.ok(!allow.includes("PUT") && !allow.includes("DELETE"), `allow: ${allow}`);
        }
        assert.ok(!r.spy.calls.includes("putObject") && !r.spy.calls.includes("deleteObject"));
        assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: 1 });
      });

      it("OPTIONS leaves PUT and DELETE out of Allow and GET still works", async () => {
        const r = make();
        await seed(r.inner, PATH);
        const res = await r.call("OPTIONS", PATH, { as: "alice" });
        assert.ok(ok(res), `status ${res.status}`);
        const allow = (res.headers.get("allow") ?? "").split(/\s*,\s*/);
        for (const m of ["GET", "HEAD", "OPTIONS"]) assert.ok(allow.includes(m), `allow: ${allow}`);
        assert.ok(!allow.includes("PUT") && !allow.includes("DELETE"));
        assert.equal((await r.call("GET", PATH)).status, 200);
      });
    });
  }

  it("a writable store lists PUT and DELETE in OPTIONS, and PATCH and POST are 405 with that Allow", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    const allow = (res: Response) => (res.headers.get("allow") ?? "").split(/\s*,\s*/);
    const o = await r.call("OPTIONS", PATH);
    for (const m of ["GET", "HEAD", "PUT", "DELETE", "OPTIONS"])
      assert.ok(allow(o).includes(m), `allow: ${allow(o)}`);
    for (const m of ["PATCH", "POST"]) {
      const res = await r.call(m, PATH, { as: "alice", body: { n: 2 } });
      await assertProblem(res, 405, "method-not-allowed");
      assert.ok(allow(res).includes("PUT"));
    }
  });
});

void BASE;

// #71: writing $policy is the owner's manage action (draft l.886-900); the write policy neither grants nor gates it.
describe("a $policy-only PUT", () => {
  const only = { read: ["public"], write: ["owner"] };
  const members3 = { name: "Fido", n: 3 };

  it("keeps the members and replaces the policy; 204, no body", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", members: members3, policy: { write: ["owner"] } });
    const res = await r.call("PUT", PATH, { as: "alice", body: { $policy: only } });
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, members3);
    assert.deepEqual(got?.policy, only);
    assert.equal(got?.owner, "alice");
  });

  it("is applied through the store as one write that keeps the owner", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", members: members3 });
    r.spy.calls.length = 0;
    await r.call("PUT", PATH, { as: "alice", body: { $policy: only } });
    assert.equal(r.spy.calls.filter((c) => c === "putObject").length, 1);
  });

  it("an owner left out of write: $policy alone lands; $policy beside a member is 403 and stores nothing", async () => {
    const r = rig();
    const stored = { owner: "alice", members: members3, policy: { write: ["sub:bob"] } };
    await seed(r.inner, PATH, stored);
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: { n: 9, $policy: only } }),
      403,
      "forbidden",
    );
    const same = await r.inner.getObject(PATH);
    assert.deepEqual(same?.members, members3);
    assert.deepEqual(same?.policy, stored.policy);
    assert.equal((await r.call("PUT", PATH, { as: "alice", body: { $policy: only } })).status, 204);
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, members3);
    assert.deepEqual(got?.policy, only);
  });

  it("$owner is a member: $owner beside $policy from an owner left out of write is 403 and stores nothing", async () => {
    const r = rig();
    const stored = { owner: "alice", members: members3, policy: { write: ["sub:bob"] } };
    await seed(r.inner, PATH, stored);
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: { $owner: "alice", $policy: only } }),
      403,
      "forbidden",
    );
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, members3);
    assert.deepEqual(got?.policy, stored.policy);
    assert.ok(!r.spy.calls.includes("putObject"));
  });

  it("getObject failing under a $policy-only PUT is 503 and writes nothing", async () => {
    const r = rig({
      objects: (inner) => ({
        ...inner,
        getObject: async () => {
          throw new Error("store down");
        },
      }),
    });
    await seed(r.inner, PATH, { owner: "alice", members: members3 });
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: { $policy: only } }),
      503,
      "unavailable",
    );
    assert.ok(!r.spy.calls.includes("putObject"));
  });

  it("works when the store has no getAccess (the whole object is read)", async () => {
    const r = rig({
      objects: (inner) => {
        const { getAccess: _g, ...rest } = inner;
        return rest;
      },
    });
    await seed(r.inner, PATH, {
      owner: "alice",
      members: members3,
      policy: { write: ["sub:bob"] },
    });
    assert.equal((await r.call("PUT", PATH, { as: "alice", body: { $policy: only } })).status, 204);
    assert.deepEqual((await r.inner.getObject(PATH))?.members, members3);
  });

  it("a non-owner's is still 403 (may read) and nothing changes", async () => {
    const r = rig();
    const stored = {
      owner: "alice",
      members: members3,
      policy: { read: ["public"], write: ["public"] },
    };
    await seed(r.inner, PATH, stored);
    await assertProblem(
      await r.call("PUT", PATH, { as: "bob", body: { $policy: { read: ["public"] } } }),
      403,
      "forbidden",
    );
    const got = await r.inner.getObject(PATH);
    assert.deepEqual(got?.members, members3);
    assert.deepEqual(got?.policy, stored.policy);
  });

  it("a non-owner who may not write gets 403 too, not a way to set the policy", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", members: members3 });
    const before = await r.inner.getObject(PATH);
    await assertProblem(
      await r.call("PUT", PATH, {
        as: "bob",
        body: { $policy: { read: ["public"], write: ["public"] } },
      }),
      403,
      "forbidden",
    );
    assert.deepEqual(await r.inner.getObject(PATH), before);
  });

  it("an unparseable $policy alone is still 400 and stores nothing", async () => {
    const r = rig();
    await seed(r.inner, PATH, { owner: "alice", members: members3 });
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: { $policy: { read: ["bogus:x"] } } }),
      400,
      "invalid-input",
    );
    assert.deepEqual((await r.inner.getObject(PATH))?.members, members3);
  });

  describe("If-Match is still evaluated", () => {
    it("a stale tag is 412 and nothing changes; the current tag applies it", async () => {
      const r = rig();
      await seed(r.inner, PATH, { owner: "alice", members: members3 });
      const before = await r.inner.getObject(PATH);
      await assertProblem(
        await r.call("PUT", PATH, {
          as: "alice",
          body: { $policy: only },
          headers: { "if-match": '"stale"' },
        }),
        412,
        "precondition-failed",
      );
      assert.deepEqual(await r.inner.getObject(PATH), before);
      const res = await r.call("PUT", PATH, {
        as: "alice",
        body: { $policy: only },
        headers: { "if-match": await tagNow(r) },
      });
      assert.equal(res.status, 204);
      assert.deepEqual((await r.inner.getObject(PATH))?.members, members3);
    });

    it("If-None-Match: * on an existing object is 412", async () => {
      const r = rig();
      await seed(r.inner, PATH, { owner: "alice", members: members3 });
      await assertProblem(
        await r.call("PUT", PATH, {
          as: "alice",
          body: { $policy: only },
          headers: { "if-none-match": "*" },
        }),
        412,
        "precondition-failed",
      );
    });
  });
});

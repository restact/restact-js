import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import { etagOf, jcs, ok, PATH, rig, seed, tagNow } from "./dataPlane.helpers.ts";

// #48: the entity tag is a keyed MAC (bound to the path) over members, $owner and $policy.
// It must move when any of them moves, and reveal nothing about owner or policy beyond that.
const KEY = "k".repeat(32);
const members = { n: 1 };
const policy = { read: ["public"], write: ["owner"], delete: ["owner"] };

describe("entity tag covers owner and policy", () => {
  it("a policy-only write changes the tag, and the old If-Match is 412", async () => {
    const r = rig({ etagKey: KEY });
    await seed(r.inner, PATH, { owner: "alice", members, policy });
    const old = await tagNow(r);
    const put = await r.call("PUT", PATH, {
      as: "alice",
      headers: { "if-match": old },
      body: { $policy: { ...policy, read: ["owner"] } },
    });
    assert.equal(put.status, 204);
    assert.equal(put.headers.get("etag"), null);
    const got = await r.call("GET", PATH, { as: "alice" });
    assert.deepEqual(await got.json(), members);
    const fresh = got.headers.get("etag") ?? "";
    assert.notEqual(fresh, old);
    const stale = await r.call("PUT", PATH, {
      as: "alice",
      headers: { "if-match": old },
      body: { n: 2 },
    });
    assert.equal(stale.status, 412);
    const next = await r.call("PUT", PATH, {
      as: "alice",
      headers: { "if-match": fresh },
      body: { n: 2 },
    });
    assert.ok(ok(next), `new-tag PUT ${next.status}`);
  });

  it("an owner change changes the tag, and the old If-Match is 412", async () => {
    const r = rig({ etagKey: KEY });
    const v = await seed(r.inner, PATH, { owner: "alice", members, policy });
    const old = await tagNow(r);
    await r.inner.putObject?.(PATH, { owner: "bob", members, policy }, v);
    const res = await r.call("GET", PATH, { as: "bob" });
    assert.equal(res.status, 200);
    assert.notEqual(res.headers.get("etag"), old);
    const stale = await r.call("PUT", PATH, {
      as: "bob",
      headers: { "if-match": old },
      body: { n: 2 },
    });
    assert.equal(stale.status, 412);
  });
});

describe("entity tag discloses nothing", () => {
  it("is not an unkeyed hash of the members or of any owner/policy concatenation", async () => {
    const r = rig({ etagKey: KEY });
    await seed(r.inner, PATH, { owner: "alice", members, policy });
    const tag = await tagNow(r);
    assert.match(tag, /^"[^"]+"$/, "strong quoted tag");
    const sha = (s: string) => `"${createHash("sha256").update(s).digest("hex")}"`;
    const guesses = [
      etagOf(members),
      sha(`${jcs(members)}alice${jcs(policy)}`),
      sha(`${jcs(members) + jcs(policy)}alice`),
      sha(`alice${jcs(members)}${jcs(policy)}`),
      sha(jcs({ ...members, $owner: "alice", $policy: policy })),
      sha(jcs({ ...members, $policy: policy })),
      sha(jcs({ ...members, $owner: "alice" })),
      sha(PATH + jcs(members)),
    ];
    for (const g of guesses) assert.notEqual(tag, g);
  });

  it("differs between cores with different keys on identical data", async () => {
    const a = rig({ etagKey: "a".repeat(32) });
    const b = rig({ etagKey: "b".repeat(32) });
    for (const x of [a, b]) await seed(x.inner, PATH, { owner: "alice", members, policy });
    assert.notEqual(await tagNow(a), await tagNow(b));
  });

  it("differs between two paths holding identical members, owner and policy", async () => {
    const r = rig({ etagKey: KEY });
    await seed(r.inner, "/pets/a", { owner: "alice", members, policy });
    await seed(r.inner, "/pets/b", { owner: "alice", members, policy });
    assert.notEqual(await tagNow(r, "/pets/a"), await tagNow(r, "/pets/b"));
  });
});

describe("entity tag stability", () => {
  it("is the same across GETs on one core", async () => {
    const r = rig({ etagKey: KEY });
    await seed(r.inner, PATH, { owner: "alice", members, policy });
    assert.equal(await tagNow(r), await tagNow(r));
  });

  it("is the same on two cores sharing etagKey and store (string and bytes key)", async () => {
    const shared = memoryStore().objects;
    const a = rig({ etagKey: KEY, objects: () => shared });
    const b = rig({ etagKey: new TextEncoder().encode(KEY), objects: () => shared });
    await seed(shared, PATH, { owner: "alice", members, policy });
    assert.equal(await tagNow(a), await tagNow(b));
  });

  it("differs between two cores with no etagKey (random key per core)", async () => {
    const shared = memoryStore().objects;
    const a = rig({ objects: () => shared });
    const b = rig({ objects: () => shared });
    await seed(shared, PATH, { owner: "alice", members, policy });
    const ta = await tagNow(a);
    assert.equal(ta, await tagNow(a), "stable within a core");
    assert.notEqual(ta, await tagNow(b));
  });

  it("the PUT response ETag equals the next GET's, with owner and policy set", async () => {
    const r = rig({ etagKey: KEY });
    const put = await r.call("PUT", PATH, {
      as: "alice",
      body: {
        n: 1,
        $owner: "alice",
        $policy: { read: ["owner"], write: ["owner"], delete: ["owner"] },
      },
    });
    assert.ok(ok(put), `PUT ${put.status}`);
    const t = put.headers.get("etag");
    assert.ok(t);
    assert.equal(await tagNow(r), t);
    assert.notEqual(t, etagOf({ n: 1 }));
  });

  it("a non-reader is sent no ETag", async () => {
    const r = rig({ etagKey: KEY });
    await seed(r.inner, PATH, { owner: "alice", members, policy: { read: ["owner"] } });
    const res = await r.call("GET", PATH, { as: "bob" });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("etag"), null);
  });
});

describe("etagKey validation", () => {
  const bad: [string, unknown][] = [
    ["empty string", ""],
    ["empty Uint8Array", new Uint8Array(0)],
    ["short string", "short"],
    ["31-byte ASCII string", "x".repeat(31)],
    ["31-byte Uint8Array", new Uint8Array(31)],
    ["number", 32],
    ["null", null],
  ];
  for (const [name, k] of bad) {
    it(`createCore rejects ${name}`, () => {
      assert.throws(() => rig({ etagKey: k as string }), TypeError);
    });
  }

  it("createCore accepts 16 chars that are 32 UTF-8 bytes", async () => {
    const r = rig({ etagKey: "é".repeat(16) });
    await seed(r.inner, PATH, { members: { n: 1 } });
    assert.ok(await tagNow(r));
  });
});

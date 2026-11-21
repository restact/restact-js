import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, describe, it, mock } from "node:test";
import { memoryStore } from "../src/index.ts";
import { etagMaker } from "../src/json.ts";
import { etagOf, jcs, ok, PATH, type Rig, rig, seed, tagNow } from "./dataPlane.helpers.ts";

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
    const warn = mock.method(console, "warn", () => {});
    let a: Rig;
    let b: Rig;
    try {
      a = rig({ noEtagKey: true, objects: () => shared });
      b = rig({ noEtagKey: true, objects: () => shared });
      // Asserted so a reworded warning fails here rather than leaving the capture vacuous.
      assert.equal(
        warn.mock.calls.filter((c) => /no etagKey/.test(String(c.arguments[0]))).length,
        2,
      );
    } finally {
      warn.mock.restore();
    }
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

describe("entity tag key handling", () => {
  it("zeroing the caller's key buffer after createCore does not change the tag", async () => {
    const shared = memoryStore().objects;
    const buf = new TextEncoder().encode(KEY);
    const a = rig({ etagKey: buf, objects: () => shared });
    const b = rig({ etagKey: new TextEncoder().encode(KEY), objects: () => shared });
    await seed(shared, PATH, { owner: "alice", members, policy });
    buf.fill(0);
    assert.equal(await tagNow(a), await tagNow(b));
  });

  it("zeroing a Node Buffer key after createCore does not change the tag", async () => {
    const shared = memoryStore().objects;
    const buf = Buffer.from(KEY);
    const a = rig({ etagKey: buf, objects: () => shared });
    const b = rig({ etagKey: KEY, objects: () => shared });
    await seed(shared, PATH, { owner: "alice", members, policy });
    buf.fill(0);
    assert.equal(await tagNow(a), await tagNow(b));
  });

  it("undefined owner or policy tags the same as null", async () => {
    const tag = etagMaker(new TextEncoder().encode(KEY));
    assert.equal(
      await tag(PATH, members, null, undefined),
      await tag(PATH, members, undefined, null),
    );
  });
});

describe("PUT response tag follows the policy just written", () => {
  it("an owner who writes a policy without their own read access is not sent the tag", async () => {
    const r = rig({ etagKey: KEY });
    const res = await r.call("PUT", PATH, {
      as: "alice",
      body: { n: 1, $policy: { read: ["sub:bob"], write: ["owner"], delete: ["owner"] } },
    });
    assert.ok(ok(res), `PUT ${res.status}`);
    assert.equal(res.headers.get("etag"), null);
  });

  it("an owner who replaces an existing object with a policy that drops their read gets no tag", async () => {
    const r = rig({ etagKey: KEY });
    await seed(r.inner, PATH, { owner: "alice", members, policy });
    const res = await r.call("PUT", PATH, {
      as: "alice",
      body: { n: 2, $policy: { read: ["sub:bob"], write: ["owner"], delete: ["owner"] } },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("etag"), null);
  });

  it("a write that keeps read access still gets the tag", async () => {
    const r = rig({ etagKey: KEY });
    const res = await r.call("PUT", PATH, { as: "alice", body: { n: 1, $policy: policy } });
    assert.ok(ok(res), `PUT ${res.status}`);
    assert.ok(res.headers.get("etag"));
  });
});

// ADR 0018 section 4 and 5: the PUT tag is the tag of the merged members, the one a GET gives next.
describe("PUT response tag follows the merge", () => {
  it("the tag of a merging PUT is the GET tag of the merged members, and carries the next If-Match", async () => {
    const r = rig({ etagKey: KEY });
    await seed(r.inner, PATH, { owner: "alice", members: { a: 1, b: 2 }, policy });
    const res = await r.call("PUT", PATH, { as: "alice", body: { b: 3 } });
    assert.equal(res.status, 200);
    const t = res.headers.get("etag");
    assert.ok(t);
    assert.equal(t, await tagNow(r), "the members the body left out are in the tag");
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { a: 1, b: 3 });
    const next = await r.call("PUT", PATH, {
      as: "alice",
      headers: { "if-match": t },
      body: { c: 4 },
    });
    assert.ok(ok(next), `If-Match with the PUT's own tag ${next.status}`);
  });

  it("a removal moves the tag, and the old If-Match is 412; a removal of an unset member leaves it", async () => {
    const r = rig({ etagKey: KEY });
    await seed(r.inner, PATH, { owner: "alice", members: { a: 1, b: 2 }, policy });
    const old = await tagNow(r);
    const noop = await r.call("PUT", PATH, { as: "alice", body: { zz: null } });
    assert.equal(noop.status, 200);
    assert.equal(await tagNow(r), old, "nothing changed, so the tag did not");
    const res = await r.call("PUT", PATH, { as: "alice", body: { b: null } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("etag"), await tagNow(r));
    assert.notEqual(await tagNow(r), old);
    const stale = await r.call("PUT", PATH, {
      as: "alice",
      headers: { "if-match": old },
      body: {},
    });
    assert.equal(stale.status, 412);
  });
});

describe("entity tag key import failure", () => {
  afterEach(() => mock.restoreAll());
  const real = crypto.subtle.importKey.bind(crypto.subtle) as (
    ...a: unknown[]
  ) => Promise<CryptoKey>;
  const failFirstImport = () => {
    let n = 0;
    return mock.method(crypto.subtle, "importKey", (...a: unknown[]) =>
      n++ === 0 ? Promise.reject(new Error("import failed")) : real(...a),
    );
  };

  it("a failed import is retried by the next tag", async () => {
    const imp = failFirstImport();
    const tag = etagMaker(new TextEncoder().encode(KEY));
    await assert.rejects(tag(PATH, members, null, null));
    assert.match(await tag(PATH, members, null, null), /^"[0-9a-f]{64}"$/);
    assert.equal(imp.mock.callCount(), 2);
  });

  it("concurrent first GETs both answer 503, and the next one succeeds", async () => {
    const r = rig({ etagKey: KEY });
    await seed(r.inner, PATH, { owner: "alice", members, policy });
    const imp = failFirstImport();
    const both = await Promise.all([
      r.call("GET", PATH, { as: "alice" }),
      r.call("GET", PATH, { as: "alice" }),
    ]);
    assert.deepEqual(
      both.map((x) => x.status),
      [503, 503],
    );
    assert.equal((await r.call("GET", PATH, { as: "alice" })).status, 200);
    assert.equal(imp.mock.callCount(), 2);
  });

  it("without etagKey the random key is drawn on the first tag, and a failed draw is retried", async () => {
    mock.method(console, "warn", () => {});
    const real = crypto.getRandomValues.bind(crypto) as (a: Uint8Array) => Uint8Array;
    let n = 0;
    const rnd = mock.method(crypto, "getRandomValues", (a: Uint8Array) => {
      if (n++ === 0) throw new Error("no randomness outside a request");
      return real(a);
    });
    const r = rig({ noEtagKey: true });
    assert.equal(rnd.mock.callCount(), 0);
    await seed(r.inner, PATH, { owner: "alice", members, policy });
    assert.equal((await r.call("GET", PATH, { as: "alice" })).status, 503);
    assert.equal((await r.call("GET", PATH, { as: "alice" })).status, 200);
  });

  it("a PUT whose tag cannot be made answers 503 and writes nothing", async () => {
    const r = rig({ etagKey: KEY });
    const v = await seed(r.inner, PATH, { owner: "alice", members, policy });
    mock.method(crypto.subtle, "importKey", () => Promise.reject(new Error("import failed")));
    const res = await r.call("PUT", PATH, { as: "alice", body: { n: 2 } });
    assert.equal(res.status, 503);
    mock.restoreAll();
    const now = await r.inner.getObject?.(PATH);
    assert.deepEqual(now?.members, members);
    assert.equal(now?.version, v);
  });
});

// ADR 0018 section 4: data-plane GET with declared properties, and the DELETE preconditions that share its tag.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, Stored } from "../src/index.ts";
import { isPrivate, type Rig, rig, seed, snapshot, varyHas } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";

const PUBLIC = { read: ["public"], write: ["public"] };
const get = async (r: Rig, path: string, as: string) => {
  const res = await r.call("GET", path, { as });
  return { res, status: res.status, body: res.status === 200 ? await res.json() : undefined };
};
const tag = async (r: Rig, path: string, as: string) =>
  (await r.call("GET", path, { as })).headers.get("etag");

// Replaces the stored members, leaving owner and policy, so a test changes one value without a PUT.
async function change(r: Rig, path: string, members: Record<string, unknown>) {
  const cur = (await r.inner.getObject(path)) as Stored;
  const { version, ...rest } = cur;
  assert.ok(await r.inner.putObject?.(path, { ...rest, members }, version));
}

// getObject fails for the listed paths only, so the child itself still reads.
const failing =
  (...paths: string[]) =>
  (o: ObjectStore) => ({
    ...o,
    getObject: (p: string) => {
      if (paths.includes(p)) throw new Error("store down");
      return o.getObject(p);
    },
  });

describe("GET filtered by a member's read acl (section 4 step 2 and 4)", () => {
  const decls = [{ pattern: "pets", name: "secret", acl: { read: ["sub:alice"] } }];
  const setup = async () => {
    const r = rig({ dataProperties: decls });
    await seed(r.inner, "/pets/fido", { members: { secret: "s1", n: 1 } });
    return r;
  };

  it("a member whose read is sub:alice is in alice's GET and absent from bob's, with different tags", async () => {
    const r = await setup();
    assert.deepEqual((await get(r, "/pets/fido", "alice")).body, { secret: "s1", n: 1 });
    assert.deepEqual((await get(r, "/pets/fido", "bob")).body, { n: 1 });
    assert.notEqual(await tag(r, "/pets/fido", "alice"), await tag(r, "/pets/fido", "bob"));
  });

  it("changing the hidden member changes alice's tag and not bob's", async () => {
    const r = await setup();
    const [a0, b0] = [await tag(r, "/pets/fido", "alice"), await tag(r, "/pets/fido", "bob")];
    await change(r, "/pets/fido", { secret: "s2", n: 1 });
    assert.notEqual(await tag(r, "/pets/fido", "alice"), a0);
    assert.equal(await tag(r, "/pets/fido", "bob"), b0, "bob cannot learn that the secret moved");
    await change(r, "/pets/fido", { secret: "s2", n: 2 });
    assert.notEqual(await tag(r, "/pets/fido", "bob"), b0);
  });

  it("alice's tag does not buy bob a 304, and bob's stays a 304 while the secret moves", async () => {
    const r = await setup();
    const a = (await tag(r, "/pets/fido", "alice")) ?? "";
    const b = (await tag(r, "/pets/fido", "bob")) ?? "";
    const cond = (as: string, t: string) =>
      r.call("GET", "/pets/fido", { as, headers: { "if-none-match": t } });
    assert.equal((await cond("bob", a)).status, 200);
    await change(r, "/pets/fido", { secret: "s2", n: 1 });
    assert.equal((await cond("bob", b)).status, 304);
    assert.equal((await cond("alice", a)).status, 200);
  });
});

describe("the inheritance walk (section 4 step 3)", () => {
  const color = (extra: object = {}) => ({
    pattern: "a/b/c",
    name: "color",
    inherit: true,
    default: "grey",
    ...extra,
  });
  const tree = async (
    decls: unknown,
    members: {
      a?: Record<string, unknown>;
      ab?: Record<string, unknown>;
      abc?: Record<string, unknown>;
    },
    over: Parameters<typeof rig>[0] = {},
  ) => {
    const r = rig({ dataProperties: decls, ...over });
    await seed(r.inner, "/a", { members: members.a ?? {} });
    await seed(r.inner, "/a/b", { members: members.ab ?? {} });
    await seed(r.inner, "/a/b/c", { members: members.abc ?? { n: 1 } });
    return r;
  };
  const colorOf = async (r: Rig, as = "alice") =>
    ((await get(r, "/a/b/c", as)).body as Record<string, unknown>).color;

  it("reads the nearest holder, then the next ancestor, then the default", async () => {
    const decls = [color()];
    assert.equal(
      await colorOf(await tree(decls, { a: { color: "red" }, ab: { color: "blue" } })),
      "blue",
    );
    assert.equal(await colorOf(await tree(decls, { a: { color: "red" } })), "red");
    assert.equal(await colorOf(await tree(decls, {})), "grey");
  });

  it("a stored value on the object itself wins and starts no walk", async () => {
    const r = await tree(
      [color()],
      { ab: { color: "blue" }, abc: { n: 1, color: "own" } },
      {
        objects: failing("/a/b", "/a"),
      },
    );
    assert.equal(
      await colorOf(r),
      "own",
      "a broken ancestor cannot matter when nothing is inherited",
    );
  });

  it("with no default and no holder the name is simply absent", async () => {
    const r = await tree([color({ default: undefined })], {});
    assert.deepEqual((await get(r, "/a/b/c", "alice")).body, { n: 1 });
  });

  it("an inherit declaration at an ancestor's pattern reaches a deeper object", async () => {
    const r = await tree([{ pattern: "a", name: "color", inherit: true }], { a: { color: "red" } });
    assert.equal(await colorOf(r), "red");
  });

  it("skips a holder whose object read refuses the caller, for bob and not for alice", async () => {
    const r = await tree([color()], { a: { color: "red" }, ab: { color: "blue" } });
    await r.inner.putObject?.(
      "/a/b",
      { owner: "alice", members: { color: "blue" }, policy: { read: ["sub:alice"] } },
      ((await r.inner.getObject("/a/b")) as Stored).version,
    );
    assert.equal(await colorOf(r, "alice"), "blue");
    assert.equal(await colorOf(r, "bob"), "red");
  });

  it("skips a holder whose declaration hides the name from the caller", async () => {
    const hidden = { pattern: "a/b", name: "color", acl: { read: ["sub:alice"] } };
    const r = await tree([color(), hidden], { a: { color: "red" }, ab: { color: "blue" } });
    assert.equal(await colorOf(r, "alice"), "blue");
    assert.equal(await colorOf(r, "bob"), "red");
  });

  it("evaluates the child's read: owner with the holder's owner, and the default with the object's own", async () => {
    // a/b is owned by bob, a/b/c by alice (seed gives alice by default, so a/b is rewritten).
    const r = await tree([color({ acl: { read: ["owner"] } })], { ab: { color: "blue" } });
    const ab = (await r.inner.getObject("/a/b")) as Stored;
    assert.ok(
      await r.inner.putObject?.(
        "/a/b",
        { owner: "bob", policy: ab.policy, members: ab.members },
        ab.version,
      ),
    );
    // bob matches the holder's owner, so he reads blue; alice does not, so the holder is skipped and the
    // default is judged against her own object: she owns a/b/c and reads it.
    assert.equal(await colorOf(r, "bob"), "blue");
    assert.equal(await colorOf(r, "alice"), "grey");
  });

  it("a caller the child's read refuses gets neither an inherited value nor the default", async () => {
    const r = await tree([color({ acl: { read: ["sub:alice"] } })], { ab: { color: "blue" } });
    assert.deepEqual((await get(r, "/a/b/c", "bob")).body, { n: 1 });
  });
});

describe("the walk and missing objects, failing stores, bad policies (section 4 step 3)", () => {
  const decl = [{ pattern: "a/b/c", name: "color", inherit: true, default: "grey" }];
  const base = async (over: Parameters<typeof rig>[0] = {}) => {
    const r = rig({ dataProperties: decl, ...over });
    await seed(r.inner, "/a", { members: { color: "red" } });
    await seed(r.inner, "/a/b", { members: { color: "blue" } });
    await seed(r.inner, "/a/b/c", { members: { n: 1 } });
    return r;
  };

  it("an object that does not exist is 404 and inherits nothing, default included", async () => {
    const r = await base();
    const res = await r.call("GET", "/a/b/c/missing", { as: "alice" });
    assert.equal(res.status, 404);
    assert.doesNotMatch(await res.text(), /red|blue|grey/);
  });

  it("a store failure on the nearest ancestor is 503 and the farther value is not returned", async () => {
    const r = await base({ objects: failing("/a/b") });
    const res = await r.call("GET", "/a/b/c", { as: "alice" });
    await assertProblem(res.clone(), 503, "unavailable");
    assert.doesNotMatch(await res.text(), /red|blue|grey/);
  });

  it("a store failure on a farther ancestor is 503 when the nearer one is skipped", async () => {
    const r = await base({ objects: failing("/a") });
    await r.inner.putObject?.(
      "/a/b",
      { owner: "alice", members: { color: "blue" }, policy: { read: ["sub:alice"] } },
      ((await r.inner.getObject("/a/b")) as Stored).version,
    );
    assert.equal((await r.call("GET", "/a/b/c", { as: "alice" })).status, 200);
    const res = await r.call("GET", "/a/b/c", { as: "bob" });
    await assertProblem(res.clone(), 503, "unavailable");
    assert.doesNotMatch(await res.text(), /red|grey/);
  });

  it("an unparseable ancestor policy is 503, never a fall-through to a farther value or the default", async () => {
    const r = await base();
    await r.inner.putObject?.(
      "/a/b",
      { owner: "alice", members: { color: "blue" }, policy: { bogus: 1 } },
      ((await r.inner.getObject("/a/b")) as Stored).version,
    );
    const res = await r.call("GET", "/a/b/c", { as: "bob" });
    await assertProblem(res.clone(), 503, "unavailable");
    assert.doesNotMatch(await res.text(), /red|blue|grey/);
  });
});

describe("shared names, caching and conditional GET (section 4 steps 2, 4 and 5)", () => {
  it("a stored member declared shared is absent from GET for every caller, and does not move the tag", async () => {
    const r = rig({ dataProperties: [{ pattern: "pets", name: "count", scope: "shared" }] });
    await seed(r.inner, "/pets/fido", { members: { count: 3, n: 1 } });
    for (const who of ["alice", "bob"]) {
      assert.deepEqual((await get(r, "/pets/fido", who)).body, { n: 1 }, who);
    }
    const t = await tag(r, "/pets/fido", "alice");
    await change(r, "/pets/fido", { count: 4, n: 1 });
    assert.equal(await tag(r, "/pets/fido", "alice"), t);
  });

  it("a response at a path with any declaration in effect is private and varies, even for a public object", async () => {
    const plain = rig();
    await seed(plain.inner, "/pets/fido", { members: { n: 1 } });
    assert.ok(
      !isPrivate(await plain.call("GET", "/pets/fido", { as: "bob" })),
      "control: public stays public",
    );

    const r = rig({ dataProperties: [{ pattern: "pets", name: "whatever" }] });
    await seed(r.inner, "/pets/fido", { members: { n: 1 } });
    const res = await r.call("GET", "/pets/fido", { as: "bob" });
    assert.equal(res.status, 200);
    assert.ok(isPrivate(res), "Cache-Control: private");
    assert.ok(varyHas(res, "authorization"));
  });

  it("a declaration that does not match the path leaves the response as it was", async () => {
    const r = rig({ dataProperties: [{ pattern: "other", name: "whatever" }] });
    await seed(r.inner, "/pets/fido", { members: { n: 1 } });
    assert.ok(!isPrivate(await r.call("GET", "/pets/fido", { as: "bob" })));
  });

  it("a conditional GET is 304 until an inherited value changes, then 200 with the new value", async () => {
    const r = rig({
      dataProperties: [{ pattern: "a/b", name: "color", inherit: true, default: "grey" }],
    });
    await seed(r.inner, "/a", { members: { color: "red" } });
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    const t = (await tag(r, "/a/b", "bob")) ?? "";
    const cond = (t: string) =>
      r.call("GET", "/a/b", { as: "bob", headers: { "if-none-match": t } });
    assert.equal((await cond(t)).status, 304);
    await change(r, "/a", { color: "green" });
    const res = await cond(t);
    assert.equal(res.status, 200, "the inherited value moved, so the old tag is stale");
    assert.deepEqual(await res.json(), { n: 1, color: "green" });
    assert.notEqual(res.headers.get("etag"), t);
    assert.equal((await cond(res.headers.get("etag") ?? "")).status, 304);
  });
});

describe("DELETE preconditions use the caller's GET tag (section 4 step 4)", () => {
  const del = (r: Rig, path: string, t: string | null, as = "alice") =>
    r.call("DELETE", path, { as, headers: { "if-match": t ?? "" } });

  it("the caller's own tag deletes where the representation holds an inherited default", async () => {
    const r = rig({
      dataProperties: [{ pattern: "pets/fido", name: "color", inherit: true, default: "grey" }],
    });
    await seed(r.inner, "/pets/fido");
    const res = await del(r, "/pets/fido", await tag(r, "/pets/fido", "alice"));
    assert.equal(res.status, 204);
  });

  it("the caller's own tag deletes where a member is hidden from the caller", async () => {
    const r = rig({
      dataProperties: [{ pattern: "pets", name: "secret", acl: { read: ["sub:carol"] } }],
    });
    await seed(r.inner, "/pets/fido", { members: { secret: "s", n: 1 } });
    const res = await del(r, "/pets/fido", await tag(r, "/pets/fido", "alice"));
    assert.equal(res.status, 204);
  });

  it("a tag taken before the inherited value changed is 412, and the fresh one deletes", async () => {
    const r = rig({ dataProperties: [{ pattern: "a/b", name: "color", inherit: true }] });
    await seed(r.inner, "/a", { members: { color: "red" } });
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    const old = await tag(r, "/a/b", "alice");
    await change(r, "/a", { color: "green" });
    assert.equal((await del(r, "/a/b", old)).status, 412);
    assert.ok(await r.inner.getObject("/a/b"), "nothing was deleted");
    assert.equal((await del(r, "/a/b", await tag(r, "/a/b", "alice"))).status, 204);
  });

  it("no existence oracle: the same answer whether or not a hidden member exists", async () => {
    const r = rig({
      dataProperties: [{ pattern: "pets", name: "secret", acl: { read: ["sub:carol"] } }],
    });
    await seed(r.inner, "/pets/with", { members: { secret: "s", n: 1 } });
    await seed(r.inner, "/pets/without", { members: { n: 1 } });
    for (const p of ["/pets/with", "/pets/without"]) {
      assert.equal((await del(r, p, await tag(r, p, "alice"))).status, 204, p);
    }
  });
});

describe("a hidden stored member is absent for the walk (section 4 step 3, ruling 2026-11-19)", () => {
  const decls = [{ pattern: "a/b", name: "x", inherit: true, acl: { read: ["owner"] } }];
  const setup = async (own: Record<string, unknown>) => {
    const r = rig({ dataProperties: decls });
    await seed(r.inner, "/a", { owner: "bob", members: { x: "bobs" } });
    await seed(r.inner, "/a/b", { owner: "alice", members: own });
    return r;
  };
  const xOf = async (r: Rig, as: string) =>
    ((await get(r, "/a/b", as)).body as Record<string, unknown>).x;

  it("bob inherits his holder's value when /a/b stores no x", async () => {
    assert.equal(await xOf(await setup({ n: 1 }), "bob"), "bobs");
  });

  it("bob inherits it too when alice stored an x he may not read; alice sees her own", async () => {
    const r = await setup({ n: 1, x: "alices" });
    assert.equal(await xOf(r, "bob"), "bobs");
    assert.equal(await xOf(r, "alice"), "alices");
  });
});

describe("walk shape (section 4 step 3)", () => {
  const dec = (name: string) => ({ pattern: "a/b/c", name, inherit: true });
  const colorOf = async (r: Rig, path: string) =>
    ((await get(r, path, "alice")).body as Record<string, unknown>).color;

  it("continues past a missing middle ancestor", async () => {
    const r = rig({ dataProperties: [dec("color")] });
    await seed(r.inner, "/a", { members: { color: "red" } });
    await seed(r.inner, "/a/b/c", { members: { n: 1 } });
    assert.equal(await colorOf(r, "/a/b/c"), "red");
  });

  it("resolves two inherit names at different holders in one walk", async () => {
    const r = rig({ dataProperties: [dec("color"), dec("size")] });
    await seed(r.inner, "/a", { members: { color: "red", size: "L" } });
    await seed(r.inner, "/a/b", { members: { color: "blue" } });
    await seed(r.inner, "/a/b/c", { members: { n: 1 } });
    assert.deepEqual((await get(r, "/a/b/c", "alice")).body, { n: 1, color: "blue", size: "L" });
  });
  it("the root is a holder", async () => {
    const r = rig({ dataProperties: [{ pattern: "a", name: "color", inherit: true }] });
    await seed(r.inner, "/", { members: { color: "root" } });
    await seed(r.inner, "/a", { members: { n: 1 } });
    assert.equal(await colorOf(r, "/a"), "root");
  });

  it("a holder whose own declaration is shared for the name does not lend its stored value", async () => {
    const r = rig({
      dataProperties: [dec("color"), { pattern: "a/b", name: "color", scope: "shared" }],
    });
    await seed(r.inner, "/a", { members: { color: "red" } });
    await seed(r.inner, "/a/b", { members: { color: "blue" } });
    await seed(r.inner, "/a/b/c", { members: { n: 1 } });
    assert.equal(await colorOf(r, "/a/b/c"), "red");
  });
});

// ADR 0018 section 5 (P2). `put` is a plain PUT; `stored` reads the members back past the spy.
const put = (r: Rig, path: string, as: string | null, body: unknown, headers = {}) =>
  r.call("PUT", path, { as, body, headers });
const stored = async (r: Rig, path = "/pets/fido") => (await r.inner.getObject(path))?.members;

describe("PUT under a member's write acl (section 5 step 2)", () => {
  const decls = [{ pattern: "pets", name: "locked", acl: { write: ["sub:alice"] } }];
  // bob has the object's write, so the member's acl is the only thing that refuses him
  const open = { read: ["public"], write: ["public"] };
  const setup = async (policy: Stored["policy"] = open, over: object = {}) => {
    const r = rig({ dataProperties: decls, ...over });
    await seed(r.inner, "/pets/fido", {
      owner: "alice",
      members: { locked: "a", n: 1 },
      policy,
    });
    return r;
  };

  it("a reader the acl refuses gets 403 for a set, a null and a mixed write, and nothing changes", async () => {
    const r = await setup();
    for (const body of [{ locked: "b" }, { locked: null }, { n: 2, locked: "b" }]) {
      await assertProblem(await put(r, "/pets/fido", "bob", body), 403, "forbidden");
    }
    assert.deepEqual(await stored(r), { locked: "a", n: 1 });
  });

  it("the authority covers a member whether or not it is set, so a refusal never shows presence", async () => {
    const r = rig({ dataProperties: decls });
    await seed(r.inner, "/pets/fido", { owner: "alice", members: { n: 1 }, policy: open });
    await assertProblem(await put(r, "/pets/fido", "bob", { locked: null }), 403, "forbidden");
  });

  it("the member's writer is admitted, and the rest of the object is kept", async () => {
    const r = await setup();
    assert.equal((await put(r, "/pets/fido", "alice", { locked: "b" })).status, 200);
    assert.deepEqual(await stored(r), { locked: "b", n: 1 });
  });

  it("an unrelated member is still bob's to write", async () => {
    const r = await setup();
    assert.equal((await put(r, "/pets/fido", "bob", { n: 2 })).status, 200);
    assert.deepEqual(await stored(r), { locked: "a", n: 2 });
  });

  it("a non-reader the acl refuses gets what a free path gives: 403, the same as at a free path", async () => {
    const hidden = { read: ["owner"], write: ["public"] };
    const r = await setup(hidden);
    const res = await put(r, "/pets/fido", "bob", { locked: "b" });
    const free = await put(rig({ dataProperties: decls }), "/pets/fido", "bob", { locked: "b" });
    assert.equal(
      free.status,
      403,
      "control: bob is the owner at a free path and sub:alice refuses him",
    );
    assert.deepEqual(await snapshot(res), await snapshot(free));
    assert.deepEqual(await stored(r), { locked: "a", n: 1 });
  });

  it("a non-reader whom the acl would admit at a free path gets the absent answer, not 403 and not a write", async () => {
    const r = rig({
      dataProperties: [{ pattern: "pets", name: "locked", acl: { write: ["owner"] } }],
    });
    await seed(r.inner, "/pets/fido", {
      owner: "alice",
      members: { locked: "a" },
      policy: { read: ["owner"], write: ["public"] },
    });
    // at a free path bob would own the object and pass `owner`; he does not own this one
    await assertProblem(await put(r, "/pets/fido", "bob", { locked: "b" }), 404, "not-found");
    assert.deepEqual(await stored(r), { locked: "a" });
  });
});

describe("PUT and a final member (section 5 step 4)", () => {
  const decls = [{ pattern: "pets", name: "tag", final: true }];
  const setup = async (members: Record<string, unknown> = { tag: "t", n: 1 }, over = {}) => {
    const r = rig({ dataProperties: decls, ...over });
    await seed(r.inner, "/pets/fido", { owner: "alice", members });
    return r;
  };

  it("a restatement, a new value and a null are each 409 property-final, and nothing changes", async () => {
    const r = await setup();
    for (const body of [{ tag: "t" }, { tag: "u" }, { tag: null }, { n: 2, tag: "u" }]) {
      await assertProblem(await put(r, "/pets/fido", "alice", body), 409, "property-final");
    }
    assert.deepEqual(await stored(r), { tag: "t", n: 1 });
  });

  it("while it is unset a set writes it, and a null passes and changes nothing", async () => {
    const r = await setup({ n: 1 });
    assert.equal((await put(r, "/pets/fido", "alice", { tag: null })).status, 200);
    assert.deepEqual(await stored(r), { n: 1 });
    assert.equal((await put(r, "/pets/fido", "alice", { tag: "t" })).status, 200);
    assert.deepEqual(await stored(r), { n: 1, tag: "t" });
    await assertProblem(await put(r, "/pets/fido", "alice", { tag: null }), 409, "property-final");
  });

  it("a create may set it", async () => {
    const r = rig({ dataProperties: decls });
    assert.equal((await put(r, "/pets/fido", "alice", { tag: "t" })).status, 201);
    await assertProblem(await put(r, "/pets/fido", "alice", { tag: "u" }), 409, "property-final");
  });

  it("a writer who may not read the member gets 409 too", async () => {
    const r = rig({
      dataProperties: [{ pattern: "pets", name: "tag", final: true, acl: { read: ["sub:carol"] } }],
    });
    await seed(r.inner, "/pets/fido", { owner: "alice", members: { tag: "t", n: 1 } });
    await assertProblem(await put(r, "/pets/fido", "alice", { tag: "u" }), 409, "property-final");
    assert.deepEqual(await stored(r), { tag: "t", n: 1 });
  });

  it("a writer who may not read the object gets 409 too, and nothing of the value", async () => {
    // the member acl must admit bob's write, or he gets the free-path answer before `final` is reached
    const r = rig({
      dataProperties: [{ pattern: "pets", name: "tag", final: true, acl: { write: ["public"] } }],
    });
    await seed(r.inner, "/pets/fido", {
      owner: "alice",
      members: { tag: "secret-value", n: 1 },
      policy: { read: ["owner"], write: ["public"] },
    });
    const res = await put(r, "/pets/fido", "bob", { tag: "u" });
    await assertProblem(res.clone(), 409, "property-final");
    assert.doesNotMatch(await res.text(), /secret-value/);
    assert.deepEqual(await stored(r), { tag: "secret-value", n: 1 });
  });
});

describe("PUT and a shared name (section 5, Q4)", () => {
  const decls = [{ pattern: "pets", name: "count", scope: "shared" }];

  it("a set or a null is 403 with no store call, at a free path and on an existing object", async () => {
    for (const exists of [false, true]) {
      for (const body of [{ count: 1 }, { count: null }, { n: 2, count: 1 }]) {
        const r = rig({ dataProperties: decls });
        if (exists) await seed(r.inner, "/pets/fido", { members: { n: 1 } });
        r.spy.calls.length = 0;
        await assertProblem(await put(r, "/pets/fido", "alice", body), 403, "forbidden");
        assert.deepEqual(r.spy.calls, [], `${JSON.stringify(body)} exists=${exists}`);
        assert.deepEqual(await stored(r), exists ? { n: 1 } : undefined);
      }
    }
  });

  it("a non-reader gets the same 403: it depends on configuration alone", async () => {
    const r = rig({ dataProperties: decls });
    await seed(r.inner, "/pets/fido", {
      members: { n: 1 },
      policy: { read: ["owner"], write: ["public"] },
    });
    await assertProblem(await put(r, "/pets/fido", "bob", { count: 1 }), 403, "forbidden");
  });

  it("a stored shared-named member is kept by a merge and never echoed", async () => {
    const r = rig({ dataProperties: decls });
    await seed(r.inner, "/pets/fido", { members: { count: 3, n: 1 } });
    const res = await put(r, "/pets/fido", "alice", { n: 2 });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { n: 2 });
    assert.deepEqual(await stored(r), { count: 3, n: 2 });
  });
});

describe("PUT size is checked on the merged members, after authority (section 5 step 5)", () => {
  const big = (n: number) => "x".repeat(n);

  it("members that fit only after the body's removals are accepted", async () => {
    const r = rig({ maxObjectBytes: 1024 });
    await seed(r.inner, "/pets/fido", { members: { s: big(600), u: big(300) } });
    const res = await put(r, "/pets/fido", "alice", { t: big(600), s: null });
    assert.equal(res.status, 200);
    assert.deepEqual(await stored(r), { u: big(300), t: big(600) });
  });

  it("a body that fits alone but not merged is 413 and writes nothing", async () => {
    const r = rig({ maxObjectBytes: 1024 });
    await seed(r.inner, "/pets/fido", { members: { s: big(600) } });
    await assertProblem(
      await put(r, "/pets/fido", "alice", { t: big(600) }),
      413,
      "object-too-large",
    );
    assert.deepEqual(await stored(r), { s: big(600) });
  });

  it("a caller without authority gets 403, never the size answer", async () => {
    const r = rig({ maxObjectBytes: 1024 });
    await seed(r.inner, "/pets/fido", { members: { s: big(600) } });
    await assertProblem(await put(r, "/pets/fido", "bob", { t: big(600) }), 403, "forbidden");
  });
});

describe("the 200 body is the representation a GET gives next (section 5)", () => {
  it("equals the following GET, tag included, with the members the body left out", async () => {
    const r = rig();
    await seed(r.inner, "/pets/fido", { members: { a: 1 } });
    const res = await put(r, "/pets/fido", "alice", { b: 2 });
    assert.equal(res.status, 200);
    const body = await res.json();
    const next = await get(r, "/pets/fido", "alice");
    assert.deepEqual(body, { a: 1, b: 2 });
    assert.deepEqual(body, next.body);
    assert.equal(res.headers.get("etag"), next.res.headers.get("etag"));
  });

  it("a create answers 201 with what a GET gives next", async () => {
    const r = rig();
    const res = await put(r, "/pets/fido", "alice", { a: 1, b: null });
    assert.equal(res.status, 201);
    const next = await get(r, "/pets/fido", "alice");
    assert.deepEqual(await res.json(), next.body);
    assert.equal(res.headers.get("etag"), next.res.headers.get("etag"));
  });

  it("leaves out a member the caller may not read and carries the caller's own tag", async () => {
    const r = rig({
      dataProperties: [{ pattern: "pets", name: "secret", acl: { read: ["sub:alice"] } }],
    });
    await seed(r.inner, "/pets/fido", {
      owner: "alice",
      members: { secret: "s", n: 1 },
      policy: { read: ["public"], write: ["public"] },
    });
    const res = await put(r, "/pets/fido", "bob", { n: 2 });
    assert.equal(res.status, 200);
    const next = await get(r, "/pets/fido", "bob");
    assert.deepEqual(await res.json(), { n: 2 });
    assert.deepEqual(next.body, { n: 2 });
    assert.equal(res.headers.get("etag"), next.res.headers.get("etag"));
    assert.deepEqual(await stored(r), { secret: "s", n: 2 }, "the hidden member is kept");
  });

  it("includes an inherited default, as the GET does", async () => {
    const r = rig({
      dataProperties: [{ pattern: "pets/fido", name: "color", inherit: true, default: "grey" }],
    });
    await seed(r.inner, "/pets/fido", { members: { n: 1 } });
    const res = await put(r, "/pets/fido", "alice", { n: 2 });
    assert.equal(res.status, 200);
    const next = await get(r, "/pets/fido", "alice");
    assert.deepEqual(next.body, { n: 2, color: "grey" });
    assert.deepEqual(await res.json(), next.body);
    assert.equal(res.headers.get("etag"), next.res.headers.get("etag"));
    assert.deepEqual(await stored(r), { n: 2 }, "the default is not stored");
  });
});

describe("a faulty ancestor ends a conditional DELETE or PUT 503 and writes nothing (P1 review)", () => {
  const decl = [{ pattern: "a/b/c", name: "color", inherit: true, default: "grey" }];
  const down = new Set<string>();
  const flaky = (o: ObjectStore) => ({
    ...o,
    getObject: (p: string) => {
      if (down.has(p)) throw new Error("store down");
      return o.getObject(p);
    },
  });
  const setup = async () => {
    down.clear();
    const r = rig({ dataProperties: decl, objects: flaky });
    await seed(r.inner, "/a", { members: { color: "red" } });
    await seed(r.inner, "/a/b", { members: { color: "blue" } });
    await seed(r.inner, "/a/b/c", { members: { n: 1 } });
    // a tag taken while the walk works, so a 412 would show the fault was not seen first
    return { r, old: (await tag(r, "/a/b/c", "alice")) ?? "" };
  };
  const faults: [string, (r: Rig) => Promise<void>][] = [
    ["its getObject fails", async () => void down.add("/a/b")],
    [
      "its policy is unparseable",
      async (r) => {
        const cur = (await r.inner.getObject("/a/b")) as Stored;
        assert.ok(
          await r.inner.putObject?.(
            "/a/b",
            { owner: "alice", members: cur.members, policy: { bogus: 1 } },
            cur.version,
          ),
        );
      },
    ],
  ];

  for (const [name, fault] of faults) {
    for (const method of ["DELETE", "PUT"]) {
      it(`${method} with If-Match: ${name} is 503 and the object is unchanged`, async () => {
        const { r, old } = await setup();
        await fault(r);
        r.spy.calls.length = 0;
        const res = await r.call(method, "/a/b/c", {
          as: "alice",
          headers: { "if-match": old },
          ...(method === "PUT" ? { body: { n: 2 } } : {}),
        });
        await assertProblem(res, 503, "unavailable");
        assert.ok(!r.spy.calls.includes("putObject") && !r.spy.calls.includes("deleteObject"));
        assert.deepEqual(await stored(r, "/a/b/c"), { n: 1 });
      });
    }
  }
});

describe("a very deep path does not overflow the walk (P3 review)", () => {
  it("GET at depth 3000 answers the inherited value", async () => {
    const r = rig({
      maxPathBytes: 8192,
      dataProperties: [{ pattern: "a", name: "c", inherit: true }],
    });
    await seed(r.inner, "/a", { policy: PUBLIC, members: { c: "red" } });
    await seed(r.inner, `/${Array(3000).fill("a").join("/")}`, {
      policy: PUBLIC,
      members: { n: 1 },
    });
    const { status, body } = await get(r, `/${Array(3000).fill("a").join("/")}`, "bob");
    assert.equal(status, 200, "a stack overflow in the walk surfaces as 503");
    assert.deepEqual(body, { n: 1, c: "red" });
  });
});

describe("a PUT that only removes members is not refused for size (code review)", () => {
  it("removing a member of an object over the cap answers 200 and shrinks it, though it stays over", async () => {
    const r = rig({ maxObjectBytes: 1024 });
    const big = "x".repeat(2000);
    await seed(r.inner, "/pets/fido", { members: { a: big, b: big } });
    const res = await put(r, "/pets/fido", "alice", { a: null });
    assert.equal(res.status, 200);
    assert.deepEqual(await stored(r), { b: big });
  });
});

// #246 (draft l.1501): a member acl of claim:act=<v> parses but, the act claim being unexposed, admits nobody.
describe("a member acl on claim:act (#246)", () => {
  const decls = [
    { pattern: "pets", name: "secret", acl: { read: ["claim:act=x", "claim:tier=gold"] } },
  ];
  const as = (claims: Record<string, unknown>) => JSON.stringify({ sub: "d", claims });
  const read = async (claims: Record<string, unknown>) => {
    const r = rig({ dataProperties: decls });
    await seed(r.inner, "/pets/fido", {
      owner: "zed",
      policy: PUBLIC,
      members: { secret: "s1", n: 1 },
    });
    return get(r, "/pets/fido", as(claims));
  };

  for (const act of ["x", { sub: "x" }]) {
    it(`hides the member from a principal whose only match is act=${JSON.stringify(act)}`, async () => {
      const { status, body } = await read({ act });
      assert.equal(status, 200);
      assert.deepEqual(body, { n: 1 });
    });
    it(`still shows it when another matcher in the acl matches (act=${JSON.stringify(act)})`, async () => {
      assert.deepEqual((await read({ act, tier: "gold" })).body, { secret: "s1", n: 1 });
    });
  }
});

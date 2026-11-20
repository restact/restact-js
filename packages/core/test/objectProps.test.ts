// ADR 0017 section 6 (P3): the `object` import's `get` and `getAt` honour declared data properties, as the data
// plane `GET` does. Stub runner over a real core and `memoryStore()`; the real runner is objectReal.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { put, verbProblem } from "./invoke.helpers.ts";
import { asyncStore, type Fn, NONE, objectRig, run, seed, text } from "./object.helpers.ts";

const PUB = { read: ["public"], write: ["public"] };
const OWN = { read: ["owner"], write: ["owner"] };

describe("a member hidden by its read acl is none (section 6)", () => {
  const decls = [{ pattern: "pets", name: "secret", acl: { read: ["sub:alice"] } }];
  const setup = async () => {
    const r = objectRig({ dataProperties: decls });
    await seed(r.inner, "/pets/fido", { policy: PUB, members: { secret: "s1", n: 1 } });
    return r;
  };

  it("getAt: alice reads it, bob gets none, and an undeclared member still reads for bob", async () => {
    const r = await setup();
    r.use((o) => [o.getAt?.("pets/fido", "secret"), o.getAt?.("pets/fido", "n")]);
    await put(r, "z:v");
    assert.deepEqual((await run(r, "z:v", "alice")).out, [text("s1"), { tag: "json", val: "1" }]);
    assert.deepEqual((await run(r, "z:v", "bob")).out, [NONE, { tag: "json", val: "1" }]);
    assert.equal(r.imports().length, 2, "the verb ran twice (the intercept fired)");
  });

  it("get of the bound path: the same, and equal to what the data plane GET shows that caller", async () => {
    const r = await setup();
    r.use((o) => o.get?.("secret"));
    await put(r, "pets/fido:v");
    assert.deepEqual((await run(r, "pets/fido:v", "alice")).out, text("s1"));
    assert.equal((await run(r, "pets/fido:v", "bob")).out, NONE);
    // premise: the plane agrees, so the import does not diverge from it
    const bob = await (await r.call("GET", "/pets/fido", { as: "bob" })).json();
    assert.equal("secret" in bob, false);
  });

  it("a hidden member is indistinguishable from an unset one", async () => {
    const r = await setup();
    r.use((o) => [o.getAt?.("pets/fido", "secret"), o.getAt?.("pets/fido", "nope")]);
    await put(r, "z:v");
    assert.deepEqual((await run(r, "z:v", "bob")).out, [NONE, NONE]);
  });
});

describe("an inherited member through getAt matches the data plane GET (section 6)", () => {
  const decls = [
    { pattern: "pets", name: "color", inherit: true },
    { pattern: "dflt", name: "mood", inherit: true, default: "calm" },
  ];
  async function setup() {
    const r = objectRig({ dataProperties: decls });
    await seed(r.inner, "/pets", { owner: "carol", policy: PUB, members: { color: "red" } });
    // alice's own object: only alice may read it, so bob's walk skips it for /pets
    await seed(r.inner, "/pets/a", { owner: "alice", policy: OWN, members: { color: "blue" } });
    await seed(r.inner, "/pets/a/b", { owner: "carol", policy: PUB, members: { n: 1 } });
    await seed(r.inner, "/dflt/x", { owner: "carol", policy: PUB, members: { n: 1 } });
    r.use((o) => [
      o.getAt?.("pets/a/b", "color"),
      o.getAt?.("dflt/x", "mood"),
      o.getAt?.("pets/free/kid", "color"),
    ]);
    await put(r, "z:v");
    return r;
  }

  for (const who of ["alice", "bob"]) {
    it(`for ${who}`, async () => {
      const r = await setup();
      const out = (await run(r, "z:v", who)).out as unknown[];
      const plane = async (p: string) => (await r.call("GET", p, { as: who })).json();
      const [c, m] = [(await plane("/pets/a/b")).color, (await plane("/dflt/x")).mood];
      assert.equal(c, who === "alice" ? "blue" : "red", "premise: the holder differs by caller");
      assert.equal(m, "calm", "premise: the default applies");
      assert.deepEqual(out[0], text(c));
      assert.deepEqual(out[1], text(m));
      assert.equal(out[2], NONE, "a path with no object inherits nothing");
      assert.equal((await r.call("GET", "/pets/free/kid", { as: who })).status, 404);
    });
  }

  it("a store failure on an ancestor is the frame's 503 even when the verb catches it", async () => {
    const r = objectRig({
      dataProperties: decls,
      objects: (i: ObjectStore) => ({
        ...i,
        getObject: (p: string) => {
          if (p === "/pets") throw new Error("db down");
          return i.getObject(p);
        },
      }),
    });
    await seed(r.inner, "/pets/a", { policy: PUB, members: { n: 1 } });
    r.use(async (o) => {
      try {
        return await o.getAt?.("pets/a", "color");
      } catch {
        return "caught";
      }
    });
    await put(r, "z:v");
    await verbProblem(await r.call("POST", "/z:v", { as: "alice", body: "x" }), 503, "unavailable");
    assert.equal(r.imports().length, 1, "the verb ran");
  });
});

describe("a buffered set on a free path counts toward existence (section 6)", () => {
  it("before it the frame's get of an inherit member is none; after it, the ancestor's value", async () => {
    const r = objectRig({ dataProperties: [{ pattern: "pets", name: "color", inherit: true }] });
    await seed(r.inner, "/pets", { owner: "carol", policy: PUB, members: { color: "red" } });
    r.use(async (o) => {
      const before = o.get?.("color");
      await o.set?.("n", { tag: "json", val: "1" });
      return [before, o.get?.("color")];
    });
    await put(r, "pets/new:v");
    assert.deepEqual((await run(r, "pets/new:v", "alice")).out, [NONE, text("red")]);
  });
});

describe("a hidden stored member is absent for the walk, as on the data plane (section 6)", () => {
  const decls = [{ pattern: "a/b", name: "x", inherit: true, acl: { read: ["owner"] } }];
  async function setup(own: Record<string, unknown>, use: Fn, route: string) {
    const r = objectRig({ dataProperties: decls });
    await seed(r.inner, "/a", { owner: "bob", policy: PUB, members: { x: "bobs" } });
    await seed(r.inner, "/a/b", { owner: "alice", policy: PUB, members: own });
    r.use(use);
    await put(r, route);
    return r;
  }

  it("bob reads his holder's value when /a/b stores no x", async () => {
    const r = await setup({ n: 1 }, (o) => o.getAt?.("a/b", "x"), "z:v");
    assert.deepEqual((await run(r, "z:v", "bob")).out, text("bobs"));
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("bob reads it too when alice stored an x he may not read; alice reads her own", async () => {
    const r = await setup({ n: 1, x: "alices" }, (o) => o.getAt?.("a/b", "x"), "z:v");
    assert.deepEqual((await run(r, "z:v", "bob")).out, text("bobs"));
    assert.deepEqual((await run(r, "z:v", "alice")).out, text("alices"));
  });

  it("get of the bound path agrees", async () => {
    const r = await setup({ n: 1, x: "alices" }, (o) => o.get?.("x"), "a/b:v");
    assert.deepEqual((await run(r, "a/b:v", "bob")).out, text("bobs"));
  });
});

describe("a very deep path does not overflow the walk (P3 review)", () => {
  it("getAt at depth 3000 gives the inherited value", async () => {
    const deep = Array(3000).fill("a").join("/");
    const r = objectRig({
      maxPathBytes: 8192,
      dataProperties: [{ pattern: "a", name: "c", inherit: true }],
    });
    await seed(r.inner, "/a", { owner: "carol", policy: PUB, members: { c: "red" } });
    await seed(r.inner, `/${deep}`, { owner: "carol", policy: PUB, members: { n: 1 } });
    r.use((o) => o.getAt?.(deep, "c"));
    await put(r, "z:v");
    assert.deepEqual((await run(r, "z:v", "bob")).out, text("red"));
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });
});

describe("regression guards for the walk (P3 review)", () => {
  it("over the async store, getAt and the data plane GET give the inherited value", async () => {
    const r = objectRig({
      dataProperties: [{ pattern: "pets", name: "color", inherit: true }],
      objects: asyncStore,
    });
    await seed(r.inner, "/pets", { owner: "carol", policy: PUB, members: { color: "red" } });
    await seed(r.inner, "/pets/a/b", { owner: "carol", policy: PUB, members: { n: 1 } });
    r.use((o) => o.getAt?.("pets/a/b", "color"));
    await put(r, "z:v");
    assert.deepEqual((await run(r, "z:v", "bob")).out, text("red"));
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    const g = await (await r.call("GET", "/pets/a/b", { as: "bob" })).json();
    assert.deepEqual(g, { n: 1, color: "red" });
  });

  it("only: getAt(X) succeeds when a farther ancestor needed for another inherit name Y fails", async () => {
    // /a/b/c inherits x from /a/b (found there, walk ends) and y from /a, which the store cannot read.
    const r = objectRig({
      dataProperties: [
        { pattern: "a", name: "x", inherit: true },
        { pattern: "a", name: "y", inherit: true },
      ],
      objects: (i: ObjectStore) => ({
        ...i,
        getObject: (p: string) => {
          if (p === "/a") throw new Error("db down");
          return i.getObject(p);
        },
      }),
    });
    await seed(r.inner, "/a/b", { owner: "carol", policy: PUB, members: { x: "bx" } });
    await seed(r.inner, "/a/b/c", { owner: "carol", policy: PUB, members: { n: 1 } });
    r.use((o) => o.getAt?.("a/b/c", "x"));
    await put(r, "z:v");
    assert.deepEqual((await run(r, "z:v", "bob")).out, text("bx"));
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("a buffered removal of an inherit name on an existing bound object reads the inherited value", async () => {
    const r = objectRig({ dataProperties: [{ pattern: "pets", name: "color", inherit: true }] });
    await seed(r.inner, "/pets", { owner: "carol", policy: PUB, members: { color: "red" } });
    await seed(r.inner, "/pets/old", { owner: "alice", policy: PUB, members: { color: "green" } });
    r.use(async (o) => {
      await o.remove?.("color");
      return o.get?.("color");
    });
    await put(r, "pets/old:v");
    assert.deepEqual((await run(r, "pets/old:v", "alice")).out, text("red"));
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("a buffer holding only removals on a free path reads none", async () => {
    const r = objectRig({ dataProperties: [{ pattern: "pets", name: "color", inherit: true }] });
    await seed(r.inner, "/pets", { owner: "carol", policy: PUB, members: { color: "red" } });
    r.use(async (o) => {
      await o.set?.("color", text("x"));
      await o.remove?.("color"); // the buffer now holds only a removal, at a path with no object
      return o.get?.("color");
    });
    await put(r, "pets/free:v");
    assert.equal((await run(r, "pets/free:v", "alice")).out, NONE);
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("a free bound path with buffered sets judges an owner read acl with the caller as owner", async () => {
    const r = objectRig({
      dataProperties: [{ pattern: "pets", name: "mine", acl: { read: ["owner"] } }],
    });
    r.use(async (o) => {
      await o.set?.("mine", text("v"));
      return o.get?.("mine");
    });
    await put(r, "pets/free:v");
    assert.deepEqual((await run(r, "pets/free:v", "alice")).out, text("v"));
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });
});

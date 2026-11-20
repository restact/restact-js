// ADR 0017 section 6 (P3): the `object` import's `get` and `getAt` honour declared data properties, as the data
// plane `GET` does. Stub runner over a real core and `memoryStore()`; the real runner is objectReal.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { assertProblem } from "./helpers.ts";
import { put, verbProblem } from "./invoke.helpers.ts";
import {
  asyncStore,
  type Fn,
  IN_PROCESS,
  NONE,
  objectRig,
  refusal,
  run,
  seed,
  text,
} from "./object.helpers.ts";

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

// --- writes: ADR 0017 sections 7 and 9 (P4) ---------------------------------------------------------------------

const members = async (r: { inner: ObjectStore }, path: string) =>
  (await r.inner.getObject(path))?.members;
const puts = (r: { spy: { calls: string[] } }) =>
  r.spy.calls.filter((c) => c === "putObject").length;
const val = (s: string) => ({ tag: "json", val: JSON.stringify(s) });

describe("an acl write refusal ends the frame even when the verb catches it (section 9)", () => {
  // Only alice may write `secret`; bob may read and write the object itself.
  const decls = [
    { pattern: "pets", name: "secret", acl: { read: ["public"], write: ["sub:alice"] } },
  ];
  const setup = async () => {
    const r = objectRig({ dataProperties: decls });
    await seed(r.inner, "/pets/fido", { owner: "carol", policy: PUB, members: { n: 0 } });
    return r;
  };

  it("the frame answers 403 forbidden whatever the verb returns, and the bound buffer is discarded", async () => {
    const r = await setup();
    r.use(async (o) => {
      await o.set?.("n", val("1")); // buffered before the refusal
      const e = await refusal(() => o.set?.("secret", val("x")));
      return `survived:${e.code}`;
    });
    await put(r, "pets/fido:v");
    r.spy.calls.length = 0;
    const res = await run(r, "pets/fido:v", "bob");
    await verbProblem(res.res, 403, "forbidden", ":v");
    assert.deepEqual(await members(r, "/pets/fido"), { n: 0 });
    assert.equal(puts(r), 0, "nothing was committed");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("later writes are refused with the same code; a setAt made before the refusal stays", async () => {
    const r = await setup();
    const later: string[] = [];
    r.use(async (o) => {
      await o.setAt?.("x/kept", "v", val("1")); // committed at the call
      await refusal(() => o.set?.("secret", val("x")));
      later.push(
        (await refusal(() => o.set?.("n", val("2")))).code,
        (await refusal(() => o.setAt?.("x/after", "v", val("2")))).code,
        (await refusal(() => o.remove?.("n"))).code,
      );
      return "done";
    });
    await put(r, "pets/fido:v");
    await verbProblem((await run(r, "pets/fido:v", "bob")).res, 403, "forbidden", ":v");
    assert.deepEqual(later, ["forbidden", "forbidden", "forbidden"]);
    assert.deepEqual(await members(r, "/x/kept"), { v: "1" }, "an earlier setAt stays");
    assert.equal(await members(r, "/x/after"), undefined, "a later setAt was refused");
    assert.deepEqual(await members(r, "/pets/fido"), { n: 0 });
  });

  it("a setAt refused by the acl at another path ends the frame too", async () => {
    const r = await setup();
    await seed(r.inner, "/pets/rex", { owner: "carol", policy: PUB, members: { n: 0 } });
    r.use(async (o) => {
      await refusal(() => o.setAt?.("pets/rex", "secret", val("x")));
      return "done";
    });
    await put(r, "z:v");
    await verbProblem((await run(r, "z:v", "bob")).res, 403, "forbidden", ":v");
    assert.deepEqual(await members(r, "/pets/rex"), { n: 0 });
  });

  it("alice, whom the acl admits, writes and the frame is not ended", async () => {
    const r = await setup();
    r.use((o) => o.set?.("secret", val("x")));
    await put(r, "pets/fido:v");
    assert.equal((await run(r, "pets/fido:v", "alice")).status, 200);
    assert.deepEqual(await members(r, "/pets/fido"), { n: 0, secret: "x" });
  });
});

describe("a refusal by the object's own policy stays catchable (section 9, ADR 0013 unchanged)", () => {
  it("the verb catches it, writes on, and the frame is 200", async () => {
    const r = objectRig({ dataProperties: [{ pattern: "pets", name: "secret" }] });
    await seed(r.inner, "/pets/fido", {
      owner: "carol",
      policy: { read: ["public"], write: ["owner"] },
      members: { n: 0 },
    });
    r.use(async (o) => {
      const e = await refusal(() => o.setAt?.("pets/fido", "n", val("1")));
      await o.setAt?.("x/y", "v", val("1")); // still allowed
      return e.code;
    });
    await put(r, "z:v");
    const res = await run(r, "z:v", "bob");
    assert.deepEqual([res.status, res.out], [200, "forbidden"]);
    assert.deepEqual(await members(r, "/x/y"), { v: "1" });
    assert.deepEqual(await members(r, "/pets/fido"), { n: 0 });
  });
});

describe("final (section 7 step 13, section 9)", () => {
  const decls = [{ pattern: "pets", name: "id", final: true }];
  // alice owns all three objects and may write them; `id` is set on fido and rex, not on new.
  const setup = async () => {
    const r = objectRig({ dataProperties: decls });
    await seed(r.inner, "/pets/fido", { owner: "alice", members: { id: "1", n: 0 } });
    await seed(r.inner, "/pets/rex", { owner: "alice", members: { id: "2", n: 0 } });
    await seed(r.inner, "/pets/new", { owner: "alice", members: { n: 0 } });
    return r;
  };
  type W = (o: Parameters<Fn>[0]) => Promise<{ code: string }>;
  const writes: [string, string, W][] = [
    ["set", "pets/fido:v", (o) => refusal(() => o.set?.("id", val("9")))],
    ["setAt", "z:v", (o) => refusal(() => o.setAt?.("pets/rex", "id", val("9")))],
    ["remove", "pets/fido:v", (o) => refusal(() => o.remove?.("id"))],
    ["removeAt", "z:v", (o) => refusal(() => o.removeAt?.("pets/rex", "id"))],
    ["set of the same value", "pets/fido:v", (o) => refusal(() => o.set?.("id", val("1")))],
  ];
  for (const [f, route, w] of writes) {
    it(`${f} of a set final property is property-final, ends the frame with 409, and changes nothing`, async () => {
      const r = await setup();
      let seen = "";
      r.use(async (o) => {
        if (route === "pets/fido:v") await o.set?.("n", val("1")); // a buffered write the abort discards
        seen = (await w(o)).code;
        return "survived";
      });
      await put(r, route);
      const res = await run(r, route, "alice");
      await assertProblem(res.res, 409, "property-final");
      assert.equal(seen, "property-final");
      assert.deepEqual(await members(r, "/pets/fido"), { id: "1", n: 0 });
      assert.deepEqual(await members(r, "/pets/rex"), { id: "2", n: 0 });
    });
  }

  it("the message is one fixed sentence that names neither the path nor the name", async () => {
    const r = await setup();
    r.use((o) => o.setAt?.("pets/rex", "id", val("9")));
    await put(r, "z:v");
    const body = await assertProblem((await run(r, "z:v", "alice")).res, 409, "property-final");
    assert.doesNotMatch(JSON.stringify(body), /rex|"id"|pets/);
  });

  it("an unset final property is written once, and a removal of it passes", async () => {
    const r = await setup();
    r.use(async (o) => {
      await o.remove?.("id"); // unset: passes
      await o.set?.("id", val("7"));
      return "ok";
    });
    await put(r, "pets/new:v");
    assert.equal((await run(r, "pets/new:v", "alice")).status, 200);
    assert.deepEqual(await members(r, "/pets/new"), { n: 0, id: "7" });
  });

  it("a second set of a final member in one frame is property-final, and the frame writes nothing", async () => {
    const r = await setup();
    r.use(async (o) => {
      await o.set?.("id", val("7"));
      return (await refusal(() => o.set?.("id", val("8")))).code;
    });
    await put(r, "pets/new:v");
    await assertProblem((await run(r, "pets/new:v", "alice")).res, 409, "property-final");
    assert.deepEqual(await members(r, "/pets/new"), { n: 0 });
  });

  it("a buffered set then a remove of a final member is property-final too", async () => {
    // Step 13 judges the stored members together with the frame's buffer.
    const r = await setup();
    r.use(async (o) => {
      await o.set?.("id", val("7"));
      return (await refusal(() => o.remove?.("id"))).code;
    });
    await put(r, "pets/new:v");
    await assertProblem((await run(r, "pets/new:v", "alice")).res, 409, "property-final");
  });

  it("a free path: the first set is buffered, the second in the frame is property-final, nothing is created", async () => {
    const r = await setup();
    r.use(async (o) => {
      await o.set?.("id", val("7"));
      return (await refusal(() => o.set?.("id", val("8")))).code;
    });
    await put(r, "pets/free:v");
    await assertProblem((await run(r, "pets/free:v", "alice")).res, 409, "property-final");
    assert.equal(await members(r, "/pets/free"), undefined);
  });

  it("two frames that set an unset final member at once: one commits, the other's commit is property-final", async () => {
    const r = await setup();
    let at = 0;
    let open!: () => void;
    const gate = new Promise<void>((res) => {
      open = res;
    });
    r.use(async (o) => {
      const mine = ++at;
      await o.set?.("id", val(`v${mine}`)); // both calls see it unset
      if (at === 2) open();
      await gate; // neither returns (so neither commits) until both have set
      return "set";
    });
    await put(r, "pets/new:v");
    const [a, b] = await Promise.all([
      run(r, "pets/new:v", "alice"),
      run(r, "pets/new:v", "alice"),
    ]);
    assert.equal(at, 2, "both frames ran (the intercept fired)");
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    const lost = [a, b].find((x) => x.status === 409);
    await assertProblem(lost?.res as Response, 409, "property-final");
    const id = (await members(r, "/pets/new"))?.id;
    assert.ok(id === "v1" || id === "v2", `the winner's value is kept, got ${String(id)}`);
  });
});

describe("a sync store keeps the read imports synchronous for an inherited declared name (P3 review)", () => {
  it("getAt, get and shape return no promise in process", async () => {
    const r = objectRig({
      flags: IN_PROCESS,
      dataProperties: [{ pattern: "pets", name: "color", inherit: true }],
    });
    await seed(r.inner, "/pets", { owner: "carol", policy: PUB, members: { color: "red" } });
    await seed(r.inner, "/pets/a", { owner: "carol", policy: PUB, members: { n: 1 } });
    r.use((o) => {
      const probe = (x: unknown) => typeof (x as { then?: unknown } | undefined)?.then;
      const [a, g, s] = [o.getAt?.("pets/a", "color"), o.get?.("color"), o.shape?.()];
      return [probe(a), probe(g), probe(s), a];
    });
    await put(r, "pets/a:v");
    assert.deepEqual((await run(r, "pets/a:v", "bob")).out, [
      "undefined",
      "undefined",
      "undefined",
      text("red"),
    ]);
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });
});

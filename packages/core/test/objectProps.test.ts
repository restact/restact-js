// ADR 0018 section 6 (P3): the `object` import's `get` and `getAt` honour declared data properties, as the data
// plane `GET` does. Stub runner over a real core and `memoryStore()`; the real runner is objectReal.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { calls } from "./compose.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putPublic, verbProblem } from "./invoke.helpers.ts";
import {
  asyncStore,
  type Fn,
  IN_PROCESS,
  NONE,
  type Obj,
  objectRig,
  refusal,
  rewrite,
  run,
  seed,
  text,
} from "./object.helpers.ts";
import { ask } from "./objectQuery.helpers.ts";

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
    await putPublic(r, "z:v");
    assert.deepEqual((await run(r, "z:v", "alice")).out, [text("s1"), { tag: "json", val: "1" }]);
    assert.deepEqual((await run(r, "z:v", "bob")).out, [NONE, { tag: "json", val: "1" }]);
    assert.equal(r.imports().length, 2, "the verb ran twice (the intercept fired)");
  });

  it("get of the bound path: the same, and equal to what the data plane GET shows that caller", async () => {
    const r = await setup();
    r.use((o) => o.get?.("secret"));
    await putPublic(r, "pets/fido:v");
    assert.deepEqual((await run(r, "pets/fido:v", "alice")).out, text("s1"));
    assert.equal((await run(r, "pets/fido:v", "bob")).out, NONE);
    // premise: the plane agrees, so the import does not diverge from it
    const bob = await (await r.call("GET", "/pets/fido", { as: "bob" })).json();
    assert.equal("secret" in bob, false);
  });

  it("a hidden member is indistinguishable from an unset one", async () => {
    const r = await setup();
    r.use((o) => [o.getAt?.("pets/fido", "secret"), o.getAt?.("pets/fido", "nope")]);
    await putPublic(r, "z:v");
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
    await putPublic(r, "z:v");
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
    await putPublic(r, route);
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
    await putPublic(r, "z:v");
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
    await putPublic(r, "z:v");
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
    await putPublic(r, "z:v");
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

// --- writes: ADR 0018 sections 7 and 9 (P4) ---------------------------------------------------------------------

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
    await putPublic(r, "pets/fido:v");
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
    await putPublic(r, "pets/fido:v");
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
    await putPublic(r, "z:v");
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
    await putPublic(r, "z:v");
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
    await putPublic(r, "pets/a:v");
    assert.deepEqual((await run(r, "pets/a:v", "bob")).out, [
      "undefined",
      "undefined",
      "undefined",
      text("red"),
    ]);
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });
});

describe("a sync store keeps the imports synchronous for a shared name (P5 review)", () => {
  it("get, set and shape return no promise in process", async () => {
    const r = objectRig({ flags: IN_PROCESS, dataProperties: shared(ADMIT) });
    await seed(r.inner, "/a/1", { owner: "carol", policy: PUB, members: { n: 1 } });
    await seed(r.inner, KEY, { owner: null, members: { count: 4 } });
    r.use((o) => {
      const probe = (x: unknown) => typeof (x as { then?: unknown } | undefined)?.then;
      return [probe(o.get?.("count")), probe(o.set?.("count", num(5))), probe(o.shape?.())];
    });
    await putPublic(r, "a/1:v");
    assert.deepEqual((await run(r, "a/1:v", "bob")).out, ["undefined", "undefined", "undefined"]);
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });
});

describe("a non-reader at step 9 gets the free path's answer (section 7)", () => {
  const CAROL = { read: ["sub:carol"], write: ["sub:carol"] };
  type Got = { code: string; message: string };
  // bob's setAt of `s` at `path`; returns the refusal the verb saw and the frame's response.
  const attempt = async (
    decl: string[],
    policy: { read: string[]; write: string[] },
    path: string,
    rm = false,
  ) => {
    const r = objectRig({ dataProperties: [{ pattern: "pets", name: "s", acl: { write: decl } }] });
    await seed(r.inner, "/pets/fido", { owner: "carol", policy, members: { n: 0 } });
    let got: Got = { code: "unset", message: "" };
    r.use(async (o) => {
      got = await refusal(() => (rm ? o.removeAt?.(path, "s") : o.setAt?.(path, "s", val("x"))));
      return "survived";
    });
    await putPublic(r, "z:v");
    const res = await run(r, "z:v", "bob");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    return { got, res, r };
  };

  it("(a) an acl that refuses the caller: forbidden, 403 even caught, equal to the free path's", async () => {
    const hidden = await attempt(["sub:alice"], CAROL, "pets/fido");
    const free = await attempt(["sub:alice"], CAROL, "pets/none");
    assert.equal(free.got.code, "forbidden", "premise: the free path refuses");
    assert.deepEqual(hidden.got, free.got);
    await verbProblem(hidden.res.res, 403, "forbidden", ":v");
    await verbProblem(free.res.res, 403, "forbidden", ":v");
    assert.deepEqual(await members(hidden.r, "/pets/fido"), { n: 0 });
  });

  it("(b) write [owner]: not-found, catchable, 200, equal to the free path (bob would own it)", async () => {
    const hidden = await attempt(["owner"], CAROL, "pets/fido", true);
    const free = await attempt(["owner"], CAROL, "pets/none", true);
    assert.equal(free.got.code, "not-found", "premise");
    assert.deepEqual(hidden.got, free.got);
    assert.equal(hidden.res.status, 200);
    assert.equal(hidden.res.out, "survived");
  });

  it("(c) a writer who cannot read: not-found, not forbidden, and the frame goes on", async () => {
    const hidden = await attempt(
      ["owner"],
      { read: ["sub:carol"], write: ["public"] },
      "pets/fido",
      true,
    );
    assert.equal(hidden.got.code, "not-found");
    assert.equal(hidden.res.status, 200);
    assert.deepEqual(await members(hidden.r, "/pets/fido"), { n: 0 });
  });

  // removeAt answers not-found before the acl is reached, so a set is what judges `owner` as the caller at a free path.
  const cases: [string, { read: string[]; write: string[] }][] = [
    ["neither reads nor writes", CAROL],
    ["writes but cannot read", { read: ["sub:carol"], write: ["public"] }],
  ];
  for (const [label, policy] of cases) {
    it(`(d) a setAt under write [owner] by one who ${label}: not-found, the frame goes on`, async () => {
      const free = await attempt(["owner"], policy, "pets/none");
      assert.equal(
        free.got.code,
        "ok",
        "premise: at a free path bob would own it, so the set succeeds",
      );
      const hidden = await attempt(["owner"], policy, "pets/fido");
      assert.deepEqual(hidden.got, { code: "not-found", message: "no such object" });
      assert.deepEqual([hidden.res.status, hidden.res.out], [200, "survived"]);
      assert.deepEqual(await members(hidden.r, "/pets/fido"), { n: 0 });
    });
  }
});

describe("owner in a property write acl is the object's $owner (section 3)", () => {
  const setup = async () => {
    const r = objectRig({ dataProperties: [{ pattern: "pets", name: "s" }] });
    await seed(r.inner, "/pets/fido", { owner: "carol", policy: PUB, members: { n: 0 } });
    return r;
  };

  it("bob is forbidden and the frame ends, even when the verb catches it", async () => {
    const r = await setup();
    r.use(async (o) => (await refusal(() => o.set?.("s", val("x")))).code);
    await putPublic(r, "pets/fido:v");
    await verbProblem((await run(r, "pets/fido:v", "bob")).res, 403, "forbidden", ":v");
    assert.deepEqual(await members(r, "/pets/fido"), { n: 0 });
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("carol, the owner, writes it", async () => {
    const r = await setup();
    r.use((o) => o.set?.("s", val("x")));
    await putPublic(r, "pets/fido:v");
    assert.equal((await run(r, "pets/fido:v", "carol")).status, 200);
    assert.deepEqual(await members(r, "/pets/fido"), { n: 0, s: "x" });
  });

  it("judged again at commit: an owner change during the verb refuses the bound commit", async () => {
    const r = await setup();
    r.use(async (o) => {
      await o.set?.("s", val("x")); // admitted: carol owns it
      await rewrite(r.inner, "/pets/fido", { owner: "dave" });
      return "done";
    });
    await putPublic(r, "pets/fido:v");
    await verbProblem((await run(r, "pets/fido:v", "carol")).res, 403, "forbidden", ":v");
    assert.deepEqual(await members(r, "/pets/fido"), { n: 0 });
  });
});

describe("the abort and composed calls (section 9, Q7)", () => {
  const decls = [{ pattern: "pets", name: "secret", acl: { write: ["sub:alice"] } }];
  type Inv = { compose: { invoke: (...a: unknown[]) => Promise<Uint8Array> } };
  const invoke = (c: { opts: { imports?: unknown; deadlineMs: number } }) =>
    (c.opts.imports as Inv).compose.invoke("c/d:v", new Uint8Array(), {
      remainingMs: c.opts.deadlineMs,
    });
  const setup = async () => {
    const r = objectRig({ dataProperties: decls });
    await seed(r.inner, "/pets/fido", { owner: "carol", policy: PUB, members: { n: 0 } });
    await seed(r.inner, "/c/d", { owner: "carol", policy: PUB, members: { k: 0 } });
    await putPublic(r, "c/d:v", { src: "child" });
    return r;
  };

  it("after a caught acl refusal, a composed call is refused with the same code and the child never runs", async () => {
    const r = await setup();
    let childRan = 0;
    let code = "unset";
    r.use(async (o, c) => {
      if (c.source === "child") {
        childRan++;
        await o.set?.("k", val("1"));
        return "kid";
      }
      await refusal(() => o.set?.("secret", val("x")));
      code = (await refusal(() => invoke(c))).code;
      return "survived";
    });
    await seed(r.inner, "/pets/p", { owner: "bob", policy: PUB, members: { n: 0 } });
    await putPublic(r, "pets/p:v", { src: "parent", query: calls("c/d:v") });
    await verbProblem((await run(r, "pets/p:v", "bob")).res, 403, "forbidden", ":v");
    assert.equal(code, "forbidden");
    assert.equal(childRan, 0, "the child did not run");
    assert.deepEqual(await members(r, "/c/d"), { k: 0 });
  });

  it("a child that aborts reaches the parent as a catchable compose failure; the parent still commits and is 200", async () => {
    const r = await setup();
    let code = "unset";
    let childRan = 0;
    r.use(async (o, c) => {
      if (c.source === "child") {
        childRan++;
        await refusal(() => o.setAt?.("pets/fido", "secret", val("x")));
        return "kid"; // the verb's return is overridden by its aborted frame
      }
      await o.set?.("n", val("1"));
      code = (await refusal(() => invoke(c))).code;
      return "parent-ok";
    });
    await seed(r.inner, "/pets/p", { owner: "bob", policy: PUB, members: { n: 0 } });
    await putPublic(r, "pets/p:v", { src: "parent", query: calls("c/d:v") });
    const res = await run(r, "pets/p:v", "bob");
    assert.equal(code, "forbidden", "premise: the child's abort reached the parent");
    assert.equal(childRan, 1, "the child ran, so the refusal is its abort, not a withheld compose");
    assert.deepEqual([res.status, res.out], [200, "parent-ok"]);
    assert.deepEqual(await members(r, "/pets/p"), { n: "1" });
    assert.deepEqual(await members(r, "/pets/fido"), { n: 0 });
  });
});

// --- shared scope: ADR 0018 section 8 (P5) ---------------------------------------------------------------------

const KEY = "/@shared/a/{id}"; // the record of every `shared` declaration on the pattern a/{id}
const num = (n: number) => ({ tag: "json", val: String(n) });
const SH = { pattern: "a/{id}", name: "count", scope: "shared" } as const;
const ADMIT = { read: ["public"], write: ["public"] };
const shared = (acl?: object) => [{ ...SH, ...(acl ? { acl } : {}) }];

describe("a shared name is one value for every object on the pattern (section 8)", () => {
  it("set through a/1 reads back through a/2, nothing is stored under either, one record holds it", async () => {
    const r = objectRig({ dataProperties: shared(ADMIT) });
    await seed(r.inner, "/a/1", { policy: PUB, members: { n: 0 } });
    await seed(r.inner, "/a/2", { policy: PUB, members: { n: 0 } });
    r.use((o) => (o.path?.() === "a/1" ? o.set?.("count", num(5)) : o.get?.("count")));
    await put(r, "a/1:v");
    await put(r, "a/2:v");
    assert.equal((await run(r, "a/1:v")).status, 200);
    assert.deepEqual((await run(r, "a/2:v")).out, num(5));
    assert.deepEqual(await members(r, "/a/1"), { n: 0 });
    assert.deepEqual(await members(r, "/a/2"), { n: 0 });
    assert.deepEqual(await members(r, KEY), { count: 5 });
    assert.equal((await r.inner.getObject(KEY))?.owner, null, "the record has no owner");
    assert.equal(r.imports().length, 2, "both verbs ran (the intercept fired)");
  });

  it("remove needs no object at the bound path", async () => {
    const r = objectRig({ dataProperties: shared(ADMIT) });
    await seed(r.inner, KEY, { owner: null, members: { count: 5, other: 1 } });
    r.use((o) => o.remove?.("count"));
    await put(r, "a/9:v");
    assert.equal((await run(r, "a/9:v")).status, 200);
    assert.deepEqual(await members(r, KEY), { other: 1 });
    assert.equal(await members(r, "/a/9"), undefined, "no object was created");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });
});

describe("a shared name is written only at the bound path (section 7 step 5)", () => {
  const setup = async () => {
    const r = objectRig({ dataProperties: shared(ADMIT) });
    await seed(r.inner, "/a/1", { policy: PUB, members: { n: 0 } });
    // an object that stores a member of the shared name itself: its $owner must never judge the shared acl
    await seed(r.inner, "/a/2", { owner: "carol", policy: PUB, members: { n: 0, count: 7 } });
    return r;
  };
  const forms: [string, (o: Obj) => unknown][] = [
    ["setAtIf", (o) => o.setAtIf?.("a/1", "count", num(1), num(0))],
    ["setAtIf with no expected value", (o) => o.setAtIf?.("a/1", "count", num(1), undefined)],
    ["setAt of another path", (o) => o.setAt?.("a/2", "count", num(1))],
    ["setAt of a free path", (o) => o.setAt?.("a/3", "count", num(1))],
    ["removeAt of another path", (o) => o.removeAt?.("a/2", "count")],
  ];
  for (const [what, f] of forms) {
    it(`${what} is forbidden with no store call, and the frame goes on`, async () => {
      const r = await setup();
      r.use(async (o) => (await refusal(() => f(o))).code);
      await put(r, "a/1:v");
      r.spy.calls.length = 0;
      assert.equal((await run(r, "a/1:v")).out, "forbidden");
      assert.deepEqual(r.spy.calls, []);
      assert.equal(await members(r, KEY), undefined, "no record was written");
      assert.deepEqual(await members(r, "/a/2"), { n: 0, count: 7 });
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    });
  }

  it("setAt naming the bound path writes it", async () => {
    const r = await setup();
    r.use((o) => o.setAt?.("a/1", "count", num(3)));
    await put(r, "a/1:v");
    assert.equal((await run(r, "a/1:v")).status, 200);
    assert.deepEqual(await members(r, KEY), { count: 3 });
    assert.deepEqual(await members(r, "/a/1"), { n: 0 });
  });
});

describe("the acl alone gates a shared write (section 8, Q5)", () => {
  it("a caller the bound object's policy refuses writes when the acl admits it", async () => {
    const r = objectRig({ dataProperties: shared(ADMIT) });
    await seed(r.inner, "/a/1", { owner: "carol", policy: OWN, members: { n: 0 } });
    r.use((o) => o.set?.("count", num(1)));
    await putPublic(r, "a/1:v");
    assert.equal((await run(r, "a/1:v", "bob")).status, 200);
    assert.deepEqual(await members(r, KEY), { count: 1 });
  });

  it("a caller the object's policy admits is refused when the acl refuses, and the frame ends", async () => {
    const r = objectRig({ dataProperties: shared({ read: ["public"], write: ["sub:alice"] }) });
    await seed(r.inner, "/a/1", { owner: "carol", policy: PUB, members: { n: 0 } });
    r.use(async (o) => (await refusal(() => o.set?.("count", num(1)))).code);
    await putPublic(r, "a/1:v");
    await verbProblem((await run(r, "a/1:v", "bob")).res, 403, "forbidden", ":v");
    assert.equal(await members(r, KEY), undefined);
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  for (const [who, owner] of [
    ["the object's owner", "alice"],
    ["a caller at a free path", undefined],
  ] as const) {
    it(`the default write refuses ${who}: forbidden, and the frame ends`, async () => {
      const r = objectRig({ dataProperties: shared() });
      if (owner) await seed(r.inner, "/a/1", { owner, policy: PUB, members: { n: 0 } });
      r.use(async (o) => (await refusal(() => o.set?.("count", num(1)))).code);
      await put(r, "a/1:v");
      await verbProblem((await run(r, "a/1:v", "alice")).res, 403, "forbidden", ":v");
      assert.equal(await members(r, KEY), undefined);
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    });
  }

  it("an anonymous caller on an open server is refused too: a null owner matches no one", async () => {
    const r = objectRig({ dataProperties: shared(), configured: false });
    // owner null: were `owner` compared with the principal's null, anonymous would match
    await seed(r.inner, "/a/1", { owner: null, policy: PUB, members: { n: 0 } });
    r.use(async (o) => (await refusal(() => o.set?.("count", num(1)))).code);
    await putPublic(r, "a/1:v");
    await verbProblem((await run(r, "a/1:v", null)).res, 403, "forbidden", ":v");
    assert.equal(await members(r, KEY), undefined);
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });
});

describe("a shared read honours the acl's read (sections 6 and 8)", () => {
  it("sub:alice reads it and bob gets none", async () => {
    const r = objectRig({ dataProperties: shared({ read: ["sub:alice"], write: ["public"] }) });
    await seed(r.inner, "/a/1", { policy: PUB, members: { n: 0 } });
    await seed(r.inner, KEY, { owner: null, members: { count: 5 } });
    r.use((o) => o.get?.("count"));
    await putPublic(r, "a/1:v");
    assert.deepEqual((await run(r, "a/1:v", "alice")).out, num(5));
    assert.equal((await run(r, "a/1:v", "bob")).out, NONE);
  });

  it("a read acl of owner matches no one: even the object's owner gets none", async () => {
    const r = objectRig({ dataProperties: shared({ read: ["owner"], write: ["public"] }) });
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 0 } });
    await seed(r.inner, KEY, { owner: null, members: { count: 5 } });
    r.use((o) => o.get?.("count"));
    await put(r, "a/1:v");
    assert.equal((await run(r, "a/1:v", "alice")).out, NONE);
  });

  it("an omitted read defaults to public (O l.1027-1028), for a shared name as for any other", async () => {
    const r = objectRig({ dataProperties: shared({ write: ["public"] }) });
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 0 } });
    await seed(r.inner, KEY, { owner: null, members: { count: 5 } });
    r.use((o) => o.get?.("count"));
    await putPublic(r, "a/1:v");
    assert.deepEqual((await run(r, "a/1:v", "bob")).out, num(5));
  });

  // ADR 0018 section 8 (Nathan, 2026-11-20): an unreadable object and a free path must answer alike, or the
  // read tells a non-reader whether an object exists.
  it("an unreadable object and a free path both give none, and the answers are equal (no existence oracle)", async () => {
    const r = objectRig({ dataProperties: shared(ADMIT) });
    await seed(r.inner, "/a/1", { owner: "carol", policy: OWN, members: { n: 0 } });
    await seed(r.inner, KEY, { owner: null, members: { count: 5 } });
    r.use((o) => o.get?.("count"));
    await putPublic(r, "a/1:v");
    await putPublic(r, "a/9:v");
    const hidden = (await run(r, "a/1:v", "bob")).out;
    const free = (await run(r, "a/9:v", "bob")).out;
    assert.equal(hidden, NONE);
    assert.equal(free, NONE, "a free path must not admit the read");
    assert.deepEqual(hidden, free);
    assert.equal(r.imports().length, 2, "both verbs ran (the intercept fired)");
  });

  it("an object the caller may read gives the value", async () => {
    const r = objectRig({ dataProperties: shared(ADMIT) });
    await seed(r.inner, "/a/2", { owner: "carol", policy: PUB, members: { n: 0 } });
    await seed(r.inner, KEY, { owner: null, members: { count: 5 } });
    r.use((o) => o.get?.("count"));
    await putPublic(r, "a/2:v");
    assert.deepEqual((await run(r, "a/2:v", "bob")).out, num(5));
  });
});

describe("shape lists a shared name exactly when getAt returns a value (section 6)", () => {
  it("shapeAt of a free path lists no shared name, though the record holds a value", async () => {
    const r = objectRig({ dataProperties: shared(ADMIT) });
    await seed(r.inner, KEY, { owner: null, members: { count: 5 } });
    r.use(
      async (o) =>
        ((await o.shapeAt?.("a/9")) as { properties: string[] } | undefined)?.properties ?? NONE,
    );
    await put(r, "z:v");
    const out = (await run(r, "z:v", "alice")).out;
    assert.deepEqual(out, []);
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  const probe: Fn = async (o) => {
    const got = await o.getAt?.("a/1", "count");
    const shape = (await o.shapeAt?.("a/1")) as { properties: string[] };
    return { listed: shape.properties.includes("count"), got: got === undefined ? NONE : got };
  };
  const cases = [
    ["a set value the caller may read", ADMIT, 5, "alice", true],
    ["an unset value", ADMIT, undefined, "alice", false],
    ["a value the acl hides from the caller", { read: ["sub:alice"] }, 5, "bob", false],
    ["a value the acl admits to the caller", { read: ["sub:alice"] }, 5, "alice", true],
  ] as const;
  for (const [what, acl, value, who, listed] of cases) {
    it(`${what}: ${listed ? "listed" : "not listed"}`, async () => {
      const r = objectRig({ dataProperties: shared(acl) });
      await seed(r.inner, "/a/1", { policy: PUB, members: { n: 0 } });
      if (value !== undefined) await seed(r.inner, KEY, { owner: null, members: { count: value } });
      r.use(probe);
      await putPublic(r, "z:v");
      const out = (await run(r, "z:v", who)).out as { listed: boolean; got: unknown };
      assert.equal(out.listed, listed);
      assert.equal(out.got !== NONE, listed, "listed exactly when getAt returns a value");
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    });
  }
});

describe("shape and a query row read the same shared names, in declaration order", () => {
  const SHARED = { scope: "shared", acl: ADMIT };
  const decls = [
    { pattern: "a/{id}/b", name: "zed", ...SHARED },
    { pattern: "a/{id}/b", name: "own", acl: ADMIT },
    { pattern: "{id}/1/b", name: "hid", scope: "shared", acl: { read: ["sub:carol"] } },
    { pattern: "a/1/b", name: "mid", ...SHARED },
    { pattern: "a/1/{id}", name: "abc", ...SHARED },
  ];
  const cases: [string, Fn, string[]][] = [
    [
      "shape",
      async (o) => (((await o.shapeAt?.("a/1/b")) ?? {}) as { properties: string[] }).properties,
      ["n", "zed", "mid", "abc"],
    ],
    [
      "a query row",
      async (o) => {
        const { objects } = await ask(o, { prefix: "a/", limit: 5 });
        return objects.flatMap((x) => x.properties.map(([n]) => n));
      },
      ["abc", "mid", "n", "zed"],
    ],
  ];
  for (const [what, f, names] of cases) {
    it(what, async () => {
      const r = objectRig({ dataProperties: decls });
      await seed(r.inner, "/a/1/b", { owner: "alice", policy: PUB, members: { n: 0 } });
      // The record holds a member of the name that is not shared, so reading it as a shared one would show it.
      await seed(r.inner, "/@shared/a/{id}/b", { owner: null, members: { zed: 1, own: 2 } });
      await seed(r.inner, "/@shared/{id}/1/b", { owner: null, members: { hid: 3 } });
      await seed(r.inner, "/@shared/a/1/b", { owner: null, members: { mid: 4 } });
      await seed(r.inner, "/@shared/a/1/{id}", { owner: null, members: { abc: 5 } });
      const reads: string[] = [];
      const get = r.inner.getObject.bind(r.inner);
      r.inner.getObject = (p, o) => {
        if (p.startsWith("/@shared")) reads.push(p);
        return get(p, o);
      };
      r.use(f);
      await putPublic(r, "z:v");
      assert.deepEqual((await run(r, "z:v", "bob")).out, names);
      assert.deepEqual(reads, ["/@shared/a/{id}/b", "/@shared/a/1/b", "/@shared/a/1/{id}"]);
    });
  }
});

const FIN = [{ pattern: "a/{id}", name: "id", scope: "shared", final: true, acl: ADMIT }];

describe("a final shared name (section 8, blocking)", () => {
  const cases: [string, boolean, (o: Obj) => unknown, number, string | null, object | undefined][] =
    [
      ["a set of a set name", true, (o) => o.set?.("id", num(2)), 409, "property-final", { id: 1 }],
      ["a remove of a set name", true, (o) => o.remove?.("id"), 409, "property-final", { id: 1 }],
      [
        "a remove of an unset name creates no record",
        false,
        (o) => o.remove?.("id"),
        200,
        null,
        undefined,
      ],
    ];
  for (const [what, seeded, f, status, code, after] of cases) {
    it(`${what}: ${status}`, async () => {
      const r = objectRig({ dataProperties: FIN });
      await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 1 } });
      if (seeded) await seed(r.inner, KEY, { owner: null, members: { id: 1 } });
      // the verb catches the refusal: the frame's answer still carries it
      r.use(async (o) => (await refusal(() => f(o))).code);
      await putPublic(r, "a/1:v");
      const res = await run(r, "a/1:v", "bob");
      assert.equal(res.status, status);
      if (code) await assertProblem(res.res as Response, 409, code);
      assert.deepEqual(await members(r, KEY), after);
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    });
  }

  it("a second set in one frame: 409, and nothing is written", async () => {
    const r = objectRig({ dataProperties: FIN });
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 1 } });
    r.use(async (o) => {
      await o.set?.("id", num(1));
      return (await refusal(() => o.set?.("id", num(2)))).code;
    });
    await putPublic(r, "a/1:v");
    const res = await run(r, "a/1:v", "bob");
    assert.equal(res.status, 409);
    await assertProblem(res.res as Response, 409, "property-final");
    assert.equal(await members(r, KEY), undefined, "nothing was written");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });
});

describe("shared size and store failures (section 8)", () => {
  it("a write that makes the record exceed maxObjectBytes is object-too-large", async () => {
    const r = objectRig({ maxObjectBytes: 64, dataProperties: shared(ADMIT) });
    await seed(r.inner, KEY, { owner: null, members: { other: "x".repeat(40) } });
    r.use(async (o) => (await refusal(() => o.set?.("count", text("y".repeat(30))))).code);
    await putPublic(r, "a/1:v");
    const res = await run(r, "a/1:v", "bob");
    assert.equal(res.out, "object-too-large");
    assert.deepEqual(await members(r, KEY), { other: "x".repeat(40) }, "the record is unchanged");
  });

  const down = () =>
    objectRig({
      dataProperties: shared(ADMIT),
      objects: (i: ObjectStore) => ({
        ...i,
        getObject: (p: string) => {
          if (p === KEY) throw new Error("db down");
          return i.getObject(p);
        },
      }),
    });

  it("a getObject failure on the shared key during a read is the frame's 503 even when caught", async () => {
    const r = down();
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 1 } });
    r.use(async (o) => (await refusal(() => o.get?.("count"))).code);
    await putPublic(r, "a/1:v");
    await verbProblem((await run(r, "a/1:v", "bob")).res, 503, "unavailable");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("a getObject failure on the shared key during a write is unavailable, catchable", async () => {
    const r = down();
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 1 } });
    r.use(async (o) => (await refusal(() => o.set?.("count", num(1)))).code);
    await putPublic(r, "a/1:v");
    assert.equal((await run(r, "a/1:v", "bob")).out, "unavailable");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });
});

describe("shared commit order and version pins (section 8, Q8)", () => {
  it("a two-record commit where the second conflicts: 409, the first stays written, the bound object is unchanged", async () => {
    const r = objectRig({
      dataProperties: [
        { pattern: "", name: "g", scope: "shared", acl: ADMIT },
        { pattern: "a/{id}", name: "count", scope: "shared", acl: ADMIT },
      ],
    });
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 1 } });
    r.use(async (o) => {
      await o.set?.("g", num(1)); // record /@shared
      await o.set?.("count", num(1)); // record KEY, seen absent
      await r.inner.putObject?.(KEY, { owner: null, members: { count: 9 } }, null); // another frame wins it
      await o.set?.("n", num(2)); // the bound object
      return "done";
    });
    await put(r, "a/1:v");
    const res = await run(r, "a/1:v", "alice");
    assert.equal(res.status, 409);
    await assertProblem(res.res as Response, 409, "conflict");
    assert.deepEqual(await members(r, "/@shared"), { g: 1 }, "record 1 stays written");
    assert.deepEqual(await members(r, KEY), { count: 9 });
    assert.deepEqual(await members(r, "/a/1"), { n: 1 }, "the bound object is unchanged");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("a read the acl refuses still pins the version: a set after another commit is 409", async () => {
    const r = objectRig({
      dataProperties: shared({ read: ["sub:alice"], write: ["public"] }),
    });
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 1 } });
    const v0 = await seed(r.inner, KEY, { owner: null, members: { count: 1 } });
    r.use(async (o) => {
      const seen = (await o.get?.("count")) ?? NONE; // bob may not read it
      await r.inner.putObject?.(KEY, { owner: null, members: { count: 7 } }, v0 as string);
      await o.set?.("count", num(1));
      return seen;
    });
    await putPublic(r, "a/1:v");
    const res = await run(r, "a/1:v", "bob");
    assert.equal(res.status, 409);
    await assertProblem(res.res as Response, 409, "conflict");
    assert.deepEqual(await members(r, KEY), { count: 7 }, "the other commit stands");
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });
});

describe("a shared write after the frame ended is refused (section 9; code review)", () => {
  it("after a caught acl refusal, a set of a shared name is refused with the same code and writes nothing", async () => {
    const r = objectRig({
      dataProperties: [
        ...shared(ADMIT),
        { pattern: "a/{id}", name: "own", acl: { write: ["sub:alice"] } },
      ],
    });
    await seed(r.inner, "/a/1", { owner: "carol", policy: PUB, members: { n: 0 } });
    let second = { code: "unset", message: "" };
    r.use(async (o) => {
      await refusal(() => o.set?.("own", num(1)));
      second = await refusal(() => o.set?.("count", num(1)));
      return "after";
    });
    await putPublic(r, "a/1:v");
    await verbProblem((await run(r, "a/1:v", "bob")).res, 403, "forbidden", ":v");
    assert.equal(second.code, "forbidden");
    assert.equal(await members(r, KEY), undefined);
  });
});

describe("a retry re-applies the records an earlier commit wrote (section 8)", () => {
  const rigWithCounter = () =>
    objectRig({
      dataProperties: [
        { pattern: "", name: "g", scope: "shared", acl: ADMIT },
        { pattern: "a/{id}", name: "count", scope: "shared", acl: ADMIT },
      ],
    });

  // The verb writes the raw store between its read and the commit, standing in for a concurrent writer; it does
  // so on the first run only, so the replay is the retry that succeeds.
  const racing = (r: ReturnType<typeof rigWithCounter>, extra?: (o: Obj) => unknown) => {
    let runs = 0;
    r.use(async (o) => {
      runs++;
      const stale = await extra?.(o);
      if (stale) return stale;
      const seen = (await o.get?.("g")) as { val?: string } | undefined;
      await o.set?.("g", num(Number(seen?.val ?? 0) + 1)); // record /@shared, committed first
      await o.set?.("count", num(1)); // record KEY, pinned at the version the frame saw
      await o.set?.("n", num(2)); // the bound object, committed last
      if (runs === 1) {
        await r.inner.putObject?.(KEY, { owner: null, members: { count: 9 } }, null);
      }
      return "done";
    });
  };

  it("a counter on the first record is applied again by the retry that succeeds", async () => {
    const r = rigWithCounter();
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 1 } });
    racing(r);
    await put(r, "a/1:v");

    const first = await run(r, "a/1:v", "alice");
    await assertProblem(first.res as Response, 409, "conflict");
    assert.deepEqual(
      await members(r, "/@shared"),
      { g: 1 },
      "the refused request kept its first write",
    );
    assert.deepEqual(
      await members(r, "/a/1"),
      { n: 1 },
      "the bound object is written last, so not at all",
    );

    const replay = await run(r, "a/1:v", "alice");
    assert.equal(replay.status, 200);
    assert.deepEqual(await members(r, "/@shared"), { g: 2 }, "the retry counted it a second time");
    assert.deepEqual(await members(r, "/a/1"), { n: 2 });
    assert.equal(r.imports().length, 2, "the verb ran twice (the intercept fired)");
  });

  it("a setAtIf that matched and committed at the call is refused on the retry, whatever the later refusal", async () => {
    const r = rigWithCounter();
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 1 } });
    await seed(r.inner, "/x/y", { owner: "alice", policy: PUB, members: { m: "old" } });
    // `expected` stands for a value the request supplies, the same on every attempt.
    racing(r, async (o) => {
      const done = await refusal(() => o.setAtIf?.("x/y", "m", text("new"), text("old")));
      return done.code === "precondition-failed" ? done.code : undefined;
    });
    await put(r, "a/1:v");

    await assertProblem((await run(r, "a/1:v", "alice")).res as Response, 409, "conflict");
    assert.deepEqual(
      await members(r, "/x/y"),
      { m: "new" },
      "the compare-and-set committed at the call",
    );

    const replay = await run(r, "a/1:v", "alice");
    assert.equal(replay.status, 200);
    assert.equal(
      replay.out,
      "precondition-failed",
      "the second attempt's compare-and-set is refused",
    );
    assert.deepEqual(await members(r, "/x/y"), { m: "new" }, "and writes nothing");
  });
});

describe("a request key stored beside the update makes the retry safe (section 8)", () => {
  // The README's replay-safe pattern: `keys` sits in the same shared record as the counter `g`, so the two commit
  // together or not at all, and the verb increments only when the request's key is not already there.
  const rig = () =>
    objectRig({
      dataProperties: [
        { pattern: "", name: "g", scope: "shared", acl: ADMIT },
        { pattern: "", name: "keys", scope: "shared", acl: ADMIT },
        { pattern: "a/{id}", name: "count", scope: "shared", acl: ADMIT },
      ],
    });
  const keyed = (
    r: ReturnType<typeof rig>,
    key: () => string,
    meddle?: (run: number) => Promise<void>,
  ) => {
    let runs = 0;
    r.use(async (o) => {
      runs++;
      const k = key();
      const seen = (await o.get?.("keys")) as { val?: string } | undefined;
      const keys: string[] = seen?.val ? JSON.parse(seen.val) : [];
      if (!keys.includes(k)) {
        const g = (await o.get?.("g")) as { val?: string } | undefined;
        await o.set?.("g", num(Number(g?.val ?? 0) + 1));
        await o.set?.("keys", { tag: "json", val: JSON.stringify([...keys, k].slice(-16)) });
      }
      await o.set?.("count", num(1));
      await o.set?.("n", num(2));
      await meddle?.(runs);
      return "done";
    });
  };

  it("a refusal after the keyed record commits, then the retry: counted once", async () => {
    const r = rig();
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 1 } });
    // A concurrent writer moves the second record on the first run only, so the first attempt is refused after
    // the keyed record has committed.
    keyed(
      r,
      () => "req-1",
      async (run) => {
        if (run === 1) await r.inner.putObject?.(KEY, { owner: null, members: { count: 9 } }, null);
      },
    );
    await put(r, "a/1:v");

    await assertProblem((await run(r, "a/1:v", "alice")).res as Response, 409, "conflict");
    assert.deepEqual(
      await members(r, "/@shared"),
      { g: 1, keys: ["req-1"] },
      "the keyed record committed with the count",
    );
    assert.deepEqual(await members(r, "/a/1"), { n: 1 }, "the bound object did not");

    const replay = await run(r, "a/1:v", "alice");
    assert.equal(replay.status, 200);
    assert.deepEqual(
      await members(r, "/@shared"),
      { g: 1, keys: ["req-1"] },
      "the retry found its key and did not count again",
    );
    assert.deepEqual(await members(r, "/a/1"), { n: 2 }, "and wrote the rest");
    assert.equal(r.imports().length, 2, "the verb ran twice (the intercept fired)");
  });

  it("another request's key counts", async () => {
    const r = rig();
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 1 } });
    let key = "req-1";
    keyed(r, () => key);
    await put(r, "a/1:v");

    assert.equal((await run(r, "a/1:v", "alice")).status, 200);
    key = "req-2";
    assert.equal((await run(r, "a/1:v", "alice")).status, 200);
    assert.deepEqual(await members(r, "/@shared"), { g: 2, keys: ["req-1", "req-2"] });
  });

  it("the keyed record commits at the version the frame first saw, so another request's count is not overwritten", async () => {
    const r = rig();
    await seed(r.inner, "/a/1", { owner: "alice", policy: PUB, members: { n: 1 } });
    const v0 = await seed(r.inner, "/@shared", { owner: null, members: { g: 0, keys: [] } });
    // Another request commits the keyed record between this attempt's read and its commit.
    keyed(
      r,
      () => "req-1",
      async (run) => {
        if (run === 1) {
          await r.inner.putObject?.(
            "/@shared",
            { owner: null, members: { g: 1, keys: ["req-0"] } },
            v0,
          );
        }
      },
    );
    await put(r, "a/1:v");

    await assertProblem((await run(r, "a/1:v", "alice")).res as Response, 409, "conflict");
    assert.deepEqual(
      await members(r, "/@shared"),
      { g: 1, keys: ["req-0"] },
      "the other request's count and key stand",
    );
    assert.deepEqual(await members(r, "/a/1"), { n: 1 });

    assert.equal((await run(r, "a/1:v", "alice")).status, 200);
    assert.deepEqual(
      await members(r, "/@shared"),
      { g: 2, keys: ["req-0", "req-1"] },
      "the retry counts on top of it",
    );
    assert.equal(r.imports().length, 2, "the verb ran twice (the intercept fired)");
  });
});

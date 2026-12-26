// ADR 0014: the `object` import's `shape` and `shapeAt`, the four object tokens and the object interface.
// A stub runner over a real core and `memoryStore()` (or a store that pages, fails or lies), as object.helpers.ts
// sets up. The real runner is objectReal.test.ts. Line numbers are in the drafts the ADR cites.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, Stored, VerbStore } from "../src/index.ts";
import { argsOf, logVerbs } from "./candidates.helpers.ts";
import { calls, IN_PROCESS } from "./compose.helpers.ts";
import { deploy, discovery, entryFor, member } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putFn, putPublic, putRaw, verbProblem } from "./invoke.helpers.ts";
import { asyncStore, json, type ORig, objectRig, run as rawRun, seed } from "./object.helpers.ts";

type Shape = { properties: string[]; children: string[]; verbs: string[] };
const EMPTY: Shape = { properties: [], children: [], verbs: [] };
const PUB = { read: ["public"] };
const OWN = { read: ["owner"] };
// `object-data-read` is the fifth token (ADR 0025 section 2); a read-tier host advertises it and `object-self-path` alone.
const OBJECT_TOKENS = [
  "object-data-read",
  "object-data-access",
  "object-self-path",
  "object-cas",
  "object-remove",
  "object-delete",
];
const READ_TOKENS = ["object-data-read", "object-self-path"];

const noChildren = (i: ObjectStore): ObjectStore => {
  const { children: _c, ...rest } = i;
  return rest;
};
const readOnly = (i: ObjectStore): ObjectStore => {
  const { putObject: _p, deleteObject: _d, ...rest } = i;
  return rest;
};
// The same verbs where nothing answers synchronously, so only a verb that awaits could read them.
const asyncVerbs = (v: VerbStore): VerbStore => ({
  atomicConditional: v.atomicConditional,
  list: (n, c) => Promise.resolve(v.list(n, c)),
  candidates: (p, n) => Promise.resolve(v.candidates(p, n)),
  get: (p, n) => Promise.resolve(v.get(p, n)),
  ...(v.put ? { put: (r, ver) => Promise.resolve(v.put?.(r, ver) ?? false) } : {}),
  ...(v.delete ? { delete: (p, n, ver) => Promise.resolve(v.delete?.(p, n, ver) ?? false) } : {}),
});
const boom = (how: "throw" | "reject"): never => {
  if (how === "throw") throw new Error("down");
  return Promise.reject(new Error("down")) as never;
};
// Every call here expects the verb to answer; a 500 from a missing import says so instead of failing a later destructure.
const run = async (...a: Parameters<typeof rawRun>) => {
  const res = await rawRun(...a);
  assert.equal(res.status, 200, JSON.stringify(res.out));
  return res;
};
const deployed = new WeakMap<ORig, Set<string>>();
const accessReads = (r: ORig) => r.spy.calls.filter((c) => c === "getAccess").length;
const names = (n: number, pre = "p/c") =>
  Array.from({ length: n }, (_, i) => `${pre}${String(i).padStart(4, "0")}`);

// A verb at `route` that returns shapeAt(path) (or shape() for none), deployed and run as `as`.
async function shapeFor(r: ORig, path: string | undefined, as = "alice", route = "k:go") {
  r.use((o) => (path === undefined ? o.shape?.() : o.shapeAt?.(path)));
  const have = deployed.get(r) ?? new Set<string>();
  deployed.set(r, have);
  if (!have.has(route)) await putPublic(r, route); // a second call on one rig reuses the verb
  have.add(route);
  const res = await run(r, route, as);
  return res.out as Shape;
}

describe("properties (section 1)", () => {
  it("lists the readable names in the order a GET lists them, and never a $ or @ member", async () => {
    const r = objectRig();
    await seed(r.inner, "/x", { policy: PUB, members: { b: 1, a: 2, $x: "m", "@y": "m" } });
    const get = await (await r.call("GET", "/x", { as: "bob" })).text();
    // the premise: a GET lists the data members in stored order
    assert.deepEqual(
      Object.keys(JSON.parse(get)).filter((k) => !/^[$@]/.test(k)),
      ["b", "a"],
    );
    const s = await shapeFor(r, "x", "bob");
    assert.deepEqual(s.properties, ["b", "a"]);
    assert.equal(r.imports().length, 1, "the verb ran");
  });

  it("a non-reader's shape of an object equals the shape after the object is deleted, and the owner gets the properties", async () => {
    const r = objectRig();
    const v = await seed(r.inner, "/p", { owner: "alice", policy: OWN, members: { n: 1 } });
    await seed(r.inner, "/p/a", { policy: PUB });
    await putPublic(r, "p:x");
    const before = await shapeFor(r, "p", "bob");
    assert.deepEqual(
      before.children,
      ["p/a"],
      "children are present, so the comparison is not empty",
    );
    assert.deepEqual(before.verbs, ["x"], "verbs are present too");
    assert.deepEqual(before.properties, []);
    assert.equal((await shapeFor(r, "p", "alice")).properties[0], "n");
    assert.equal(await r.inner.deleteObject?.("/p", v), true);
    assert.deepEqual(await shapeFor(r, "p", "bob"), before);
  });

  it("is committed state: a set in the frame is not listed, a remove in the frame still lists the name, and shapeAt of the bound path equals shape", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.set?.("n", json("1"));
      return [o.shape?.(), o.shapeAt?.("f/g")];
    });
    await put(r, "f/g:v");
    const free = (await run(r, "f/g:v")).out as Shape[];
    assert.deepEqual(free[0]?.properties, [], "a buffered set is not visible");
    assert.deepEqual(free[0], free[1]);
    await seed(r.inner, "/s/t", { policy: PUB, members: { a: 1, b: 2 } });
    r.use(async (o) => {
      await o.remove?.("a");
      await o.set?.("z", json("1"));
      return [o.shape?.(), o.shapeAt?.("s/t")];
    });
    await put(r, "s/t:v");
    const held = (await run(r, "s/t:v")).out as Shape[];
    assert.deepEqual(held[0]?.properties, ["a", "b"], "a buffered remove and set are not visible");
    assert.deepEqual(held[0], held[1]);
  });
});

describe("properties equals the names getAt returns (ADR 0018 section 6)", () => {
  const decls = [
    { pattern: "pets", name: "secret", acl: { read: ["sub:alice"] } },
    { pattern: "pets", name: "color", inherit: true },
  ];
  const NAMES = ["n", "secret", "color", "nope"];
  const setup = async () => {
    const r = objectRig({ dataProperties: decls });
    await seed(r.inner, "/pets", { owner: "carol", policy: PUB, members: { color: "red" } });
    await seed(r.inner, "/pets/a/b", {
      owner: "carol",
      policy: PUB,
      members: { n: 1, secret: "s" },
    });
    r.use((o) => ({
      s: o.shapeAt?.("pets/a/b"),
      free: o.shapeAt?.("pets/free/kid"),
      got: NAMES.map((n) => o.getAt?.("pets/a/b", n)),
    }));
    await putPublic(r, "z:v");
    return r;
  };
  for (const [who, want] of [
    ["alice", ["color", "n", "secret"]],
    ["bob", ["color", "n"]],
  ] as const) {
    it(`for ${who} it is exactly the readable names, hidden ones absent and inherited ones listed`, async () => {
      const r = await setup();
      const out = (await run(r, "z:v", who)).out as { s: Shape; free: Shape; got: unknown[] };
      const present = NAMES.filter((_, i) => out.got[i] !== "<none>").sort();
      assert.deepEqual([...out.s.properties].sort(), want, "listed names");
      assert.deepEqual([...out.s.properties].sort(), present, "equal to what getAt returns");
      assert.deepEqual(out.free.properties, [], "a path with no object inherits nothing");
    });
  }
});

describe("children (section 2)", () => {
  async function fixture(flags?: typeof IN_PROCESS) {
    const r = objectRig(flags ? { flags } : {});
    await seed(r.inner, "/p/a", { policy: PUB });
    await seed(r.inner, "/p/b", { owner: "alice", policy: OWN });
    await seed(r.inner, "/p/c/d", { policy: PUB });
    await seed(r.inner, "/p/a/x", { policy: PUB });
    await seed(r.inner, "/pq", { policy: PUB });
    return r;
  }
  for (const [name, flags] of [
    ["the pool", undefined],
    ["in process", IN_PROCESS],
  ] as const) {
    it(`${name}: lists the direct children with stored data that the caller may read, under a parent it may not`, async () => {
      const r = await fixture(flags);
      assert.deepEqual((await shapeFor(r, "p", "bob")).children, ["p/a"]);
      assert.deepEqual((await shapeFor(r, "p", "alice")).children, ["p/a", "p/b"]);
      // the parent is stored and private to alice: bob still gets the readable child
      await seed(r.inner, "/p", { owner: "alice", policy: OWN });
      assert.deepEqual((await shapeFor(r, "p", "bob")).children, ["p/a"]);
    });
  }

  // A store listing keys that are not direct children: they are skipped, and each still counts against the bound.
  const listing =
    (keys: string[], pages?: number) =>
    (i: ObjectStore): ObjectStore => ({
      ...i,
      children: (_p, cursor) => {
        const at = cursor === undefined ? 0 : Number(cursor);
        const n = pages ?? keys.length;
        const next = at + n < keys.length ? String(at + n) : undefined;
        return { items: keys.slice(at, at + n), ...(next ? { next } : {}) };
      },
    });

  it("skips a key that is not a direct child or whose segment begins with @, and the skip is counted", async () => {
    const bad = ["/p/a/x", "/zzz", "/p/@h", "/p"];
    for (const [max, want, reads] of [
      [5, ["p/good"], 1],
      [4, [], 0],
    ] as const) {
      const r = objectRig({ objects: listing([...bad, "/p/good"]), maxShapeChildren: max });
      await seed(r.inner, "/p/good", { policy: PUB });
      // a stored direct child that would be listed if it were reached
      assert.deepEqual((await shapeFor(r, "p")).children, want, `bound ${max}`);
      assert.equal(accessReads(r), reads, `access reads at bound ${max}`);
    }
  });

  it("follows paging to the end, in the store's order", async () => {
    const r = objectRig({
      objects: listing(
        names(5).map((n) => `/${n}`),
        2,
      ),
    });
    for (const n of names(5)) await seed(r.inner, `/${n}`, { policy: PUB });
    const s = await shapeFor(r, "p");
    assert.deepEqual(s.children, names(5));
    assert.equal(
      r.spy.calls.filter((c) => c === "children").length,
      3,
      "three pages of two, two, one",
    );
  });

  it("does not call again after an empty page, even when it names a next cursor", async () => {
    const r = objectRig({
      objects: (i) => ({ ...i, children: () => ({ items: [], next: "more" }) }),
    });
    assert.deepEqual((await shapeFor(r, "p")).children, []);
    assert.equal(r.spy.calls.filter((c) => c === "children").length, 1);
  });

  it("examines 1000 keys by default: of 1005 readable children 1000 are listed after 1000 access reads", async () => {
    const r = objectRig();
    for (const n of names(1005)) await seed(r.inner, `/${n}`, { policy: PUB });
    r.spy.calls.length = 0;
    const s = await shapeFor(r, "p", "bob");
    assert.deepEqual(s.children, names(1000));
    assert.equal(accessReads(r), 1000);
  });

  it("the bound is on keys examined: with the first 1000 unreadable none is listed and still 1000 access reads run", async () => {
    const r = objectRig();
    for (const n of names(1000)) await seed(r.inner, `/${n}`, { owner: "alice", policy: OWN });
    for (const n of names(5, "p/d")) await seed(r.inner, `/${n}`, { policy: PUB });
    const s = await shapeFor(r, "p", "bob");
    assert.deepEqual(s.children, []);
    assert.equal(accessReads(r), 1000);
  });

  it("maxShapeChildren: 3 lists 3 of 5 readable children with 3 access reads", async () => {
    const r = objectRig({ maxShapeChildren: 3 });
    for (const n of names(5)) await seed(r.inner, `/${n}`, { policy: PUB });
    const s = await shapeFor(r, "p", "bob");
    assert.deepEqual(s.children, names(3));
    assert.equal(accessReads(r), 3);
  });

  it("the bound holds across pages: a store that always has a next is read exactly maxShapeChildren times", async () => {
    let calls = 0;
    const r = objectRig({
      maxShapeChildren: 5,
      // ends after 20 calls so a missing bound fails an assertion instead of hanging
      objects: (i) => ({
        ...i,
        children: () => (++calls > 20 ? { items: [] } : { items: ["/p/a"], next: "more" }),
      }),
    });
    await seed(r.inner, "/p/a", { policy: PUB });
    assert.deepEqual((await shapeFor(r, "p")).children, ["p/a", "p/a", "p/a", "p/a", "p/a"]);
    assert.equal(calls, 5);
  });

  it("one running count across pages: pages of two with a bound of 3 list 3 from 2 children calls", async () => {
    const keys = ["a", "b", "c", "d", "e"].map((k) => `/p/${k}`);
    const r = objectRig({ maxShapeChildren: 3, objects: listing(keys, 2) });
    for (const k of keys) await seed(r.inner, k, { policy: PUB });
    assert.deepEqual((await shapeFor(r, "p")).children, ["p/a", "p/b", "p/c"]);
    assert.equal(r.spy.calls.filter((c) => c === "children").length, 2);
  });

  it("shapeAt of a 100000-segment path resolves the verbs without scanning every header per segment", async () => {
    // The path is 200 KB, so the default cap would refuse it before the walk this test times.
    const r = objectRig({ maxPathBytes: 1_000_000 });
    await put(r, ":root");
    await put(r, "a:x");
    await put(r, "a/{id}:y");
    await put(r, "a/b/c:z");
    for (let i = 0; i < 50; i++) await put(r, `q${i}:v${i}`);
    const deep = Array.from({ length: 100_000 }, () => "a").join("/");
    const t = performance.now();
    const s = await shapeFor(r, deep);
    assert.deepEqual(s.verbs, ["root", "x", "y"]);
    assert.ok(performance.now() - t < 5000, "the walk is bounded");
  });

  it("skips a child deleted between the listing and its read", async () => {
    // The store lists /p/b, then loses it before the core reads its access.
    const lose = (i: ObjectStore): ObjectStore => ({
      ...i,
      children: (p, c) => {
        const page = i.children?.(p, c) as { items: string[] };
        const b = i.getObject("/p/b") as Stored;
        i.deleteObject?.("/p/b", b.version);
        return page;
      },
    });
    const r = objectRig({ objects: lose });
    for (const k of ["a", "b", "c"]) await seed(r.inner, `/p/${k}`, { policy: PUB });
    assert.deepEqual((await shapeFor(r, "p")).children, ["p/a", "p/c"]);
    assert.equal(accessReads(r), 3, "b was examined and found gone");
  });
});

describe("verbs (section 1)", () => {
  async function deployed(r: ORig) {
    await putPublic(r, ":u");
    await putPublic(r, "p:x");
    await putPublic(r, ":a");
    await putPublic(r, "p/{id}:y");
    await putRaw(r, "p/q:y", { policy: { read: ["owner"], execute: ["owner"] } });
    await putPublic(r, "p/q/r:w");
    await putPublic(r, "o:z");
  }
  for (const [name, flags] of [
    ["the pool", undefined],
    ["in process", IN_PROCESS],
  ] as const) {
    it(`${name}: bare names up the ancestry, through {id} and the root, sorted; a hidden chosen definition is omitted even when a shallower one would pass`, async () => {
      const r = objectRig(flags ? { flags } : {});
      await deployed(r);
      // bob cannot list p/q:y; p/{id}:y is public but invoking p/q:y runs the hidden one, so y is not listed
      assert.deepEqual((await shapeFor(r, "p/q", "bob")).verbs, ["a", "u", "x"]);
      assert.deepEqual((await shapeFor(r, "p/q", "alice")).verbs, ["a", "u", "x", "y"]);
    });
  }

  it("a path no definition names still lists the root verbs and the pattern ones", async () => {
    const r = objectRig();
    await deployed(r);
    assert.deepEqual((await shapeFor(r, "p/other", "bob")).verbs, ["a", "u", "x", "y"]);
    assert.deepEqual((await shapeFor(r, "nowhere", "bob")).verbs, ["a", "u"]);
  });

  it("runs one verbs.candidates(at) per call, with no name, and never list", async () => {
    let lv: ReturnType<typeof logVerbs> | undefined;
    const r = objectRig({ verbs: (v) => (lv = logVerbs(v)) });
    await put(r, "p:x");
    const log = lv?.log ?? [];
    log.length = 0;
    r.use((o) => o.shapeAt?.("p"));
    await run(r, "p:x");
    // the invocation's own call names its verb; the shape's names none
    const unnamed = argsOf(log, "candidates").filter((a) => a[1] === undefined);
    assert.deepEqual(unnamed, [["p"]]);
    assert.equal(argsOf(log, "candidates").length, 2, "the invocation's call and the shape's");
    assert.deepEqual(argsOf(log, "list"), []);
  });

  it("the shape's candidates call carries the request deadline's signal like every other store read (#240)", async () => {
    let lv: ReturnType<typeof logVerbs> | undefined;
    const r = objectRig({ verbs: (v) => (lv = logVerbs(v)) });
    await put(r, "p:x");
    const log = lv?.log ?? [];
    log.length = 0;
    r.use((o) => o.shapeAt?.("p"));
    await run(r, "p:x");
    const calls = log.filter((c) => c[0] === "candidates");
    assert.equal(calls.length, 2, "the invocation's call and the shape's");
    for (const c of calls) {
      assert.ok(
        (c[c.length - 1] as { signal?: unknown } | undefined)?.signal instanceof AbortSignal,
        "the last argument carries the signal",
      );
    }
  });

  it("shapeAt and shape each make one unnamed candidates call: for the argument and for the bound path", async () => {
    let lv: ReturnType<typeof logVerbs> | undefined;
    const r = objectRig({ verbs: (v) => (lv = logVerbs(v)) });
    await put(r, "p/q:x");
    const log = lv?.log ?? [];
    log.length = 0;
    r.use((o) => [o.shape?.(), o.shapeAt?.("other")]);
    await run(r, "p/q:x");
    const unnamed = argsOf(log, "candidates").filter((a) => a[1] === undefined);
    assert.deepEqual(unnamed, [["p/q"], ["other"]]);
    assert.deepEqual(argsOf(log, "list"), []);
  });

  it("in process on a sync store answers synchronously: no promise reaches the verb", async () => {
    const r = objectRig({ flags: IN_PROCESS, verbs: (v) => logVerbs(v) });
    await put(r, "p:x");
    r.use((o) => {
      const s = o.shapeAt?.("p") as unknown as { then?: unknown };
      return { thenable: typeof s?.then === "function", shape: s };
    });
    const res = await run(r, "p:x");
    const out = res.out as { thenable: boolean; shape: Shape };
    assert.equal(out.thenable, false);
    assert.deepEqual(out.shape.verbs, ["x"]);
  });

  // A shape lists the names whose best matching definition the caller may use, on a catalog with every kind of neighbour.
  it("lists exactly the matching names on a mixed catalog, for the owner and for another caller", async () => {
    const r = objectRig();
    const fn = { declarations: { kind: "function" }, policy: { execute: "public" } };
    await putRaw(r, ":r", fn);
    await putRaw(r, "p:x", fn);
    // deeper than p/q: nothing for it to match
    await putRaw(r, "p/q/z:deep", fn);
    // the more specific x is owner-only, so a stranger is refused it and the shallower x does not stand in
    await putRaw(r, "p/q:x", { ...fn, policy: { execute: "owner", read: "owner" } });
    await putRaw(r, "{id}:w", fn);
    await putRaw(r, "p/{id}:y", fn);
    await putRaw(r, "other:o", fn);
    await putRaw(r, "p/q-x:near", fn);
    await putRaw(r, "p/{id}/z:long", fn);
    assert.deepEqual((await shapeFor(r, "p/q", "alice")).verbs, ["r", "w", "x", "y"]);
    assert.deepEqual((await shapeFor(r, "p/q", "bob")).verbs, ["r", "w", "y"]);
    assert.deepEqual((await shapeFor(r, "p", "bob")).verbs, ["r", "w", "x"]);
    assert.deepEqual((await shapeFor(r, "p/q/z", "alice")).verbs, [
      "deep",
      "long",
      "r",
      "w",
      "x",
      "y",
    ]);
    assert.deepEqual((await shapeFor(r, "nowhere/at/all", "bob")).verbs, ["r", "w"]);
  });

  it("lists an HTTP verb only where verb-http-handler is advertised", async () => {
    const on = objectRig({ http: true });
    on.use((o) => o.shapeAt?.("h"));
    const d = await deploy(on, "h:hv", { as: "alice", query: "http=true" });
    assert.equal(d.status, 201, await d.clone().text());
    await put(on, "k:go");
    assert.deepEqual(((await run(on, "k:go")).out as Shape).verbs, ["hv"]);
    const off = objectRig();
    await putRaw(off, "h:hv", { declarations: { kind: "action", httpVerb: {} } });
    assert.deepEqual((await shapeFor(off, "h")).verbs, []);
  });

  it("omits a verb whose stored policy does not parse, and lists the others", async () => {
    const r = objectRig();
    await putRaw(r, "p:bad", { policy: { read: 7 } });
    await put(r, "p:ok");
    assert.deepEqual((await shapeFor(r, "p")).verbs, ["ok"]);
  });
});

describe("paths (section 3)", () => {
  it("shapeAt of an invalid path is the empty shape with no store call", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { policy: PUB });
    const bad = ["", "a//b", "a/./b", "@x", "a:b"];
    r.use((o) => bad.map((p) => o.shapeAt?.(p)));
    await put(r, "k:go");
    r.spy.calls.length = 0;
    assert.deepEqual((await run(r, "k:go")).out, Array(bad.length).fill(EMPTY));
    assert.deepEqual(r.spy.calls, [], "no object store call for a refused path");
    // the spy counts: a good path does reach the store
    r.use((o) => o.shapeAt?.("a/b"));
    await run(r, "k:go");
    assert.ok(r.spy.calls.length > 0, "the spy sees store calls");
  });

  it("/a/b is a/b, and a%2Fb is its own object at /a%2Fb", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { policy: PUB, members: { slash: 1 } });
    await seed(r.inner, "/a/b/c", { policy: PUB });
    await seed(r.inner, "/a%2Fb", { policy: PUB, members: { enc: 1 } });
    r.use((o) => ["a/b", "/a/b", "a%2Fb"].map((p) => o.shapeAt?.(p)));
    await put(r, "k:go");
    const [a, slash, enc] = (await run(r, "k:go")).out as Shape[];
    assert.deepEqual(a, { properties: ["slash"], children: ["a/b/c"], verbs: [] });
    assert.deepEqual(slash, a);
    assert.deepEqual(enc, { properties: ["enc"], children: [], verbs: [] });
  });
});

describe("frames and grants (section 3)", () => {
  it("an unbound verb's shape() is empty with no object store call, and its shapeAt('p') is not", async () => {
    const r = objectRig();
    await seed(r.inner, "/p", { policy: PUB, members: { n: 1 } });
    r.use((o) => [o.shape?.(), o.shapeAt?.("p")]);
    await put(r, ":v");
    r.spy.calls.length = 0;
    const [bare, at] = (await run(r, ":v")).out as Shape[];
    assert.deepEqual(bare, EMPTY);
    assert.deepEqual(at?.properties, ["n"]);
    assert.ok(r.spy.calls.length > 0, "shapeAt reached the store");
    r.use((o) => o.shape?.());
    r.spy.calls.length = 0;
    await run(r, ":v");
    assert.deepEqual(r.spy.calls, [], "shape() of an unbound verb makes no store call");
  });

  for (const [label, declarations] of [
    ["object=deny", { kind: "action", grants: { object: "deny" } }],
    ["a record whose grants is no object", { kind: "action", grants: "x" }],
  ] as const) {
    it(`${label}: shape() and shapeAt() are empty with no object store call`, async () => {
      const r = objectRig();
      await seed(r.inner, "/a/b", { policy: PUB, members: { n: 1 } });
      r.use((o) => [o.shape?.(), o.shapeAt?.("a/b")]);
      await putRaw(r, "a/b:d", { declarations, src: "x" });
      r.spy.calls.length = 0;
      assert.deepEqual((await run(r, "a/b:d")).out, [EMPTY, EMPTY]);
      assert.deepEqual(r.spy.calls, []);
      assert.equal(r.imports().length, 1, "the verb ran");
    });
  }

  it("a function's frame reads its shape", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { policy: PUB, members: { n: 1 } });
    r.use((o) => o.shape?.());
    await putFn(r, "a/b:f");
    const res = await run(r, "a/b:f", "alice", "GET");
    assert.deepEqual(res.out, { properties: ["n"], children: [], verbs: ["f"] });
  });

  it("an HTTP verb's frame reads its shape", async () => {
    const r = objectRig({ http: true });
    await seed(r.inner, "/a/b", { policy: PUB, members: { n: 1 } });
    let saw: unknown;
    r.use((o, c) => {
      assert.equal(c.opts.http, true, "the frame is an HTTP frame");
      saw = o.shape?.();
      return "x";
    });
    const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
    assert.equal(d.status, 201, await d.clone().text());
    await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
    assert.deepEqual(saw, { properties: ["n"], children: [], verbs: ["h"] });
  });

  it("a composed child's shape() describes its own path, and the parent keeps its own", async () => {
    const r = objectRig();
    await seed(r.inner, "/p/q", { policy: PUB, members: { parent: 1 } });
    await seed(r.inner, "/c/d", { policy: PUB, members: { child: 1 } });
    r.use(async (o, c) => {
      if (c.source === "child") return (o.shape?.() as Shape | undefined)?.properties;
      const imports = c.opts.imports as {
        compose: { invoke: (...a: unknown[]) => Promise<Uint8Array> };
      };
      const kid = await imports.compose.invoke("c/d:v", new Uint8Array(), {
        remainingMs: c.opts.deadlineMs,
      });
      return [
        (o.shape?.() as Shape | undefined)?.properties,
        JSON.parse(new TextDecoder().decode(kid)),
      ];
    });
    await put(r, "c/d:v", { src: "child" });
    await put(r, "p/q:v", { src: "parent", query: calls("c/d:v") });
    assert.deepEqual((await run(r, "p/q:v")).out, [["parent"], ["child"]]);
  });
});

describe("a failure ends the invocation 503 unavailable (section 3)", () => {
  type Mk = (
    how: "throw" | "reject",
    arm: { on: boolean },
  ) => Partial<{
    objects: (i: ObjectStore) => ObjectStore;
    verbs: (v: VerbStore) => VerbStore;
  }>;
  const cases: [string, Mk][] = [
    [
      "getObject",
      (how) => ({
        objects: (i) => ({ ...i, getObject: (p) => (p === "/p" ? boom(how) : i.getObject(p)) }),
      }),
    ],
    ["children", (how) => ({ objects: (i) => ({ ...i, children: () => boom(how) }) })],
    [
      "a child's access read",
      (how) => ({
        objects: (i) => ({ ...i, getAccess: (p) => (p === "/p/a" ? boom(how) : i.getAccess?.(p)) }),
      }),
    ],
    [
      "verbs.candidates",
      // the invocation itself names its verb; only the shape's call takes none, and only once armed
      (how, arm) => ({
        verbs: (v) => ({
          ...v,
          candidates: (p, n) => (arm.on && n === undefined ? boom(how) : v.candidates(p, n)),
        }),
      }),
    ],
  ];
  for (const [what, mk] of cases) {
    for (const how of ["throw", "reject"] as const) {
      it(`${what} that ${how}s, even where the verb catches it`, async () => {
        const arm = { on: false };
        const r = objectRig(mk(how, arm));
        await seed(r.inner, "/p", { policy: PUB });
        await seed(r.inner, "/p/a", { policy: PUB });
        r.use(async (o) => {
          try {
            return await o.shape?.();
          } catch (e) {
            // a missing import is a harness fault, not the refusal under test
            if (typeof (e as { code?: unknown }).code !== "string") throw e;
            return "caught";
          }
        });
        await put(r, "p:v");
        arm.on = true;
        await verbProblem(
          await r.call("POST", "/p:v", { as: "alice", body: "x" }),
          503,
          "unavailable",
        );
        assert.equal(r.imports().length, 1, "the verb ran");
      });
    }
  }

  // A skipped malformed header could hide the entry that names a verb, so shape fails closed.
  const malformed: [string, unknown][] = [
    ["a null entry", null],
    ["a non-string pattern", { name: "v", pattern: 5, owner: "alice" }],
    ["a non-string name", { name: 5, pattern: "p", owner: "alice" }],
    ["missing declarations", { name: "z", pattern: "p", owner: "alice", version: "1" }],
    ["null declarations", { name: "z", pattern: "p", owner: "alice", declarations: null }],
    [
      "a name getter that throws",
      {
        get name(): string {
          throw new Error("HOST-SECRET");
        },
        pattern: "p",
      },
    ],
    [
      "a pattern getter that throws",
      {
        name: "z",
        get pattern(): string {
          throw new Error("HOST-SECRET");
        },
      },
    ],
    [
      "a declarations getter that throws",
      {
        name: "z",
        pattern: "p",
        owner: "alice",
        get declarations(): unknown {
          throw new Error("HOST-SECRET");
        },
      },
    ],
  ];
  for (const [what, entry] of malformed) {
    for (const call of ["shape", "shapeAt"] as const) {
      it(`${call} over candidates with ${what} is the lost-store 503, even where the verb catches it`, async () => {
        const arm = { on: false };
        let hits = 0;
        const seen: string[] = [];
        const r = objectRig({
          verbs: (v) => ({
            ...v,
            candidates: (p, n) => {
              const real = v.candidates(p, n);
              if (!arm.on || n !== undefined) return real;
              hits++;
              return [...(real as unknown[]), entry] as never;
            },
          }),
        });
        await seed(r.inner, "/p", { policy: PUB });
        r.use(async (o) => {
          try {
            return call === "shape" ? await o.shape?.() : await o.shapeAt?.("p");
          } catch (e) {
            seen.push(String((e as { message?: unknown }).message));
            if (typeof (e as { code?: unknown }).code !== "string") throw e;
            return "caught";
          }
        });
        await put(r, "p:v");
        arm.on = true;
        await verbProblem(
          await r.call("POST", "/p:v", { as: "alice", body: "x" }),
          503,
          "unavailable",
        );
        assert.equal(r.imports().length, 1, "the verb ran");
        assert.ok(hits >= 1, "the intercept fired");
        // The verb sees the lost-store refusal, never the host's own error text.
        assert.ok(
          seen.length > 0 && seen.every((m) => !m.includes("HOST-SECRET")),
          seen.join("; "),
        );
      });
    }
  }

  for (const [what, path] of [
    ["the object's", "/p"],
    ["an examined child's", "/p/a"],
  ] as const) {
    for (const as of ["alice", "bob"]) {
      it(`${what} stored policy that does not parse is 503 for ${as}, never listed`, async () => {
        const r = objectRig();
        const BAD = { read: [42] };
        await seed(r.inner, "/p", { policy: path === "/p" ? BAD : PUB });
        await seed(r.inner, "/p/a", { policy: path === "/p/a" ? BAD : PUB });
        r.use((o) => o.shape?.());
        await putPublic(r, "p:v");
        await verbProblem(await r.call("POST", "/p:v", { as, body: "x" }), 503, "unavailable");
      });
    }
  }
});

describe("supply and tokens (section 4)", () => {
  const featuresOf = async (r: ORig) =>
    ((await (await discovery(r, "alice")).json()) as { service: { features: string[] } }).service
      .features;
  const ownTokens = async (r: ORig) =>
    (await featuresOf(r)).filter((t) => OBJECT_TOKENS.includes(t)).sort();

  const supplied: [string, () => ORig][] = [
    ["the pool over memoryStore", () => objectRig()],
    ["in process over memoryStore", () => objectRig({ flags: IN_PROCESS })],
    ["the pool over an async store with children", () => objectRig({ objects: asyncStore })],
    ["the pool over an async verb store", () => objectRig({ verbs: asyncVerbs })],
  ];
  for (const [name, mk] of supplied) {
    it(`${name}: the object tokens, shape and shapeAt supplied, and requires=object-data-access deploys 201 and runs`, async () => {
      const r = mk();
      assert.deepEqual(await ownTokens(r), [...OBJECT_TOKENS].sort());
      r.use(() => "ran");
      const d = await deploy(r, "a/b:v", { as: "alice", query: "requires=object-data-access" });
      assert.equal(d.status, 201, await d.clone().text());
      assert.equal((await run(r, "a/b:v")).out, "ran");
      assert.equal(typeof r.imports()[0]?.shape, "function", "shape");
      assert.equal(typeof r.imports()[0]?.shapeAt, "function", "shapeAt");
    });
  }

  // ADR 0025 section 2: a writable store whose shape cannot be served gets the read tier, and where reads cannot
  // bind there is no object at all. `tokens` is what each advertises; the read tier supplies every function, shape
  // and shapeAt among them, and they answer the empty shape.
  const readTier: [string, () => ORig][] = [
    ["the pool over a store without children", () => objectRig({ objects: noChildren })],
    [
      "the pool over a store whose children is not a function",
      () => objectRig({ objects: (i) => ({ ...noChildren(i), children: true }) as never }),
    ],
    ["the pool over a read-only store", () => objectRig({ objects: readOnly })],
    [
      "in process over a sync object store and a verb store that is not sync",
      () => objectRig({ flags: IN_PROCESS, verbs: asyncVerbs }),
    ],
  ];
  for (const [name, mk] of readTier) {
    it(`${name}: only the read tokens, shape and shapeAt supplied and empty, and requires=object-data-access is 501`, async () => {
      const r = mk();
      assert.deepEqual(await ownTokens(r), [...READ_TOKENS].sort());
      r.use((o) => [o.shape?.(), o.shapeAt?.("a/b")]);
      await put(r, "a/b:v");
      assert.deepEqual((await run(r, "a/b:v")).out, [EMPTY, EMPTY]);
      const o = r.imports()[0] ?? {};
      assert.equal(typeof o.shape, "function", "shape");
      assert.equal(typeof o.shapeAt, "function", "shapeAt");
      assert.equal(typeof o.get, "function", "get is still supplied");
      const d = await deploy(r, "c/d:v", { as: "alice", query: "requires=object-data-access" });
      await assertProblem(d, 501, "unsupported-feature");
    });
  }

  it("in process over a store that is not sync: no object token, no function at all, and requires=object-data-access is 501", async () => {
    const r = objectRig({ flags: IN_PROCESS, objects: asyncStore });
    assert.deepEqual(await ownTokens(r), []);
    r.use(() => "ran");
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v")).out, "ran");
    assert.deepEqual(Object.keys(r.imports()[0] ?? {}), []);
    const d = await deploy(r, "c/d:v", { as: "alice", query: "requires=object-data-access" });
    await assertProblem(d, 501, "unsupported-feature");
  });
});

describe("capabilities.interfaces lists the object interface (section 4)", () => {
  const OBJECT = "rest-act:plugin/object";
  const HOST = "rest-act:plugin/host";
  const COMPOSE = "rest-act:plugin/compose";
  const REQUEST = "rest-act:plugin/request";
  const RESPONSE = "rest-act:plugin/response";
  const listed = async (r: ORig, route: string) => {
    const meta = (await (await r.call("GET", `/${route}/meta`, { as: "alice" })).json()) as Record<
      string,
      unknown
    >;
    const caps = (o: Record<string, unknown> | undefined) =>
      (member(o, "capabilities") as { interfaces?: unknown } | undefined)?.interfaces;
    const entry = await entryFor(r, route, "alice");
    assert.deepEqual(caps(meta), caps(entry), "discovery and meta list one thing");
    return caps(entry);
  };

  it("an action, a function and an HTTP verb list it, sorted", async () => {
    const r = objectRig({ http: true });
    await put(r, "a:v");
    await putFn(r, "f:fn");
    const h = await deploy(r, "h:hv", { as: "alice", query: "http=true" });
    assert.equal(h.status, 201, await h.clone().text());
    assert.deepEqual(await listed(r, "a:v"), [COMPOSE, HOST, OBJECT]);
    assert.deepEqual(await listed(r, "f:fn"), [COMPOSE, HOST, OBJECT]);
    assert.deepEqual(await listed(r, "h:hv"), [COMPOSE, HOST, OBJECT, REQUEST, RESPONSE]);
  });

  it("in process, without composition, it lists host and object", async () => {
    const r = objectRig({ flags: IN_PROCESS });
    await put(r, "a:v");
    assert.deepEqual(await listed(r, "a:v"), [HOST, OBJECT]);
  });

  it("a verb deployed with object=deny, and a record whose grants is no object, do not list it", async () => {
    const r = objectRig();
    const d = await deploy(r, "a:v", { as: "alice", query: "object=deny" });
    assert.equal(d.status, 201, await d.clone().text());
    await putRaw(r, "b:v", { declarations: { kind: "action", grants: "x" } });
    assert.deepEqual(await listed(r, "a:v"), [COMPOSE, HOST]);
    assert.deepEqual(await listed(r, "b:v"), [HOST]);
  });

  it("a stored interfaces naming object does not buy it where no token is advertised", async () => {
    // in process over an async store: reads cannot bind, so the host has no object token (ADR 0025 row B11)
    const r = objectRig({ flags: IN_PROCESS, objects: asyncStore });
    await putRaw(r, "a:v", {
      declarations: { kind: "action", capabilities: { interfaces: [OBJECT] } },
    });
    assert.deepEqual(await listed(r, "a:v"), [HOST]);
  });

  it("a writable store without children lists object: the read tier is a grant (ADR 0025)", async () => {
    const r = objectRig({ objects: noChildren });
    await put(r, "a:v");
    assert.deepEqual(await listed(r, "a:v"), [COMPOSE, HOST, OBJECT]);
  });
});

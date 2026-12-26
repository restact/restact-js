// ADR 0013: the `object` import's reads and plumbing (path, get, getAt), on a stub runner over a real core and
// `memoryStore()`. Line numbers are in the drafts the ADR cites; the real runner is objectReal.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { calls, IN_PROCESS } from "./compose.helpers.ts";
import { deploy, discovery } from "./deploy.helpers.ts";
import { noScan } from "./grants.helpers.ts";
import { put, putFn, putPublic, putRaw, verbProblem, who } from "./invoke.helpers.ts";
import { asyncStore, fail, json, NONE, objectRig, run, seed, text } from "./object.helpers.ts";

const CALLS = [
  "path",
  "get",
  "getAt",
  "set",
  "setAt",
  "setAtIf",
  "remove",
  "removeAt",
  "delete",
  "deleteAt",
  "shape",
  "shapeAt",
  "getBytes",
  "getBytesAt",
] as const;
const OTHERS = ["query"] as const;

// The object tokens a full host advertises (ADR 0013 Q1, ADR 0014, ADR 0025 section 2): `object-data-read` joins
// the four that shape and shapeAt carried.
const OBJECT_TOKENS = [
  "object-data-read",
  "object-data-access",
  "object-self-path",
  "object-cas",
  "object-remove",
  "object-delete",
];

describe("path (O l.477-489)", () => {
  it("is the concrete object of the route: a POST, a GET on a function, core.invoke, and a pattern invoked on a/x", async () => {
    const r = objectRig();
    r.use((o) => o.path?.());
    await put(r, "a/b:v");
    await putFn(r, "a/b:f");
    await put(r, "a/{id}:v");
    assert.deepEqual((await run(r, "a/b:v")).out, "a/b");
    assert.deepEqual((await run(r, "a/b:f", "alice", "GET")).out, "a/b");
    const out = await r.core.invoke("a/b:v", new Uint8Array(), { principal: who("alice") });
    assert.ok(out.ok);
    assert.equal(new TextDecoder().decode(out.ok ? out.output : new Uint8Array()), '"a/b"');
    // the pattern's own text never leaks as the path
    assert.deepEqual((await run(r, "a/x:v")).out, "a/x");
    assert.equal(r.imports().length, 4, "the stub saw every call (the intercept fired)");
  });

  it("of a composed child is the child's own path, and the parent keeps its own", async () => {
    const r = objectRig();
    r.use(async (o, c) => {
      if (c.source === "child") return o.path?.();
      const imports = c.opts.imports as {
        compose: { invoke: (...a: unknown[]) => Promise<Uint8Array> };
      };
      const kid = await imports.compose.invoke("c/d:v", new Uint8Array(), {
        remainingMs: c.opts.deadlineMs,
      });
      return [o.path?.(), JSON.parse(new TextDecoder().decode(kid))];
    });
    await put(r, "c/d:v", { src: "child" });
    await put(r, "p/q:v", { src: "parent", query: calls("c/d:v") });
    assert.deepEqual((await run(r, "p/q:v")).out, ["p/q", "c/d"]);
  });

  it("is none for an unbound verb and under object=deny, and a function may call it", async () => {
    const r = objectRig();
    r.use((o) => o.path?.());
    await put(r, ":v");
    await putRaw(r, "a/b:d", {
      declarations: { kind: "action", grants: { object: "deny" } },
      src: "x",
    });
    assert.equal((await run(r, ":v")).out, NONE);
    assert.equal((await run(r, "a/b:d")).out, NONE);
    assert.equal(r.imports().length, 2);
  });

  // ADR 0025 row B11: where reads cannot bind, no object token is advertised, so `path` is not supplied either.
  it("is none on a store that is not sync, in process, where get and getAt are not supplied either", async () => {
    const r = objectRig({ flags: IN_PROCESS, objects: asyncStore });
    r.use(() => "ok");
    await put(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v")).out, "ok");
    assert.deepEqual(Object.keys(r.imports()[0] ?? {}), []);
    assert.equal(r.imports().length, 1, "the stub saw the call (the intercept fired)");
  });
});

describe("what the runner is handed (ADR 0013 section 2)", () => {
  const cases = [
    // The last column is whether the store has `scan`, which supplies query (ADR 0031 section 7).
    [
      "the pool (asyncImports) on an async store without scan",
      undefined,
      (i: ObjectStore) => noScan(asyncStore(i)),
      true,
      false,
    ],
    ["the pool on a sync store with scan", undefined, undefined, true, true],
    ["the pool on a sync store without scan", undefined, noScan, true, false],
    ["a sync store in process, with scan", IN_PROCESS, undefined, true, true],
    ["a sync store in process, without scan", IN_PROCESS, noScan, true, false],
    ["an async store in process", IN_PROCESS, asyncStore, false, false],
  ] as const;
  for (const [name, flags, objects, full, scan] of cases) {
    it(`${name}: ${full ? `path, get, getAt, set, setAt, setAtIf, remove, removeAt, delete, deleteAt, shape, shapeAt, getBytes and getBytesAt, and ${scan ? "query" : "not query"}` : "no function of the interface"}`, async () => {
      const r = objectRig({ ...(flags ? { flags } : {}), ...(objects ? { objects } : {}) });
      r.use(() => "ok");
      await put(r, "a/b:v");
      assert.equal((await run(r, "a/b:v")).out, "ok");
      const o = r.imports()[0] ?? {};
      if (full) {
        for (const f of CALLS) assert.equal(typeof o[f], "function", f);
      } else {
        assert.deepEqual(Object.keys(o), []);
      }
      // Unsupplied, query is refused by the runner (no result type, 501).
      for (const f of OTHERS) assert.equal(typeof o[f], scan ? "function" : "undefined", f);
    });
  }

  it("under object=deny the functions are still supplied, and answer none", async () => {
    const r = objectRig();
    r.use((o) => [o.get?.("n"), o.getAt?.("a/b", "n")]);
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    await putRaw(r, "a/b:d", {
      declarations: { kind: "action", grants: { object: "deny" } },
      src: "x",
    });
    assert.deepEqual((await run(r, "a/b:d")).out, [NONE, NONE]);
    for (const f of CALLS) assert.equal(typeof r.imports()[0]?.[f], "function", f);
  });
});

describe("get (O l.490-497)", () => {
  it("reads a string as text and anything else as jcs json; an unset property, an absent object and :v are none", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", {
      members: { s: "hi", q: '{"a":1}', n: 5, t: true, arr: [1], o: { b: 1, a: 2 } },
    });
    r.use((o) => ["s", "q", "n", "t", "arr", "o", "unset"].map((k) => o.get?.(k)));
    await put(r, "a/b:v");
    await put(r, "x/y:v");
    await put(r, ":v");
    assert.deepEqual((await run(r, "a/b:v")).out, [
      text("hi"),
      text('{"a":1}'),
      json("5"),
      json("true"),
      json("[1]"),
      json('{"a":2,"b":1}'),
      NONE,
    ]);
    assert.deepEqual((await run(r, "x/y:v")).out, Array(7).fill(NONE));
    assert.deepEqual((await run(r, ":v")).out, Array(7).fill(NONE));
  });

  it("never reads a name beginning with $ or @: $policy, $owner and @x are none", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", {
      owner: "alice",
      policy: { read: ["public"] },
      // a store shared with another writer may hold such members; they stay unreadable
      members: { n: 1, $policy: "m", $owner: "m", "@x": "m" },
    });
    r.use((o) => ["$policy", "$owner", "@x"].flatMap((k) => [o.get?.(k), o.getAt?.("a/b", k)]));
    await put(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v")).out, Array(6).fill(NONE));
  });

  it("a name that is __proto__ or toString is an ordinary, unset name", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use((o) => ["__proto__", "toString", "constructor"].map((k) => o.get?.(k)));
    await put(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v")).out, Array(3).fill(NONE));
  });
});

describe("read authority is the data plane's (ADR 0013 section 3, O l.490-492)", () => {
  const owner = { owner: "alice", policy: { read: ["owner"] }, members: { n: 1 } };
  const probe = (o: {
    get?: (n: string) => unknown;
    getAt?: (p: string, n: string) => unknown;
  }) => [o.get?.("n"), o.get?.("unset"), o.getAt?.("a/b", "n"), o.getAt?.("a/b", "unset")];

  it("a non-reader gets none, and exactly what the same caller gets at an absent object", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", owner);
    r.use(probe);
    await putPublic(r, "a/b:v");
    await putPublic(r, "c/d:v");
    const reader = (await run(r, "a/b:v", "alice")).out;
    assert.deepEqual(reader, [json("1"), NONE, json("1"), NONE], "control: the owner reads it");
    const hidden = await run(r, "a/b:v", "bob");
    const free = await run(r, "c/d:v", "bob");
    assert.equal(hidden.status, 200);
    assert.deepEqual(hidden.out, [NONE, NONE, NONE, NONE]);
    assert.deepEqual(hidden.out, free.out);
    assert.deepEqual((await run(r, "a/b:v", null)).out, [NONE, NONE, NONE, NONE]);
  });

  it("a caller who may write and not read (a drop box) still reads none", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { ...owner, policy: { read: ["owner"], write: ["public"] } });
    r.use(probe);
    await putPublic(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v", "bob")).out, [NONE, NONE, NONE, NONE]);
  });

  it("a property the frame's caller may read through a public policy is read by anyone, the anonymous caller included", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { ...owner, policy: { read: ["public"] } });
    r.use(probe);
    await putPublic(r, "a/b:v");
    for (const as of ["bob", null]) {
      assert.deepEqual((await run(r, "a/b:v", as)).out, [json("1"), NONE, json("1"), NONE]);
    }
  });

  it("an object that reads for alice only is none for bob through getAt of another path too", async () => {
    const r = objectRig();
    await seed(r.inner, "/other", owner);
    r.use((o) => [o.getAt?.("other", "n"), o.getAt?.("/other", "n")]);
    await putPublic(r, "z:v");
    assert.deepEqual((await run(r, "z:v", "alice")).out, [json("1"), json("1")]);
    assert.deepEqual((await run(r, "z:v", "bob")).out, [NONE, NONE]);
  });
});

describe("getAt paths (O l.544-545, l.589)", () => {
  it("reads the object the data plane serves for the same path: a/b and /a/b, and a%2Fb is its own object", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { v: "slash" } });
    await seed(r.inner, "/a%2Fb", { members: { v: "encoded" } });
    r.use((o) => ["a/b", "/a/b", "a%2Fb", "/a%2Fb"].map((p) => o.getAt?.(p, "v")));
    await put(r, "z:v");
    assert.deepEqual((await run(r, "z:v")).out, [
      text("slash"),
      text("slash"),
      text("encoded"),
      text("encoded"),
    ]);
    // the premise: the data plane serves those two objects at these two paths
    assert.match(await (await r.call("GET", "/a/b", { as: "alice" })).text(), /slash/);
    assert.match(await (await r.call("GET", "/a%252Fb", { as: "alice" })).text(), /encoded/);
  });

  it("a path that is empty, has an empty, . or .. segment, an @ prefix or a colon is none with no store call", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { v: "x" } });
    await seed(r.inner, "/", { members: { v: "root" } });
    const bad = [
      "",
      "/",
      "a//b",
      "a/./b",
      "a/../b",
      "a/b/..",
      "@x",
      "a/@x",
      "a:b",
      "//a/b",
      "a/b/",
      "/a/b/",
    ];
    r.use((o) => bad.map((p) => o.getAt?.(p, "v")));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    assert.deepEqual((await run(r, "z:v")).out, Array(bad.length).fill(NONE));
    assert.deepEqual(r.spy.calls, [], "no store call for a refused path");
    // the spy counts: a good path does reach the store
    r.use((o) => o.getAt?.("a/b", "v"));
    assert.deepEqual((await run(r, "z:v")).out, text("x"));
    assert.ok(r.spy.calls.length > 0, "the spy sees store calls");
  });

  it("getAt of the bound path is get of it", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { v: "x", n: 2 } });
    r.use((o) => [o.getAt?.("a/b", "v"), o.getAt?.("/a/b", "n"), o.get?.("v")]);
    await put(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v")).out, [text("x"), json("2"), text("x")]);
  });
});

describe("a store failure is never none (ADR 0013 section 5, ADR 0006)", () => {
  const failing = (how: "throw" | "reject") => (inner: { getObject: unknown } & object) => ({
    ...inner,
    getObject: () => {
      if (how === "throw") throw new Error("db down");
      return Promise.reject(new Error("db down"));
    },
  });
  for (const how of ["throw", "reject"] as const) {
    for (const f of ["get", "getAt"] as const) {
      it(`${f}: getObject that ${how}s ends the invocation 503 unavailable`, async () => {
        const r = objectRig({ objects: failing(how) as never });
        // the verb catches the refusal: the frame still answers 503, never a value from a read that failed
        r.use(async (o) => {
          try {
            return await (f === "get" ? o.get?.("n") : o.getAt?.("a/b", "n"));
          } catch {
            return "caught";
          }
        });
        await put(r, "a/b:v");
        await verbProblem(
          await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
          503,
          "unavailable",
        );
        assert.equal(r.imports().length, 1, "the verb ran");
      });
    }
  }

  it("a caught failed read stops later writes and outranks the verb's own error", async () => {
    const r = objectRig({
      objects: ((inner: { getObject(k: string): unknown } & object) => ({
        ...inner,
        getObject: (k: string) =>
          k === "/a/b" ? Promise.reject(new Error("db down")) : inner.getObject(k),
      })) as never,
    });
    let write = "";
    r.use(async (o) => {
      try {
        await o.get?.("n");
      } catch {}
      try {
        await o.setAt?.("c/d", "n", text("x"));
        write = "landed";
      } catch (e) {
        write = String((e as { code?: unknown }).code);
      }
      return fail("app-error", "mine");
    });
    await put(r, "a/b:v");
    await verbProblem(
      await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
      503,
      "unavailable",
    );
    assert.equal(write, "unavailable");
    assert.equal(await r.inner.getObject("/c/d"), undefined, "nothing written after the lost read");
  });

  // The store fails only once the verb sets `down`, so deploys and seeds still read it.
  const flaky = () => {
    const s = { down: false };
    const objects = (inner: { getObject(k: string): unknown } & object) => ({
      ...inner,
      getObject: (k: string) =>
        s.down ? Promise.reject(new Error("db down")) : inner.getObject(k),
    });
    return { s, objects: objects as never };
  };
  const loseRead = async (o: { get?: (n: string) => unknown }, s: { down: boolean }) => {
    s.down = true;
    try {
      await o.get?.("n");
    } catch {}
    s.down = false;
  };

  for (const [name, end] of [
    ["a runtime error", fail("script-runtime", "boom", true)],
    ["a limit", fail("cpu-budget", "spent", true)],
  ] as const) {
    it(`${name} after a caught failed read is still 503`, async () => {
      const { s, objects } = flaky();
      const r = objectRig({ objects });
      r.use(async (o) => {
        await loseRead(o, s);
        return end;
      });
      await put(r, "a/b:v");
      await verbProblem(
        await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
        503,
        "unavailable",
      );
    });
  }

  it("a refused HTTP setter after a caught failed read is still 503", async () => {
    const { s, objects } = flaky();
    const r = objectRig({ objects, http: true });
    r.use(async (o, c) => {
      await loseRead(o, s);
      const res = (c.opts.imports as { response: { setStatus(n: number): unknown } }).response;
      try {
        res.setStatus(1);
      } catch {}
      return "x";
    });
    const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
    assert.equal(d.status, 201, await d.clone().text());
    await verbProblem(
      await r.call("POST", "/a/b:h", { as: "alice", body: "x" }),
      503,
      "unavailable",
      ":h",
    );
  });

  it("a composed call after a caught failed read is refused, and the child never runs", async () => {
    const { s, objects } = flaky();
    const r = objectRig({ objects });
    let code: unknown;
    let childRan = false;
    r.use(async (o, c) => {
      if (c.source === "child") {
        childRan = true;
        await o.setAt?.("x/y", "n", text("from-child"));
        return "kid";
      }
      await loseRead(o, s);
      const compose = (
        c.opts.imports as { compose: { invoke: (...a: unknown[]) => Promise<Uint8Array> } }
      ).compose;
      try {
        await compose.invoke("c/d:v", new Uint8Array(), { remainingMs: c.opts.deadlineMs });
      } catch (e) {
        code = (e as { code?: unknown }).code;
      }
      return "parent";
    });
    await put(r, "c/d:v", { src: "child" });
    await put(r, "p/q:v", { src: "parent", query: calls("c/d:v") });
    await verbProblem(
      await r.call("POST", "/p/q:v", { as: "alice", body: "x" }),
      503,
      "unavailable",
    );
    assert.equal(code, "unavailable");
    assert.equal(childRan, false);
    assert.equal(await r.inner.getObject("/x/y"), undefined);
  });

  it("an unparseable stored policy is 503 for a non-reader too, never allow and never none", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { policy: { read: [42] } });
    r.use((o) => o.get?.("n"));
    await putPublic(r, "a/b:v");
    for (const as of ["alice", "bob"]) {
      await verbProblem(await r.call("POST", "/a/b:v", { as, body: "x" }), 503, "unavailable");
    }
    assert.equal(r.imports().length, 2);
  });
});

describe("discovery advertises the object tokens (ADR 0014, ADR 0025)", () => {
  // shape and shapeAt are supplied, so the tokens are advertised together (ADR 0013 Q1).
  for (const [name, flags] of [
    ["the pool", undefined],
    ["in process", IN_PROCESS],
  ] as const) {
    it(`${name}: the object tokens, and requires=object-data-access deploys 201 and the verb runs`, async () => {
      const r = objectRig(flags ? { flags } : {});
      r.use(() => "ran");
      const doc = (await (await discovery(r, "alice")).json()) as {
        service: { features: string[] };
      };
      assert.deepEqual(
        doc.service.features.filter((t) => OBJECT_TOKENS.includes(t)).sort(),
        [...OBJECT_TOKENS].sort(),
      );
      const res = await deploy(r, "a/b:v", { as: "alice", query: "requires=object-data-access" });
      assert.equal(res.status, 201, await res.clone().text());
      assert.equal((await run(r, "a/b:v")).out, "ran");
      assert.equal(r.imports().length, 1, "the verb ran");
    });
  }
});

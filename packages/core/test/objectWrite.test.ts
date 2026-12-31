// ADR 0013: the `object` import's writes (`set`, `setAt`), their checks and their refusals, on a stub
// runner over a real core and `memoryStore()`. Commit, races and rollback are objectCommit.test.ts; the real
// runner is there too. The stub hands a write's value in the tagged form the runner's bridge produces.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putFn, putPublic, putRaw, verbProblem } from "./invoke.helpers.ts";
import { json, NONE, objectRig, refusal, rewrite, run, seed, text } from "./object.helpers.ts";

const WRITES = ["set", "setAt"] as const;
const HIDDEN = { read: ["owner"], write: ["owner"] };
const BOX = { read: ["owner"], write: ["public"] };
const OPEN = { read: ["public"], write: ["public"] };
const NO_WRITE = { read: ["public"], write: ["owner"] };

const readOnly = (i: ObjectStore): ObjectStore => {
  const { putObject: _p, deleteObject: _d, ...rest } = i;
  return rest;
};
const puts = (r: { spy: { calls: string[] } }) =>
  r.spy.calls.filter((c) => c === "putObject").length;
const members = async (r: { inner: ObjectStore }, path = "/a/b") =>
  (await r.inner.getObject(path))?.members;

describe("set creates and keeps (section 3, 7)", () => {
  it("on a free path the object appears only after the verb returns, owned by the caller with no policy", async () => {
    const r = objectRig();
    let during: unknown = "unset";
    r.use(async (o) => {
      await o.set?.("n", json("5"));
      during = await r.inner.getObject("/a/b");
      return "done";
    });
    await putPublic(r, "a/b:v");
    const res = await run(r, "a/b:v", "bob");
    assert.deepEqual([res.status, res.out], [200, "done"]);
    assert.equal(during, undefined, "the write waits in the frame's buffer");
    const s = await r.inner.getObject("/a/b");
    assert.equal(s?.owner, "bob");
    assert.deepEqual(s?.members, { n: 5 });
    assert.equal(s?.policy, undefined);
    assert.equal(puts(r), 1);
  });

  it("on an object with members it keeps the others, the owner and the policy", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { a: 1, b: 2 }, policy: NO_WRITE });
    r.use(async (o) => {
      await o.set?.("b", json("3"));
      await o.set?.("c", text("x"));
      return "done";
    });
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v", "alice")).status, 200);
    const s = await r.inner.getObject("/a/b");
    assert.deepEqual(s?.members, { a: 1, b: 3, c: "x" });
    assert.equal(s?.owner, "alice");
    assert.deepEqual(s?.policy, NO_WRITE);
  });

  it("on an unbound verb, set is forbidden (the root is no object) and no store is reached", async () => {
    const r = objectRig();
    r.use(async (o) => refusal(() => o.set?.("n", json("1"))));
    await put(r, ":v");
    r.spy.calls.length = 0;
    assert.equal(((await run(r, ":v")).out as { code: string }).code, "forbidden");
    assert.deepEqual(r.spy.calls, []);
  });
});

describe("values (section 4)", () => {
  // [what the verb sends, what is stored, what get reads back in the frame]
  const ok = [
    [text("hi"), "hi", text("hi")],
    [text('{"a":1}'), '{"a":1}', text('{"a":1}')],
    [json('"s"'), "s", text("s")],
    [json("5"), 5, json("5")],
    [json("true"), true, json("true")],
    [json("[1,2]"), [1, 2], json("[1,2]")],
    [json('{"b":1,"a":2}'), { b: 1, a: 2 }, json('{"a":2,"b":1}')],
    [json(`${"[".repeat(64)}${"]".repeat(64)}`), JSON.parse("[".repeat(64) + "]".repeat(64)), null],
  ] as const;
  for (const [sent, kept, back] of ok) {
    it(`${sent.tag} ${sent.val.slice(0, 20)} is stored as ${JSON.stringify(kept).slice(0, 20)}`, async () => {
      const r = objectRig();
      r.use(async (o) => {
        await o.set?.("v", sent);
        return o.get?.("v");
      });
      await put(r, "a/b:v");
      const res = await run(r, "a/b:v");
      assert.equal(res.status, 200);
      if (back) assert.deepEqual(res.out, back);
      assert.deepEqual((await members(r))?.v, kept);
    });
  }

  const bad: [string, ReturnType<typeof json>][] = [
    ["a syntax error", json("{")],
    ["null", json("null")],
    ["1e400", json("1e400")],
    ["an integer past 2^53", json("9007199254740993")],
    ["a duplicate name", json('{"a":1,"a":2}')],
    ["depth 65", json(`${"[".repeat(65)}${"]".repeat(65)}`)],
    ["an empty string", json("")],
  ];
  for (const [name, v] of bad) {
    for (const f of WRITES) {
      it(`${f} of json ${name} is invalid-input, reaches no store and stores nothing`, async () => {
        const r = objectRig();
        await seed(r.inner, "/a/b", { members: { n: 1 } });
        r.use((o) => refusal(() => (f === "set" ? o.set?.("v", v) : o.setAt?.("a/b", "v", v))));
        await put(r, "a/b:v");
        r.spy.calls.length = 0;
        assert.equal(((await run(r, "a/b:v")).out as { code: string }).code, "invalid-input");
        assert.deepEqual(r.spy.calls, [], "steps 1 to 6 call no store");
        assert.deepEqual(await members(r), { n: 1 });
      });
    }
  }
});

describe("names and paths (section 4)", () => {
  for (const name of ["$policy", "$owner", "$x", "@x", "@"]) {
    for (const f of WRITES) {
      it(`${f} of the name ${name} is forbidden with no store call`, async () => {
        const r = objectRig();
        await seed(r.inner, "/a/b", { members: { n: 1 } });
        r.use((o) =>
          refusal(() =>
            f === "set" ? o.set?.(name, text("v")) : o.setAt?.("a/b", name, text("v")),
          ),
        );
        await put(r, "a/b:v");
        r.spy.calls.length = 0;
        assert.equal(((await run(r, "a/b:v")).out as { code: string }).code, "forbidden");
        assert.deepEqual(r.spy.calls, []);
        assert.deepEqual(await members(r), { n: 1 });
      });
    }
  }

  it("__proto__ is stored as an own member and Object.prototype is untouched", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => {
      await o.set?.("__proto__", json('{"polluted":true}'));
      return "done";
    });
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v")).status, 200);
    const m = (await members(r)) as Record<string, unknown>;
    assert.ok(Object.hasOwn(m, "__proto__"), "an own member named __proto__");
    assert.deepEqual(Object.getOwnPropertyDescriptor(m, "__proto__")?.value, { polluted: true });
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(Object.getPrototypeOf(m), Object.prototype);
    assert.equal(m.n, 1);
  });

  it("setAt paths that are empty, dotted, @-prefixed, or hold : are forbidden with no store call", async () => {
    const bad = ["", "/", "a//b", "a/./b", "a/../b", "@x", "a/@x", "a:b", "a/b/", "//x/z"];
    const r = objectRig();
    r.use(async (o) => Promise.all(bad.map((p) => refusal(() => o.setAt?.(p, "v", text("x"))))));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    const out = (await run(r, "z:v")).out as { code: string }[];
    assert.deepEqual(
      out.map((x) => x.code),
      bad.map(() => "forbidden"),
    );
    assert.deepEqual(r.spy.calls, []);
  });

  it("setAt of a good path, with or without a leading /, writes the object the data plane serves; a%2Fb is its own", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.setAt?.("x/y", "v", text("slash"));
      const mid = await r.inner.getObject("/x/y"); // a foreign path commits at the call
      await o.setAt?.("/x/z", "v", text("lead"));
      await o.setAt?.("a%2Fb", "v", text("encoded"));
      return mid?.members;
    });
    await putPublic(r, "z:v");
    const res = await run(r, "z:v", "bob");
    assert.deepEqual([res.status, res.out], [200, { v: "slash" }]);
    assert.deepEqual(await members(r, "/x/y"), { v: "slash" });
    assert.deepEqual(await members(r, "/x/z"), { v: "lead" });
    assert.equal(await r.inner.getObject("//x/z"), undefined, "no key keeps the leading /");
    assert.deepEqual(await members(r, "/a%2Fb"), { v: "encoded" });
    assert.equal(await members(r, "/a/b"), undefined);
    assert.equal((await r.inner.getObject("/x/y"))?.owner, "bob");
    assert.match(await (await r.call("GET", "/x/y", { as: "bob" })).text(), /slash/);
  });

  it("setAt naming the bound path, with or without /, waits in the buffer like set", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => {
      await o.setAt?.("a/b", "p", text("one"));
      await o.setAt?.("/a/b", "q", text("two"));
      return (await r.inner.getObject("/a/b"))?.members;
    });
    await put(r, "a/b:v");
    const res = await run(r, "a/b:v");
    assert.deepEqual([res.status, res.out], [200, { n: 1 }]);
    assert.deepEqual(await members(r), { n: 1, p: "one", q: "two" });
    assert.equal(puts(r), 1, "one commit for both");
  });
});

describe("the frame sees its own buffered writes (section 5)", () => {
  it("get, and getAt naming the bound path, read the buffer; a data-plane GET during the verb does not", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1, keep: "k" } });
    let plane = "";
    r.use(async (o) => {
      await o.set?.("n", json("7"));
      await o.set?.("added", text("x"));
      plane = await (await r.call("GET", "/a/b", { as: "alice" })).text();
      return [
        o.get?.("n"),
        o.getAt?.("a/b", "n"),
        o.getAt?.("/a/b", "added"),
        o.get?.("keep"),
        o.get?.("nope"),
      ];
    });
    await put(r, "a/b:v");
    const res = await run(r, "a/b:v");
    assert.deepEqual(res.out, [json("7"), json("7"), text("x"), text("k"), NONE]);
    assert.match(plane, /"n":1/, "the store still holds the old value during the verb");
    assert.doesNotMatch(plane, /"added"/);
  });

  it("on a free path the frame's own creation reads back", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.set?.("n", json("2"));
      return o.get?.("n");
    });
    await put(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v")).out, json("2"));
  });

  it("the later of two writes to one name wins in the buffer and at the commit", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.set?.("n", json("1"));
      await o.setAt?.("a/b", "n", json("2"));
      return o.get?.("n");
    });
    await put(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v")).out, json("2"));
    assert.deepEqual(await members(r), { n: 2 });
  });

  it("is still gated by the read policy on what is stored: a drop-box writer reads none of what it set", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { owner: "carol", policy: BOX, members: { n: 1 } });
    r.use(async (o) => {
      await o.set?.("n", text("z"));
      return o.get?.("n");
    });
    await putPublic(r, "a/b:v");
    assert.equal((await run(r, "a/b:v", "bob")).out, NONE);
    assert.deepEqual(await members(r), { n: "z" }, "yet the write committed");
  });

  it("getAt of a foreign path reads what setAt committed at the call", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.setAt?.("x/y", "n", json("4"));
      return o.getAt?.("x/y", "n");
    });
    await put(r, "z:v");
    assert.deepEqual((await run(r, "z:v")).out, json("4"));
  });
});

describe("authority is the data plane's, decided at the call (section 3, 6)", () => {
  // [name, policy of the stored object, what bob's write gets]
  const cases = [
    ["a public writer", OPEN, "ok"],
    ["a drop-box writer who may not read", BOX, "ok"],
    ["a reader who may not write", NO_WRITE, "forbidden"],
    ["a principal who may neither read nor write", HIDDEN, "not-found"],
  ] as const;
  for (const [name, policy, want] of cases) {
    for (const f of WRITES) {
      it(`${name}: ${f} is ${want}${want === "ok" ? " and writes" : ", nothing is stored and no getObject runs"}`, async () => {
        const r = objectRig();
        await seed(r.inner, "/x/y", { owner: "carol", policy, members: { n: 1 } });
        r.use((o) =>
          refusal(() => (f === "set" ? o.set?.("n", text("z")) : o.setAt?.("x/y", "n", text("z")))),
        );
        await putPublic(r, f === "set" ? "x/y:v" : "z:v");
        r.spy.calls.length = 0;
        const res = await run(r, f === "set" ? "x/y:v" : "z:v", "bob");
        assert.deepEqual([res.status, (res.out as { code: string }).code], [200, want]);
        assert.deepEqual(await members(r, "/x/y"), want === "ok" ? { n: "z" } : { n: 1 });
        assert.ok(r.spy.calls.includes("getAccess"), "the spy sees the access read");
        if (want !== "ok")
          assert.ok(!r.spy.calls.includes("getObject"), "authority before the members");
      });
    }
  }

  it("a non-reader's not-found says nothing of the path, the name or the stored state", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/zzpath", { owner: "carol", policy: HIDDEN });
    r.use((o) => refusal(() => o.setAt?.("x/zzpath", "zzname", text("v"))));
    await putPublic(r, "z:v");
    const out = (await run(r, "z:v", "bob")).out as { code: string; message: string };
    assert.equal(out.code, "not-found");
    assert.doesNotMatch(out.message, /zz|carol|owner/);
  });

  it("the owner of an object a write creates is the caller, and a second caller is then refused", async () => {
    const r = objectRig();
    r.use((o) => refusal(() => o.setAt?.("x/y", "n", text("z"))));
    await putPublic(r, "z:v");
    assert.equal(((await run(r, "z:v", "bob")).out as { code: string }).code, "ok");
    assert.equal((await r.inner.getObject("/x/y"))?.owner, "bob");
    const second = ((await run(r, "z:v", "carol")).out as { code: string }).code;
    assert.ok(["forbidden", "not-found"].includes(second), second);
    assert.deepEqual(await members(r, "/x/y"), { n: "z" });
  });

  it("an unparseable stored policy is unavailable to a write, for a non-reader too, never allow", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/y", { owner: "carol", policy: { read: [42] } });
    r.use((o) => refusal(() => o.setAt?.("x/y", "n", text("z"))));
    await putPublic(r, "z:v");
    for (const as of ["carol", "bob"]) {
      assert.equal(((await run(r, "z:v", as)).out as { code: string }).code, "unavailable");
    }
    assert.deepEqual(await members(r, "/x/y"), { n: 1 });
  });

  for (const how of ["throw", "reject"] as const) {
    it(`a store whose access read ${how}s makes the write unavailable, which the verb may catch`, async () => {
      const r = objectRig({
        objects: (i) => ({
          ...i,
          getAccess: () => {
            if (how === "throw") throw new Error("db down");
            return Promise.reject(new Error("db down"));
          },
        }),
      });
      r.use((o) => refusal(() => o.setAt?.("x/y", "n", text("z"))));
      await put(r, "z:v");
      const res = await run(r, "z:v");
      assert.deepEqual([res.status, (res.out as { code: string }).code], [200, "unavailable"]);
      assert.equal(await members(r, "/x/y"), undefined);
    });
  }
});

describe("anonymous writes (section 3, l.1446-1454)", () => {
  for (const f of WRITES) {
    it(`${f} by the anonymous principal with authentication configured is 401 with the challenge, and no store call`, async () => {
      const r = objectRig();
      r.use(async (o) =>
        f === "set" ? o.set?.("n", text("z")) : o.setAt?.("a/b", "n", text("z")),
      );
      await putPublic(r, "a/b:v");
      r.spy.calls.length = 0;
      const res = await r.call("POST", "/a/b:v", { body: "x" });
      assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer realm="restact"/);
      await verbProblem(res, 401, "unauthorized");
      assert.deepEqual(r.spy.calls, []);
      assert.equal(await members(r), undefined);
    });
  }

  it("on an open server it creates an object owned by the anonymous identity", async () => {
    const r = objectRig({ configured: false });
    r.use(async (o) => {
      await o.set?.("n", text("z"));
      return "done";
    });
    await putPublic(r, "a/b:v");
    assert.equal((await run(r, "a/b:v", null)).status, 200);
    const s = await r.inner.getObject("/a/b");
    assert.equal(s?.owner, null);
    assert.deepEqual(s?.members, { n: "z" });
  });

  it("an anonymous read on a configured server still works", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { policy: { read: ["public"] }, members: { n: 1 } });
    r.use((o) => o.get?.("n"));
    await putPublic(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v", null)).out, json("1"));
  });
});

describe("a frame that may not write (section 3)", () => {
  it("a function's frame: every write is forbidden-side-effect, a free path included, and reads work", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => [
      await refusal(() => o.set?.("n", json("2"))),
      await refusal(() => o.setAt?.("a/b", "n", json("2"))),
      await refusal(() => o.setAt?.("free/path", "n", json("2"))),
      o.get?.("n"),
    ]);
    await putFn(r, "a/b:f");
    r.spy.calls.length = 0;
    const res = await run(r, "a/b:f", "alice", "GET");
    assert.deepEqual(
      (res.out as { code: string }[]).slice(0, 3).map((x) => x.code),
      Array(3).fill("forbidden-side-effect"),
    );
    assert.deepEqual((res.out as unknown[])[3], json("1"));
    assert.equal(puts(r), 0);
    assert.deepEqual(await members(r), { n: 1 });
    assert.equal(await members(r, "/free/path"), undefined);
  });

  it("an uncaught write in a function is 403 forbidden-side-effect and the object is untouched", async () => {
    const r = objectRig();
    r.use((o) => o.setAt?.("x/y", "n", text("z")));
    await putFn(r, "a/b:f");
    await verbProblem(
      await r.call("GET", "/a/b:f", { as: "alice" }),
      403,
      "forbidden-side-effect",
      ":f",
    );
    assert.equal(await members(r, "/x/y"), undefined);
  });

  it("an HTTP verb's frame holds writes to its bound path and to another path, and reads see them (#225)", async () => {
    const r = objectRig({ http: true });
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    let saw: unknown[] = [];
    r.use(async (o, c) => {
      assert.equal(c.opts.http, true, "the frame is an HTTP frame");
      saw = [
        await refusal(() => o.set?.("n", json("2"))),
        await refusal(() => o.setAt?.("a/b", "m", json("3"))),
        await refusal(() => o.setAt?.("free/path", "n", json("2"))),
        o.get?.("n"),
      ];
      return "x";
    });
    const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
    assert.equal(d.status, 201, await d.clone().text());
    r.spy.calls.length = 0;
    await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
    assert.deepEqual(
      (saw.slice(0, 3) as { code: string }[]).map((x) => x.code),
      ["ok", "ok", "ok"],
    );
    assert.deepEqual(saw[3], json("2"), "the frame reads its own held write (section 5)");
    assert.equal(puts(r), 2);
    assert.deepEqual(await members(r), { n: 2, m: 3 });
    assert.deepEqual(await members(r, "/free/path"), { n: 2 });
  });

  // ADR 0025: a read-only store gets the read tier, whose writes are `forbidden`.
  it("a store that is not writable answers every write forbidden, with no write", async () => {
    const r = objectRig({ objects: readOnly });
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => [
      await refusal(() => o.set?.("n", json("2"))),
      await refusal(() => o.setAt?.("x/y", "n", json("2"))),
      o.get?.("n"),
    ]);
    await put(r, "a/b:v");
    const res = await run(r, "a/b:v");
    const out = res.out as [{ code: string }, { code: string }, unknown];
    assert.deepEqual([out[0].code, out[1].code, out[2]], ["forbidden", "forbidden", json("1")]);
    assert.ok(!r.spy.calls.includes("putObject"));
  });

  it("object=deny gives forbidden, whatever else would refuse, and reads none", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => [
      await refusal(() => o.set?.("n", json("2"))),
      await refusal(() => o.setAt?.("x/y", "n", json("2"))),
      o.get?.("n"),
    ]);
    await putRaw(r, "a/b:d", {
      declarations: { kind: "action", grants: { object: "deny" } },
      src: "x",
    });
    r.spy.calls.length = 0;
    const out = (await run(r, "a/b:d")).out as [{ code: string }, { code: string }, unknown];
    assert.deepEqual([out[0].code, out[1].code, out[2]], ["forbidden", "forbidden", NONE]);
    assert.deepEqual(r.spy.calls, []);
  });
});

describe("a stored grants that is no object withholds the object grant", () => {
  const trial = async (g: unknown) => {
    const r = objectRig();
    r.use(async (o) => [o.path?.(), await refusal(() => o.set?.("n", json("1")))]);
    await putRaw(r, "a/b:d", { declarations: { kind: "action", grants: g }, src: "x" });
    return (await run(r, "a/b:d")).out as [string | undefined, { code: string } | undefined];
  };

  for (const g of [null, "x", 0, true, ["object"]]) {
    it(`grants of ${JSON.stringify(g)}: path() is none and set is forbidden`, async () => {
      const [path, err] = await trial(g);
      assert.equal(path === undefined || path === NONE, true, String(path));
      assert.equal(err?.code, "forbidden");
    });
  }

  for (const g of [{}, { compose: "deny" }]) {
    it(`grants of ${JSON.stringify(g)} still gets the object grant`, async () => {
      const [path] = await trial(g);
      assert.equal(path, "/a/b".slice(1));
    });
  }
});

describe("the order of section 6, steps 1 to 6, each with no store call", () => {
  // Each case refuses by two steps at once; the earlier step's code must win.
  type Case = {
    name: string;
    want: string;
    store?: (i: ObjectStore) => ObjectStore;
    deny?: true;
    fn?: true;
    anon?: true;
    set: [string, string, ReturnType<typeof json>];
  };
  const bad = json("{");
  const cases: Case[] = [
    {
      name: "1 over 2: object=deny in a function",
      want: "forbidden",
      deny: true,
      fn: true,
      set: ["a/b", "n", json("1")],
    },
    {
      name: "the read tier over forbidden-side-effect: a function on a read-only store",
      want: "forbidden",
      fn: true,
      store: readOnly,
      set: ["a/b", "n", json("1")],
    },
    {
      name: "the read tier over unauthorized: a read-only store, anonymous",
      want: "forbidden",
      store: readOnly,
      anon: true,
      set: ["a/b", "n", json("1")],
    },
    {
      name: "4 over 5: anonymous with a bad name",
      want: "unauthorized",
      anon: true,
      set: ["a/b", "$x", json("1")],
    },
    { name: "5 over 6: a bad path with a bad value", want: "forbidden", set: ["a//b", "n", bad] },
    { name: "5 over 6: a bad name with a bad value", want: "forbidden", set: ["a/b", "@n", bad] },
    { name: "6: a bad value alone", want: "invalid-input", set: ["a/b", "n", bad] },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      const r = objectRig(c.store ? { objects: c.store } : {});
      let ran = 0;
      r.use(async (o) => {
        ran++;
        return refusal(() => o.setAt?.(...c.set));
      });
      const route = c.deny ? "a/b:d" : c.fn ? "a/b:f" : "a/b:v";
      if (c.deny) {
        await putRaw(r, route, {
          declarations: { kind: c.fn ? "function" : "action", grants: { object: "deny" } },
          src: "x",
        });
      } else if (c.fn) await putFn(r, route);
      else await putPublic(r, route);
      r.spy.calls.length = 0;
      const res = await r.call(c.fn ? "GET" : "POST", `/${route}`, {
        ...(c.anon ? {} : { as: "alice" }),
        ...(c.fn ? {} : { body: "x" }),
      });
      assert.equal(ran, 1, "the verb ran");
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(((await res.json()) as { code: string }).code, c.want);
      assert.deepEqual(r.spy.calls, []);
    });
  }
});

describe("the size cap applies to the whole object after the write (section 6 step 13)", () => {
  // `{"n":1,"s":"` is 12 bytes and the closing `"}` 2, so a value of L characters makes 14 + L.
  // The deploy route caps source at maxObjectBytes too, so these verbs are written straight to the store.
  const CAP = 20;
  const fits = "x".repeat(CAP - 14);
  const over = `${fits}x`;

  for (const f of WRITES) {
    it(`${f}: members at exactly maxObjectBytes pass and are stored; one byte over is object-too-large`, async () => {
      const r = objectRig({ maxObjectBytes: CAP });
      await seed(r.inner, "/a/b", { members: { n: 1 } });
      r.use(async (o) => {
        const w = (v: string) =>
          f === "set" ? o.set?.("s", text(v)) : o.setAt?.("a/b", "s", text(v));
        const long = await refusal(() => w(over));
        const after = o.get?.("s"); // nothing was buffered
        const short = await refusal(() => w(fits));
        return [long.code, after, short.code];
      });
      await putRaw(r, "a/b:v");
      const res = await run(r, "a/b:v");
      assert.deepEqual(res.out, ["object-too-large", NONE, "ok"]);
      assert.deepEqual(await members(r), { n: 1, s: fits });
    });
  }

  it("a value that is small alone but pushes the whole object over is refused; the stored members count", async () => {
    const r = objectRig({ maxObjectBytes: CAP });
    await seed(r.inner, "/a/b", { members: { n: 1, filler: "xxxxxxxx" } }); // 7 + 18 bytes already
    r.use((o) => refusal(() => o.setAt?.("a/b", "s", text("y"))));
    await putRaw(r, "a/b:v");
    assert.equal(((await run(r, "a/b:v")).out as { code: string }).code, "object-too-large");
  });

  it("a non-reader without write and an oversize value gets the free path's object-too-large", async () => {
    const r = objectRig({ maxObjectBytes: CAP });
    await seed(r.inner, "/x/y", { owner: "carol", policy: HIDDEN, members: { n: 1 } });
    r.use(async (o) => [
      (await refusal(() => o.setAt?.("x/y", "s", text(`${over}${over}`)))).code, // over the cap alone
      (await refusal(() => o.setAt?.("x/y", "s", text(over)))).code, // over only with the stored members: not known
    ]);
    await putRaw(r, "z:v", { policy: { execute: "public" } });
    assert.deepEqual((await run(r, "z:v", "bob")).out, ["object-too-large", "not-found"]);
  });

  // Longer than the cap in UTF-16 units, so it is refused unparsed (parsing it would stall the shared loop).
  const bad = `{${"x".repeat(CAP * 2)}`;

  it("an over-cap value that is not JSON is object-too-large for a writer and for a non-reader without write (the free path's answer)", async () => {
    const r = objectRig({ maxObjectBytes: CAP });
    await seed(r.inner, "/x/y", { owner: "carol", policy: HIDDEN, members: { n: 1 } });
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => [
      (await refusal(() => o.setAt?.("x/y", "s", json(bad)))).code,
      (await refusal(() => o.setAt?.("a/b", "s", json(bad)))).code,
    ]);
    await putRaw(r, "z:v", { policy: { execute: "public" } });
    assert.deepEqual((await run(r, "z:v", "bob")).out, ["object-too-large", "forbidden"]);
    await rewrite(r.inner, "/a/b", { owner: "bob" });
    assert.deepEqual((await run(r, "z:v", "bob")).out, ["object-too-large", "object-too-large"]);
    assert.deepEqual(await members(r), { n: 1 });
  });

  it("an over-cap value is not parsed, an in-cap one is", async () => {
    const r = objectRig({ maxObjectBytes: CAP });
    await seed(r.inner, "/a/b", { owner: "bob", members: { n: 1 } });
    r.use((o) => refusal(() => o.setAt?.("a/b", "s", json(bad))));
    await putRaw(r, "z:v", { policy: { execute: "public" } });
    const parse = mock.method(JSON, "parse");
    try {
      assert.equal(((await run(r, "z:v", "bob")).out as { code: string }).code, "object-too-large");
      assert.ok(!parse.mock.calls.some((c) => c.arguments[0] === bad), "the value was parsed");
      r.use((o) => refusal(() => o.setAt?.("a/b", "s", json("{x"))));
      assert.equal(((await run(r, "z:v", "bob")).out as { code: string }).code, "invalid-input");
      assert.ok(
        parse.mock.calls.some((c) => c.arguments[0] === "{x"),
        "the spy sees parses",
      );
    } finally {
      parse.mock.restore();
    }
  });

  it("a free path is checked on the members the write would create", async () => {
    const r = objectRig({ maxObjectBytes: 10 });
    r.use((o) =>
      Promise.all([
        refusal(() => o.setAt?.("x/y", "s", text("12345"))), // {"s":"12345"} is 13
        refusal(() => o.setAt?.("x/z", "s", text("123"))), // {"s":"123"} is 11
        refusal(() => o.setAt?.("x/w", "s", text("1"))), // {"s":"1"} is 9
      ]),
    );
    await putRaw(r, "z:v");
    const out = (await run(r, "z:v")).out as { code: string }[];
    assert.deepEqual(
      out.map((x) => x.code),
      ["object-too-large", "object-too-large", "ok"],
    );
    assert.equal(await members(r, "/x/y"), undefined);
  });
});

describe("each code of section 9 answers its status when the verb lets it out", () => {
  // The write raises the code uncaught; the frame answers the status, and the message never names the path or name.
  type Case = {
    code: string;
    status: number;
    opts?: Parameters<typeof objectRig>[0];
    seeded?: Parameters<typeof seed>[2];
    as?: string | null;
    fn?: true;
    value?: { tag: string; val: string };
    path?: string;
    name?: string;
    tier?: true;
  };
  const cases: Case[] = [
    { code: "forbidden", status: 403, name: "$zzname" },
    { code: "forbidden", status: 403, path: "q/@zzpath" },
    { code: "forbidden", status: 403, seeded: { owner: "carol", policy: NO_WRITE }, as: "bob" },
    { code: "forbidden-side-effect", status: 403, fn: true },
    // a read-only store: the read tier refuses every write (ADR 0025)
    { code: "forbidden", status: 403, opts: { objects: readOnly }, tier: true },
    { code: "not-found", status: 404, seeded: { owner: "carol", policy: HIDDEN }, as: "bob" },
    { code: "invalid-input", status: 422, value: json("{") },
    {
      code: "object-too-large",
      status: 413,
      opts: { maxObjectBytes: 8 },
      value: text("0123456789"),
    },
    { code: "conflict", status: 409, opts: { objects: (i) => lose3(i) } },
    {
      code: "property-final",
      status: 409,
      opts: { dataProperties: [{ pattern: "q/zzpath", name: "zzname", final: true }] },
      seeded: { owner: "alice", members: { zzname: "1" } },
    },
    {
      code: "unavailable",
      status: 503,
      opts: {
        objects: (i) => ({
          ...i,
          getAccess: () => {
            throw new Error("down");
          },
        }),
      },
    },
  ];
  const lose3 = (i: ObjectStore): ObjectStore => ({ ...i, putObject: () => false });
  for (const [k, c] of cases.entries()) {
    it(`${c.code} is ${c.status}${c.name ? " (a name)" : c.path ? " (a path)" : c.tier ? " (the read tier)" : ""}${k > 0 && c.code === "forbidden" && c.seeded ? " (a reader without write)" : ""}`, async () => {
      const r = objectRig(c.opts ?? {});
      if (c.seeded) await seed(r.inner, "/q/zzpath", c.seeded);
      r.use((o) => o.setAt?.(c.path ?? "q/zzpath", c.name ?? "zzname", c.value ?? text("v")));
      if (c.fn) await putFn(r, "z:f");
      else if (c.opts?.maxObjectBytes) await putRaw(r, "z:v");
      else await putPublic(r, "z:v");
      const as = c.as === undefined ? "alice" : c.as;
      const res = c.fn
        ? await r.call("GET", "/z:f", { as: "alice" })
        : await r.call("POST", "/z:v", { ...(as ? { as } : {}), body: "x" });
      const body = await assertProblem(res, c.status, c.code);
      assert.doesNotMatch(JSON.stringify(body), /zzpath|zzname/);
    });
  }

  it("one sentence per code: forbidden says the same for a name, a path and a reader without write", async () => {
    const r = objectRig();
    await seed(r.inner, "/q/zzpath", { owner: "carol", policy: NO_WRITE });
    r.use(async (o) => [
      (await refusal(() => o.setAt?.("q/zzpath", "$zzname", text("v")))).message,
      (await refusal(() => o.setAt?.("q/@zzpath", "zzname", text("v")))).message,
      (await refusal(() => o.setAt?.("q/zzpath", "zzname", text("v")))).message,
    ]);
    await putPublic(r, "z:v");
    const msgs = (await run(r, "z:v", "bob")).out as string[];
    assert.equal(new Set(msgs).size, 1, JSON.stringify(msgs));
    assert.notEqual(msgs[0], "");
  });
});

// ADR 0013 dispatch D4: the `object` import's `remove` and `removeAt`: the order of section 6 (step 8: nothing
// stored is `not-found`, before authority), the commit of section 7, authority and the free-path answer
// (section 3, 8), and the real js_runner.wasm on the pool and in process. Stub runner over a real core and
// `memoryStore()` first. The stub hands names and paths as the runner's bridge does; `remove` takes no value.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { ObjectStore, Stored } from "../src/index.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putFn, putPublic, putRaw, verbProblem } from "./invoke.helpers.ts";
import {
  fail,
  json,
  losing,
  moving,
  NONE,
  type Obj,
  objectRig,
  refusal,
  implicitRig as rig,
  run,
  seed,
  text,
} from "./object.helpers.ts";

const REMOVES = ["remove", "removeAt"] as const;
type F = (typeof REMOVES)[number];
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
const members = async (r: { inner: ObjectStore }, path = "/x/y") =>
  (await r.inner.getObject(path))?.members;
// `remove` acts on the bound object (route x/y:v); `removeAt` names x/y from the unbound verb z:v.
const route = (f: F) => (f === "remove" ? "x/y:v" : "z:v");
const call = (o: Obj, f: F, name = "n", path = "x/y") =>
  refusal(() => (f === "remove" ? o.remove?.(name) : o.removeAt?.(path, name)));
const code = (v: unknown) => (v as { code: string }).code;

describe("remove and removeAt delete a property (section 7)", () => {
  it("remove is buffered: get sees none in the frame, a data-plane GET does not, and it commits at return", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { owner: "carol", policy: OPEN, members: { n: 1, keep: "k" } });
    let plane = "";
    let mid: unknown;
    r.use(async (o) => {
      await o.remove?.("n");
      plane = await (await r.call("GET", "/a/b", { as: "alice" })).text();
      mid = (await r.inner.getObject("/a/b"))?.members;
      return [o.get?.("n"), o.getAt?.("a/b", "n"), o.get?.("keep")];
    });
    await put(r, "a/b:v");
    r.spy.calls.length = 0;
    const res = await run(r, "a/b:v");
    assert.deepEqual([res.status, res.out], [200, [NONE, NONE, text("k")]]);
    assert.match(plane, /"n":1/, "the store still holds it during the verb");
    assert.deepEqual(mid, { n: 1, keep: "k" });
    const s = await r.inner.getObject("/a/b");
    assert.deepEqual([s?.owner, s?.policy, s?.members], ["carol", OPEN, { keep: "k" }]);
    assert.equal(puts(r), 1, "one commit");
  });

  const ends = [
    ["a trap", fail("script-runtime", "boom", true)],
    ["a limit", fail("cpu-budget", "spent", true)],
    ["an error return", fail("invalid-input", "bad")],
  ] as const;
  for (const [name, end] of ends) {
    it(`${name} after remove leaves the property in place, while a removeAt of another path stays removed`, async () => {
      const r = objectRig();
      await seed(r.inner, "/a/b", { members: { n: 1 } });
      await seed(r.inner, "/x/y", { members: { v: 1, w: 2 } });
      r.use(async (o) => {
        await o.remove?.("n");
        await o.removeAt?.("x/y", "v");
        return end;
      });
      await put(r, "a/b:v");
      r.spy.calls.length = 0;
      const res = await run(r, "a/b:v");
      assert.ok(res.status >= 400, `the invocation failed (${res.status})`);
      assert.deepEqual(await members(r, "/a/b"), { n: 1 }, "the buffer is discarded");
      assert.deepEqual(await members(r), { w: 2 }, "the foreign removal is not rolled back");
      assert.equal(puts(r), 1, "one putObject: the foreign one");
    });
  }

  it("removeAt of another path commits at the call, without a trailing slash or the leading one", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/y", { members: { n: 1, m: 2, k: 3 } });
    let mid: unknown;
    r.use(async (o) => {
      await o.removeAt?.("x/y", "n");
      mid = (await r.inner.getObject("/x/y"))?.members;
      await o.removeAt?.("/x/y", "m");
      return o.getAt?.("x/y", "n");
    });
    await put(r, "z:v");
    const res = await run(r, "z:v");
    assert.deepEqual([res.status, res.out], [200, NONE]);
    assert.deepEqual(mid, { m: 2, k: 3 }, "committed at the call");
    assert.deepEqual(await members(r), { k: 3 });
  });

  it("removeAt naming the bound path, with or without /, is buffered like remove", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1, m: 2, k: 3 } });
    let mid: unknown;
    r.use(async (o) => {
      await o.removeAt?.("a/b", "n");
      await o.removeAt?.("/a/b", "m");
      mid = (await r.inner.getObject("/a/b"))?.members;
      return [o.get?.("n"), o.get?.("m"), o.get?.("k")];
    });
    await put(r, "a/b:v");
    r.spy.calls.length = 0;
    const res = await run(r, "a/b:v");
    assert.deepEqual(res.out, [NONE, NONE, json("3")]);
    assert.deepEqual(mid, { n: 1, m: 2, k: 3 }, "waits in the buffer");
    assert.deepEqual(await members(r, "/a/b"), { k: 3 });
    assert.equal(puts(r), 1, "one commit for both");
  });

  for (const f of REMOVES) {
    it(`${f} of an unset property on a stored object succeeds and changes nothing (O l.533-538)`, async () => {
      const r = objectRig();
      await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: { n: 1 } });
      r.use(async (o) => (await call(o, f, "absent")).code);
      await put(r, route(f));
      const res = await run(r, route(f));
      assert.deepEqual([res.status, res.out], [200, "ok"]);
      const s = await r.inner.getObject("/x/y");
      assert.deepEqual([s?.owner, s?.policy, s?.members], ["alice", OPEN, { n: 1 }]);
    });
  }

  it("an unset removal on a stored object leaves the data-plane ETag as it was", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: { n: 1 } });
    r.use(async (o) => (await call(o, "removeAt", "absent")).code);
    await put(r, "z:v");
    const tag = (await r.call("GET", "/x/y", { as: "alice" })).headers.get("etag");
    assert.ok(tag);
    assert.equal((await run(r, "z:v")).out, "ok");
    assert.equal((await r.call("GET", "/x/y", { as: "alice" })).headers.get("etag"), tag);
  });

  it("__proto__ is an ordinary name: removing it takes only the own member", async () => {
    const r = objectRig();
    const m = JSON.parse('{"__proto__":{"p":1},"n":1}') as Record<string, unknown>;
    await seed(r.inner, "/x/y", { members: m });
    r.use((o) => call(o, "removeAt", "__proto__"));
    await put(r, "z:v");
    assert.equal(code((await run(r, "z:v")).out), "ok");
    const left = (await members(r)) as Record<string, unknown>;
    assert.ok(!Object.hasOwn(left, "__proto__"));
    assert.equal(left.n, 1);
  });
});

describe("the frame's buffer and committed state (section 7, 8)", () => {
  it("set, then remove, then set of one name: the last wins in get and at the commit", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 0 } });
    r.use(async (o) => {
      await o.set?.("n", json("1"));
      await o.remove?.("n");
      const mid = o.get?.("n");
      await o.set?.("n", json("2"));
      return [mid, o.get?.("n")];
    });
    await put(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v")).out, [NONE, json("2")]);
    assert.deepEqual(await members(r, "/a/b"), { n: 2 });
  });

  it("set, then remove: the removal wins at the commit and get reads none", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { keep: 1 } });
    r.use(async (o) => {
      await o.set?.("n", json("1"));
      await o.remove?.("n");
      return o.get?.("n");
    });
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v")).out, NONE);
    assert.deepEqual(await members(r, "/a/b"), { keep: 1 });
  });

  it("a buffered remove, then setAtIf of the same property: it compares committed state, and the removal commits after it and wins", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: "x" } });
    let mid: unknown;
    r.use(async (o) => {
      await o.remove?.("n");
      // The buffer says unset; committed state says "x", so this matches and writes at the call.
      const c = await refusal(() => o.setAtIf?.("a/b", "n", text("z"), text("x")));
      mid = (await r.inner.getObject("/a/b"))?.members;
      return c.code;
    });
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v")).out, "ok");
    assert.deepEqual(mid, { n: "z" }, "the setAtIf committed at the call");
    assert.deepEqual(
      await members(r, "/a/b"),
      {},
      "the buffered removal commits after it and wins",
    );
  });

  it("on a free path a buffered set counts as stored: set a, remove b succeeds and creates {a} owned by the caller", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.set?.("a", json("1"));
      return (await refusal(() => o.remove?.("b"))).code;
    });
    await putPublic(r, "a/b:v");
    assert.equal((await run(r, "a/b:v", "bob")).out, "ok");
    const s = await r.inner.getObject("/a/b");
    assert.deepEqual([s?.owner, s?.members], ["bob", { a: 1 }]);
  });

  // The later call wins (O l.886), so only a removal is left at commit and nothing is stored: nothing is written (§7).
  it("on a free path set then remove of the same name succeeds and the commit writes nothing", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.set?.("n", json("1"));
      return (await refusal(() => o.remove?.("n"))).code;
    });
    await putPublic(r, "a/b:v");
    assert.equal((await run(r, "a/b:v", "bob")).out, "ok");
    assert.equal(await r.inner.getObject("/a/b"), undefined);
  });

  it("on a free path a second remove after set and remove of one name is not-found and nothing is stored", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.set?.("n", json("1"));
      await o.remove?.("n");
      return [(await refusal(() => o.remove?.("n"))).code, o.get?.("n")];
    });
    await putPublic(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v", "bob")).out, ["not-found", NONE]);
    assert.equal(await r.inner.getObject("/a/b"), undefined);
  });

  // Step 8 judges the path the call names: the bound buffer does not make another free path an object (O l.542-543).
  it("a foreign removeAt of a free path is not-found while the bound path holds buffered sets", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.set?.("a", json("1"));
      return (await refusal(() => o.removeAt?.("x/free", "n"))).code;
    });
    await putPublic(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v", "bob")).out, "not-found");
    assert.equal(await r.inner.getObject("/x/free"), undefined);
    assert.deepEqual(await members(r, "/a/b"), { a: 1 });
  });

  it("a removal is never refused as too large: removeAt shrinks a stored object that is over the cap", async () => {
    const r = objectRig({ maxObjectBytes: 100 });
    await seed(r.inner, "/x/y", { members: { big: "x".repeat(150), n: 1 } });
    r.use(async (o) => (await call(o, "removeAt", "n")).code);
    await put(r, "z:v");
    assert.equal((await run(r, "z:v")).out, "ok");
    assert.deepEqual(Object.keys((await members(r)) ?? {}), ["big"]);
  });
});

describe("step 8: nothing stored is not-found, before authority, and writes nothing", () => {
  for (const f of REMOVES) {
    it(`${f} of a free path is not-found, stores nothing, and never creates an object`, async () => {
      const r = objectRig();
      r.use(async (o) => [(await call(o, f)).code, o.get?.("n")]);
      await put(r, route(f));
      r.spy.calls.length = 0;
      const res = await run(r, route(f));
      // A bound remove's frame sees no object, so a later get is none too.
      assert.deepEqual([res.status, res.out], [200, ["not-found", NONE]]);
      assert.equal(await r.inner.getObject("/x/y"), undefined);
      assert.equal(puts(r), 0);
      assert.ok(r.spy.calls.includes("getAccess"), "the spy sees the access read");
    });
  }

  it("a verb that returns after a refused remove of a free path commits nothing", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.remove?.("n");
      return "done";
    });
    await put(r, "x/y:v");
    await verbProblem(await r.call("POST", "/x/y:v", { as: "alice", body: "x" }), 404, "not-found");
    assert.equal(await r.inner.getObject("/x/y"), undefined);
  });

  it("an unbound verb's remove is forbidden (the root is no object) with no store call", async () => {
    const r = objectRig();
    r.use((o) => refusal(() => o.remove?.("n")));
    await put(r, ":v");
    r.spy.calls.length = 0;
    assert.equal(code((await run(r, ":v")).out), "forbidden");
    assert.deepEqual(r.spy.calls, []);
  });

  it("only removals buffered and the object deleted during the verb: nothing is written and the verb succeeds (O l.886-889)", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { owner: "carol", policy: OPEN, members: { n: 1 } });
    r.use(async (o) => {
      await o.remove?.("n");
      const s = (await r.inner.getObject("/a/b")) as Stored;
      assert.equal(await r.inner.deleteObject?.("/a/b", s.version), true);
      return "done";
    });
    await putPublic(r, "a/b:v");
    r.spy.calls.length = 0;
    const res = await run(r, "a/b:v", "bob");
    assert.deepEqual([res.status, res.out], [200, "done"]);
    assert.equal(puts(r), 0, "no putObject");
    assert.equal(await r.inner.getObject("/a/b"), undefined, "no empty object created");
  });

  it("a set and a removal buffered and the object deleted: the commit creates only the set members", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { gone: 1, n: 1 } });
    r.use(async (o) => {
      await o.set?.("a", json("1"));
      await o.remove?.("n");
      const s = (await r.inner.getObject("/a/b")) as Stored;
      await r.inner.deleteObject?.("/a/b", s.version);
      return "done";
    });
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v", "alice")).status, 200);
    const s = await r.inner.getObject("/a/b");
    assert.deepEqual([s?.owner, s?.members], ["alice", { a: 1 }]);
  });
});

describe("authority is the data plane's (section 3, 6 step 9)", () => {
  // [name, policy of carol's object, what bob's removal gets]
  const cases = [
    ["a public writer", OPEN, "ok"],
    ["a drop-box writer who may not read", BOX, "ok"],
    ["a reader who may not write", NO_WRITE, "forbidden"],
    ["a principal who may neither read nor write", HIDDEN, "not-found"],
  ] as const;
  for (const [name, policy, want] of cases) {
    for (const f of REMOVES) {
      it(`${name}: ${f} is ${want}${want === "ok" ? " and removes" : ", nothing changes and no getObject runs"}`, async () => {
        const r = objectRig();
        await seed(r.inner, "/x/y", { owner: "carol", policy, members: { n: 1, k: 2 } });
        r.use((o) => call(o, f));
        await putPublic(r, route(f));
        r.spy.calls.length = 0;
        const res = await run(r, route(f), "bob");
        assert.deepEqual([res.status, code(res.out)], [200, want]);
        assert.deepEqual(await members(r), want === "ok" ? { k: 2 } : { n: 1, k: 2 });
        assert.ok(r.spy.calls.includes("getAccess"), "the spy sees the access read");
        if (want !== "ok") {
          assert.ok(!r.spy.calls.includes("getObject"), "authority before the members");
          assert.equal(puts(r), 0);
        }
      });
    }
  }

  it("a non-reader without write at a path holding no object and at a hidden object get the same code and message", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/hidden", { owner: "carol", policy: HIDDEN, members: { n: 1 } });
    r.use(async (o) => [
      await refusal(() => o.removeAt?.("x/hidden", "n")), // set property of a hidden object
      await refusal(() => o.removeAt?.("x/hidden", "unset")),
      await refusal(() => o.removeAt?.("x/free", "n")), // no object
      await refusal(() => o.removeAt?.("x/free", "unset")),
    ]);
    await putPublic(r, "z:v");
    const [a, b, c, d] = (await run(r, "z:v", "bob")).out as { code: string; message: string }[];
    assert.equal(c?.code, "not-found");
    assert.notEqual(c?.message, "");
    assert.deepEqual(a, c, "hidden object against free path: code and message");
    assert.deepEqual(b, c);
    assert.deepEqual(d, c);
    assert.deepEqual(await members(r, "/x/hidden"), { n: 1 });
  });

  it("the not-found of a non-reader names neither the path, the name nor the stored state", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/zzpath", { owner: "carol", policy: HIDDEN });
    r.use((o) => refusal(() => o.removeAt?.("x/zzpath", "zzname")));
    await putPublic(r, "z:v");
    const out = (await run(r, "z:v", "bob")).out as { code: string; message: string };
    assert.equal(out.code, "not-found");
    assert.doesNotMatch(out.message, /zz|carol|owner/);
  });

  it("an unparseable stored policy is unavailable to a removal, for a non-reader too, never allow", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/y", { owner: "carol", policy: { read: [42] }, members: { n: 1 } });
    r.use((o) => call(o, "removeAt"));
    await putPublic(r, "z:v");
    for (const as of ["carol", "bob"]) {
      assert.equal(code((await run(r, "z:v", as)).out), "unavailable");
    }
    assert.deepEqual(await members(r), { n: 1 });
  });

  for (const how of ["throw", "reject"] as const) {
    it(`a store whose access read ${how}s makes removeAt unavailable, which the verb may catch`, async () => {
      const r = objectRig({
        objects: (i) => ({
          ...i,
          getAccess: () => {
            if (how === "throw") throw new Error("db down");
            return Promise.reject(new Error("db down"));
          },
        }),
      });
      r.use((o) => call(o, "removeAt"));
      await put(r, "z:v");
      const res = await run(r, "z:v");
      assert.deepEqual([res.status, code(res.out)], [200, "unavailable"]);
    });
  }
});

describe("a frame that may not write, and the order of steps 1 to 5 (section 6)", () => {
  it("a function's frame: every removal is forbidden-side-effect, a free path included, and reads work", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => [
      await refusal(() => o.remove?.("n")),
      await refusal(() => o.removeAt?.("a/b", "n")),
      await refusal(() => o.removeAt?.("free/path", "n")),
      o.get?.("n"),
    ]);
    await putFn(r, "a/b:f");
    r.spy.calls.length = 0;
    const res = await run(r, "a/b:f", "alice", "GET");
    const out = res.out as unknown[];
    assert.deepEqual(
      (out.slice(0, 3) as { code: string }[]).map((x) => x.code),
      Array(3).fill("forbidden-side-effect"),
    );
    assert.deepEqual(out[3], json("1"));
    assert.equal(puts(r), 0);
    assert.deepEqual(await members(r, "/a/b"), { n: 1 });
  });

  it("an HTTP verb's frame holds removals on its bound path, and a removal on a free path is not-found (#225)", async () => {
    const r = objectRig({ http: true });
    await seed(r.inner, "/a/b", { members: { n: 1, k: 2 } });
    let saw: unknown[] = [];
    r.use(async (o, c) => {
      assert.equal(c.opts.http, true, "the frame is an HTTP frame");
      saw = [
        await refusal(() => o.remove?.("n")),
        await refusal(() => o.removeAt?.("a/b", "k")),
        await refusal(() => o.removeAt?.("free/path", "n")),
      ];
      return "x";
    });
    const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
    assert.equal(d.status, 201, await d.clone().text());
    r.spy.calls.length = 0;
    await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
    assert.deepEqual(
      (saw as { code: string }[]).map((x) => x.code),
      ["ok", "ok", "not-found"],
    );
    assert.equal(puts(r), 1);
    assert.deepEqual(await members(r, "/a/b"), {});
  });

  // ADR 0025: a read-only store gets the read tier, whose writes are `forbidden`.
  it("a store that is not writable answers every removal forbidden, with no write", async () => {
    const r = objectRig({ objects: readOnly });
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => [
      await refusal(() => o.remove?.("n")),
      await refusal(() => o.removeAt?.("a/b", "n")),
      await refusal(() => o.removeAt?.("x/y", "n")),
    ]);
    await put(r, "a/b:v");
    const out = (await run(r, "a/b:v")).out as { code: string }[];
    assert.deepEqual(
      out.map((x) => x.code),
      Array(3).fill("forbidden"),
    );
    assert.deepEqual(await members(r, "/a/b"), { n: 1 });
  });

  it("object=deny gives forbidden with no store call", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => [
      await refusal(() => o.remove?.("n")),
      await refusal(() => o.removeAt?.("a/b", "n")),
    ]);
    await putRaw(r, "a/b:d", {
      declarations: { kind: "action", grants: { object: "deny" } },
      src: "x",
    });
    r.spy.calls.length = 0;
    const out = (await run(r, "a/b:d")).out as { code: string }[];
    assert.deepEqual(
      out.map((x) => x.code),
      ["forbidden", "forbidden"],
    );
    assert.deepEqual(r.spy.calls, []);
    assert.deepEqual(await members(r, "/a/b"), { n: 1 });
  });

  for (const f of REMOVES) {
    it(`${f} by the anonymous principal with authentication configured is 401 with the challenge, and no store call`, async () => {
      const r = objectRig();
      await seed(r.inner, "/x/y", { policy: OPEN, members: { n: 1 } });
      r.use((o) => (f === "remove" ? o.remove?.("n") : o.removeAt?.("x/y", "n")));
      await putPublic(r, route(f));
      r.spy.calls.length = 0;
      const res = await r.call("POST", `/${route(f)}`, { body: "x" });
      assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer realm="restact"/);
      await verbProblem(res, 401, "unauthorized");
      assert.deepEqual(r.spy.calls, []);
      assert.deepEqual(await members(r), { n: 1 });
    });
  }

  // Each case fails two steps at once; the earlier step's code must win, with no store call.
  type Case = {
    name: string;
    want: string;
    store?: (i: ObjectStore) => ObjectStore;
    deny?: true;
    fn?: true;
    anon?: true;
    at: [string, string];
  };
  const cases: Case[] = [
    {
      name: "1 over 2: deny in a function",
      want: "forbidden",
      deny: true,
      fn: true,
      at: ["a/b", "n"],
    },
    {
      name: "the read tier over forbidden-side-effect: a function on a read-only store",
      want: "forbidden",
      fn: true,
      store: readOnly,
      at: ["a/b", "n"],
    },
    {
      name: "the read tier over unauthorized: a read-only store, anonymous",
      want: "forbidden",
      store: readOnly,
      anon: true,
      at: ["a/b", "n"],
    },
    {
      name: "4 over 5: anonymous with a bad name",
      want: "unauthorized",
      anon: true,
      at: ["a/b", "$x"],
    },
    { name: "5: a bad path on a free path", want: "forbidden", at: ["a//b", "n"] },
    { name: "5: a bad name on a free path", want: "forbidden", at: ["a/b", "@n"] },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      const r = objectRig(c.store ? { objects: c.store } : {});
      let ran = 0;
      r.use(async (o) => {
        ran++;
        return refusal(() => o.removeAt?.(...c.at));
      });
      const rt = c.deny ? "a/b:d" : c.fn ? "a/b:f" : "a/b:v";
      if (c.deny) {
        await putRaw(r, rt, {
          declarations: { kind: c.fn ? "function" : "action", grants: { object: "deny" } },
          src: "x",
        });
      } else if (c.fn) await putFn(r, rt);
      else await putPublic(r, rt);
      r.spy.calls.length = 0;
      const res = await r.call(c.fn ? "GET" : "POST", `/${rt}`, {
        ...(c.anon ? {} : { as: "alice" }),
        ...(c.fn ? {} : { body: "x" }),
      });
      assert.equal(ran, 1, "the verb ran");
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(code(await res.json()), c.want);
      assert.deepEqual(r.spy.calls, []);
    });
  }
});

describe("names and paths (section 4)", () => {
  for (const name of ["$policy", "$owner", "$x", "@x", "@"]) {
    for (const f of REMOVES) {
      it(`${f} of the name ${name} is forbidden with no store call`, async () => {
        const r = objectRig();
        await seed(r.inner, "/x/y", { members: { n: 1 } });
        r.use((o) => call(o, f, name));
        await put(r, route(f));
        r.spy.calls.length = 0;
        assert.equal(code((await run(r, route(f))).out), "forbidden");
        assert.deepEqual(r.spy.calls, []);
        assert.deepEqual(await members(r), { n: 1 });
      });
    }
  }

  it("removeAt paths that are empty, dotted, @-prefixed, or hold : are forbidden with no store call", async () => {
    const bad = ["", "/", "a//b", "a/./b", "a/../b", "@x", "a/@x", "a:b", "a/b/", "//a/b"];
    const r = objectRig();
    r.use(async (o) => Promise.all(bad.map((p) => refusal(() => o.removeAt?.(p, "n")))));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    const out = (await run(r, "z:v")).out as { code: string }[];
    assert.deepEqual(
      out.map((x) => x.code),
      bad.map(() => "forbidden"),
    );
    assert.deepEqual(r.spy.calls, []);
  });

  it("removeAt of a%2Fb is its own path, never decoded", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    await seed(r.inner, "/a%2Fb", { members: { n: 2, m: 3 } });
    r.use((o) => call(o, "removeAt", "n", "a%2Fb"));
    await put(r, "z:v");
    assert.equal(code((await run(r, "z:v")).out), "ok");
    assert.deepEqual(await members(r, "/a%2Fb"), { m: 3 });
    assert.deepEqual(await members(r, "/a/b"), { n: 1 });
  });
});

describe("the version the decision read is the version the write sends (section 6 steps 7, 14)", () => {
  type Ev = ["a" | "p", string | null];
  // Records each getAccess's version and each putObject's; a removal that fetched a fresh version adds an event.
  const versioned =
    (log: Ev[]) =>
    (i: ObjectStore): ObjectStore => ({
      ...i,
      getAccess: (p) => {
        const a = (i.getAccess ?? i.getObject).call(i, p) as Stored | undefined;
        log.push(["a", a?.version ?? null]);
        return a;
      },
      putObject: (p, n, v) => {
        log.push(["p", v]);
        return i.putObject?.(p, n, v) ?? false;
      },
    });
  // `remove` reads at the call, to decide, and again at the commit; only the commit's read feeds the write.
  const shapes = { remove: ["a", "a", "p"], removeAt: ["a", "p"] } as const;
  for (const f of REMOVES) {
    it(`${f} sends the version its attempt's one getAccess returned`, async () => {
      const log: Ev[] = [];
      const r = objectRig({ objects: versioned(log) });
      await seed(r.inner, "/x/y", { owner: "alice", members: { n: 1, k: 2 } });
      r.use(async (o) => (await call(o, f)).code);
      await put(r, route(f));
      log.length = 0;
      assert.equal((await run(r, route(f))).out, "ok");
      assert.deepEqual(
        log.map((e) => e[0]),
        shapes[f],
        "one access read per attempt, then the write",
      );
      const read = log.filter((e) => e[0] === "a").at(-1)?.[1];
      assert.equal(typeof read, "string");
      assert.equal(log.at(-1)?.[1], read, "putObject gets the version the access read returned");
      assert.deepEqual(await members(r), { k: 2 });
    });
  }

  const sent = [
    ["a reader who may no longer write", NO_WRITE, "forbidden"],
    ["a principal who may no longer read either", HIDDEN, "not-found"],
  ] as const;
  for (const [name, policy, want] of sent) {
    it(`a moving() race under removeAt re-decides: ${name} gets ${want}, the new policy stays`, async () => {
      const r = objectRig({ objects: moving("/x/y", policy) });
      await seed(r.inner, "/x/y", { owner: "carol", policy: OPEN, members: { n: 1 } });
      r.use((o) => call(o, "removeAt"));
      await putPublic(r, "z:v");
      assert.equal(code((await run(r, "z:v", "bob")).out), want);
      const o = await r.inner.getObject("/x/y");
      assert.deepEqual(o?.members, { n: 1 });
      assert.deepEqual(o?.policy, policy);
    });

    it(`a moving() race at the bound commit re-decides: ${name} gets ${want}, the new policy stays`, async () => {
      const r = objectRig({ objects: moving("/a/b", policy) });
      await seed(r.inner, "/a/b", { owner: "carol", policy: OPEN, members: { n: 1 } });
      r.use(async (o) => {
        await o.remove?.("n");
        return "done";
      });
      await putPublic(r, "a/b:v");
      await verbProblem(
        await r.call("POST", "/a/b:v", { as: "bob", body: "x" }),
        want === "forbidden" ? 403 : 404,
        want,
      );
      const o = await r.inner.getObject("/a/b");
      assert.deepEqual(o?.members, { n: 1 });
      assert.deepEqual(o?.policy, policy);
    });
  }

  it("two lost writes then success: removeAt removes after three attempts; three are conflict, which the verb may catch", async () => {
    const r2 = objectRig({ objects: losing(2) });
    await seed(r2.inner, "/x/y", { members: { n: 1, k: 2 } });
    r2.use((o) => call(o, "removeAt"));
    await put(r2, "z:v");
    r2.spy.calls.length = 0;
    assert.equal(code((await run(r2, "z:v")).out), "ok");
    assert.deepEqual(await members(r2), { k: 2 });
    assert.equal(puts(r2), 3);

    const r3 = objectRig({ objects: losing(3) });
    await seed(r3.inner, "/x/y", { members: { n: 1, k: 2 } });
    r3.use((o) => call(o, "removeAt"));
    await put(r3, "z:v");
    r3.spy.calls.length = 0;
    assert.equal(code((await run(r3, "z:v")).out), "conflict");
    assert.deepEqual(await members(r3), { n: 1, k: 2 });
    assert.equal(puts(r3), 3, "three attempts and no fourth");
  });

  it("at the commit: three lost writes are 409 conflict, the output dropped and the property kept", async () => {
    const r = objectRig({ objects: losing(3) });
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => {
      await o.remove?.("n");
      return "done";
    });
    await put(r, "a/b:v");
    r.spy.calls.length = 0;
    await verbProblem(await r.call("POST", "/a/b:v", { as: "alice", body: "x" }), 409, "conflict");
    assert.deepEqual(await members(r, "/a/b"), { n: 1 });
    assert.equal(puts(r), 3);
  });

  it("a race that deletes the object makes the decision again at step 8: not-found, nothing written", async () => {
    const r = objectRig({
      objects: losing(1, (i) => {
        const o = i.getObject("/x/y") as Stored;
        i.deleteObject?.("/x/y", o.version);
      }),
    });
    await seed(r.inner, "/x/y", { members: { n: 1 } });
    r.use((o) => call(o, "removeAt"));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    assert.equal(code((await run(r, "z:v")).out), "not-found");
    assert.equal(await r.inner.getObject("/x/y"), undefined);
    assert.equal(puts(r), 1, "only the lost attempt");
  });
});

describe("the commit decides again on a fresh read (section 7)", () => {
  it("a policy change after the call that takes write from the caller answers the frame 403 and keeps the property", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { owner: "carol", policy: OPEN, members: { n: 1 } });
    r.use(async (o) => {
      await o.remove?.("n");
      const s = (await r.inner.getObject("/a/b")) as Stored;
      await r.inner.putObject?.("/a/b", { ...s, policy: NO_WRITE }, s.version);
      return "done";
    });
    await putPublic(r, "a/b:v");
    await verbProblem(await r.call("POST", "/a/b:v", { as: "bob", body: "x" }), 403, "forbidden");
    assert.deepEqual(await members(r, "/a/b"), { n: 1 });
  });
});

describe("each code of section 9 answers its status when the verb lets it out", () => {
  type Case = {
    code: string;
    status: number;
    f: F;
    opts?: Parameters<typeof objectRig>[0];
    seeded?: Parameters<typeof seed>[2];
    as?: string | null;
    fn?: true;
    path?: string;
    name?: string;
  };
  const lose3 = (i: ObjectStore): ObjectStore => ({ ...i, putObject: () => false });
  const down = (i: ObjectStore): ObjectStore => ({
    ...i,
    getAccess: () => {
      throw new Error("down");
    },
  });
  const stored = { members: { zzname: 1 } };
  const cases: Case[] = [];
  for (const f of REMOVES) {
    cases.push(
      { f, code: "forbidden", status: 403, name: "$zzname" },
      {
        f,
        code: "forbidden",
        status: 403,
        seeded: { owner: "carol", policy: NO_WRITE, ...stored },
        as: "bob",
      },
      { f, code: "forbidden-side-effect", status: 403, fn: true },
      { f, code: "forbidden", status: 403, opts: { objects: readOnly }, seeded: stored },
      { f, code: "unauthorized", status: 401, as: null, seeded: stored },
      { f, code: "not-found", status: 404 },
      {
        f,
        code: "not-found",
        status: 404,
        seeded: { owner: "carol", policy: HIDDEN, ...stored },
        as: "bob",
      },
      { f, code: "conflict", status: 409, opts: { objects: lose3 }, seeded: stored },
      {
        f,
        code: "property-final",
        status: 409,
        opts: { dataProperties: [{ pattern: "q/zzpath", name: "zzname", final: true }] },
        seeded: { owner: "alice", members: { zzname: 1 } },
      },
      { f, code: "unavailable", status: 503, opts: { objects: down }, seeded: stored },
    );
  }
  for (const c of cases) {
    it(`${c.f}: ${c.code} is ${c.status}${c.fn ? " (a function)" : c.seeded?.policy ? " (by policy)" : ""}`, async () => {
      const r = objectRig(c.opts ?? {});
      if (c.seeded) await seed(r.inner, "/q/zzpath", c.seeded);
      const at = c.path ?? "q/zzpath";
      r.use((o) =>
        c.f === "remove" ? o.remove?.(c.name ?? "zzname") : o.removeAt?.(at, c.name ?? "zzname"),
      );
      const rt = c.f === "remove" ? "q/zzpath" : "z";
      if (c.fn) await putFn(r, `${rt}:f`);
      else await putPublic(r, `${rt}:v`);
      const as = c.as === undefined ? "alice" : c.as;
      const res = c.fn
        ? await r.call("GET", `/${rt}:f`, { as: "alice" })
        : await r.call("POST", `/${rt}:v`, { ...(as ? { as } : {}), body: "x" });
      const body = await assertProblem(res, c.status, c.code);
      assert.doesNotMatch(JSON.stringify(body), /zzpath|zzname/);
    });
  }
});

// The real, vendored js_runner.wasm: what a deployed verb sees and what is left.
type Pool = Awaited<ReturnType<typeof makePool>>;
type Runner = Awaited<ReturnType<typeof makeRunner>>;
const SEP = "\u0001"; // the runner's wire tag around a code in a caught error's message
const CODE = (c: string) => `${SEP}${c}${SEP}`;

function real(name: string, mk: () => Pool | Runner, spin: string, pool: boolean) {
  describe(`remove on ${name}`, () => {
    const R = () => rig({ runner: mk() as never });

    it("remove and removeAt: the removal is visible after the return, the foreign one at the call", async () => {
      const r = R();
      await seed(r.inner, "/a/b", { members: { n: 1, m: 2 } });
      await seed(r.inner, "/x/y", { members: { v: 1, w: 2 } });
      await put(r, "a/b:v", {
        src: verb(
          "obj.remove('n'); obj.removeAt('/x/y', 'v');" +
            "return JSON.stringify([obj.get('n'), obj.get('m'), obj.getAt('x/y', 'v'), obj.getAt('x/y', 'w')]);",
        ),
      });
      const res = await run(r, "a/b:v");
      assert.deepEqual([res.status, res.out], [200, [null, 2, null, 2]]);
      assert.deepEqual(await members(r, "/a/b"), { m: 2 });
      assert.deepEqual(await members(r), { w: 2 });
      assert.deepEqual(
        (await run(r, "a/b:v")).out,
        [null, 2, null, 2],
        "removing an unset property succeeds",
      );
    });

    it("a refusal reaches the guest as a catchable error carrying the code", async () => {
      const r = R();
      await seed(r.inner, "/x/hidden", { owner: "carol", policy: HIDDEN, members: { n: 1 } });
      await seed(r.inner, "/x/shown", { owner: "carol", policy: NO_WRITE, members: { n: 1 } });
      await putPublic(r, "a/b:v", {
        src: verb(
          "var t = function (f) { try { f(); return 'ok'; } catch (e) { return String(e.message); } };" +
            "return JSON.stringify([t(function () { obj.remove('$policy'); }), t(function () { obj.removeAt('x/hidden', 'n'); }), t(function () { obj.removeAt('x/shown', 'n'); }), t(function () { obj.removeAt('x/free', 'n'); }), t(function () { obj.removeAt('a//b', 'n'); })]);",
        ),
      });
      const out = (await run(r, "a/b:v", "bob")).out as string[];
      assert.equal(out.length, 5);
      assert.ok(out[0]?.includes(CODE("forbidden")), out[0]);
      assert.ok(out[1]?.includes(CODE("not-found")), out[1]);
      assert.ok(out[2]?.includes(CODE("forbidden")), out[2]);
      assert.ok(out[3]?.includes(CODE("not-found")), out[3]);
      assert.ok(out[4]?.includes(CODE("forbidden")), out[4]);
      assert.deepEqual(await members(r, "/x/hidden"), { n: 1 });
      assert.deepEqual(await members(r, "/x/shown"), { n: 1 });
      assert.equal(await members(r, "/x/free"), undefined);
    });

    it("a function's frame refuses: forbidden-side-effect, catchable, and nothing is removed", async () => {
      const r = R();
      await seed(r.inner, "/a/b", { members: { n: 1 } });
      await putFn(r, "a/b:f", {
        src: verb(
          "try { obj.remove('n'); return 'removed'; } catch (e) { return String(e.message).indexOf('forbidden-side-effect') >= 0 ? 'refused:' + obj.get('n') : e.message; }",
        ),
      });
      assert.equal((await run(r, "a/b:f", "alice", "GET")).out, "refused:1");
      assert.deepEqual(await members(r, "/a/b"), { n: 1 });
    });

    // A runaway verb after a removal: the structured error, the buffer dropped, the foreign removal kept, the host answering.
    for (const [what, src, status, codeName] of [
      ["a loop", spin, 504, "timeout"],
      ["a heap bomb", "var a = []; for (;;) a.push(new Array(100000).fill(1))", 0, ""],
    ] as const) {
      it(`${what} after remove and removeAt: ${status ? `${status} ${codeName}` : "a failure"}, the bound removal is dropped, the foreign one kept, the host answers`, async () => {
        const r = R();
        await seed(r.inner, "/a/b", { members: { n: 1 } });
        await seed(r.inner, "/x/y", { members: { v: 1, w: 2 } });
        await put(r, "a/b:v", {
          src: verb(
            `obj.remove('n'); obj.removeAt('/x/y', 'v'); if (obj.get('n') != null) return 'no-buffer'; ${src}`,
          ),
          query: "wall_ms=300",
        });
        await put(r, "ok:v", { src: verb("return 'up'") });
        let ticks = 0;
        const t = setInterval(() => ticks++, 20);
        const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
        clearInterval(t);
        if (status) await verbProblem(res, status, codeName);
        else assert.ok(res.status >= 400, `a failure, got ${res.status}`);
        if (pool && status) assert.ok(ticks >= 3, `the event loop kept running (${ticks} ticks)`);
        assert.deepEqual(await members(r, "/a/b"), { n: 1 });
        assert.deepEqual(await members(r), { w: 2 });
        assert.equal((await run(r, "ok:v")).out, "up");
      });
    }

    it("an uncaught removal of a free path is 404 not-found", async () => {
      const r = R();
      await put(r, "a/b:v", { src: verb("obj.remove('n'); return 'x'") });
      await verbProblem(
        await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
        404,
        "not-found",
      );
    });
  });
}

describe("object removals on the Node pool", () => {
  let p: Pool;
  before(async () => {
    p = await makePool();
  });
  after(() => p.close());
  real("the pool", () => p, "while (true) {}", true);
});

describe("object removals in process", () => {
  let runner: Runner;
  before(async () => {
    runner = await makeRunner();
  });
  after(() => runner.close());
  real("in process", () => runner, "for (;;) Date.now()", false);
});

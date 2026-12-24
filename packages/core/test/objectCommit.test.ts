// ADR 0013 section 7: when a write lands. Writes to the verb's own object wait in the frame's buffer and
// commit once, decided again on a fresh read, only if the verb returns successfully; a write to another object commits
// at the call; a lost race is decided again and the third loss is `conflict`. Stub tests first, then the real,
// vendored js_runner.wasm on the Node pool and in process (a trap, a loop and a heap bomb leave the store unchanged
// and the host answering).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import type { ObjectStore, Stored } from "../src/index.ts";
import { calls } from "./compose.helpers.ts";
import { put, putFn, putPublic, putRaw, verbProblem } from "./invoke.helpers.ts";
import {
  asyncStore,
  fail,
  json,
  keepEvidence,
  losing,
  moving,
  NONE,
  objectRig,
  refusal,
  rewrite,
  implicitRig as rig,
  run,
  seed,
  text,
  tracedPool,
  tracedRunner,
} from "./object.helpers.ts";

keepEvidence();

const HIDDEN = { read: ["owner"], write: ["owner"] };
const OPEN = { read: ["public"], write: ["public"] };
const NO_WRITE = { read: ["public"], write: ["owner"] };

const puts = (r: { spy: { calls: string[] } }) =>
  r.spy.calls.filter((c) => c === "putObject").length;
const members = async (r: { inner: ObjectStore }, path = "/a/b") =>
  (await r.inner.getObject(path))?.members;
// The same change as `rewrite`, synchronous: a store hook that loses a race runs it inside putObject.
const retarget = (policy: Record<string, unknown>) => (i: ObjectStore) => {
  const o = i.getObject("/x/y") as Stored;
  const { version, ...rest } = o;
  i.putObject?.("/x/y", { ...rest, policy }, version);
};

describe("a bound write commits when the verb returns, and only then (section 7)", () => {
  const ends = [
    ["a trap", fail("script-runtime", "boom", true)],
    ["a limit", fail("cpu-budget", "spent", true)],
    ["an error return", fail("invalid-input", "bad")],
  ] as const;
  for (const [name, end] of ends) {
    it(`${name} after set leaves the object unchanged, while a setAt of another path made before it stays`, async () => {
      const r = objectRig();
      await seed(r.inner, "/a/b", { members: { n: 1 } });
      r.use(async (o) => {
        await o.set?.("n", json("2"));
        await o.set?.("added", text("x"));
        await o.setAt?.("x/y", "v", json("1"));
        return end;
      });
      await put(r, "a/b:v");
      r.spy.calls.length = 0;
      const res = await run(r, "a/b:v");
      assert.ok(res.status >= 400, `the invocation failed (${res.status})`);
      assert.deepEqual(await members(r), { n: 1 }, "the buffer is discarded");
      assert.deepEqual(await members(r, "/x/y"), { v: 1 }, "the foreign write is not rolled back");
      assert.equal(puts(r), 1, "one putObject: the foreign one");
    });
  }

  it("several buffered writes make one putObject, the later of two to a name winning", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => {
      await o.set?.("a", text("first"));
      await o.set?.("b", json("2"));
      await o.setAt?.("/a/b", "c", json("3"));
      await o.set?.("a", text("last"));
      return "done";
    });
    await put(r, "a/b:v");
    r.spy.calls.length = 0;
    assert.equal((await run(r, "a/b:v")).status, 200);
    assert.deepEqual(await members(r), { n: 1, a: "last", b: 2, c: 3 });
    assert.equal(puts(r), 1);
  });

  it("a write the verb's own refusal handled (a bad name) leaves the rest of the buffer to commit", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.set?.("ok", json("1"));
      const bad = await refusal(() => o.set?.("$policy", text("x")));
      return bad.code;
    });
    await put(r, "a/b:v");
    assert.deepEqual((await run(r, "a/b:v")).out, "forbidden");
    assert.deepEqual(await members(r), { ok: 1 });
  });

  it("the commit of a free path creates the object owned by the caller with no policy", async () => {
    const r = objectRig();
    r.use(async (o) => {
      await o.set?.("n", json("1"));
      return "done";
    });
    await putPublic(r, "a/b:v");
    await run(r, "a/b:v", "carol");
    const s = await r.inner.getObject("/a/b");
    assert.deepEqual([s?.owner, s?.policy, s?.members], ["carol", undefined, { n: 1 }]);
  });

  it("an async store commits too: the bound set at return and the foreign setAt at the call", async () => {
    const r = objectRig({ objects: asyncStore });
    r.use(async (o) => {
      await o.setAt?.("x/y", "v", text("now"));
      const mid = await r.inner.getObject("/x/y");
      await o.set?.("n", json("1"));
      return mid?.members;
    });
    await put(r, "a/b:v");
    const res = await run(r, "a/b:v");
    assert.deepEqual([res.status, res.out], [200, { v: "now" }]);
    assert.deepEqual(await members(r), { n: 1 });
  });
});

describe("the commit decides again on a fresh read (section 7)", () => {
  it("a policy change after the call that takes write from the caller answers the frame 403 forbidden and drops the output", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { owner: "carol", policy: OPEN, members: { n: 1 } });
    r.use(async (o) => {
      await o.set?.("n", json("2"));
      await rewrite(r.inner, "/a/b", { policy: NO_WRITE });
      return "done";
    });
    await putPublic(r, "a/b:v");
    const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
    await verbProblem(res, 403, "forbidden");
    assert.deepEqual(await members(r), { n: 1 });
  });

  it("a final property another invocation set during the verb fails the commit 409 property-final (ADR 0018 section 9)", async () => {
    const r = objectRig({ dataProperties: [{ pattern: "a/b", name: "id", final: true }] });
    await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
    r.use(async (o) => {
      await o.set?.("id", text("mine")); // unset at the call
      await rewrite(r.inner, "/a/b", { members: { n: 1, id: "theirs" } });
      return "done";
    });
    await put(r, "a/b:v");
    const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
    await verbProblem(res, 409, "property-final");
    assert.deepEqual(await members(r), { n: 1, id: "theirs" }, "the winner's value stays");
  });

  it("a policy change that takes read as well answers 404 not-found", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { owner: "carol", policy: OPEN, members: { n: 1 } });
    r.use(async (o) => {
      await o.set?.("n", json("2"));
      await rewrite(r.inner, "/a/b", { policy: HIDDEN });
      return "done";
    });
    await putPublic(r, "a/b:v");
    await verbProblem(await r.call("POST", "/a/b:v", { as: "bob", body: "x" }), 404, "not-found");
    assert.deepEqual(await members(r), { n: 1 });
  });

  it("an unparseable policy written in between is 503 unavailable, never allow", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    r.use(async (o) => {
      await o.set?.("n", json("2"));
      await rewrite(r.inner, "/a/b", { policy: { read: [42] } });
      return "done";
    });
    await put(r, "a/b:v");
    await verbProblem(
      await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
      503,
      "unavailable",
    );
    assert.deepEqual(await members(r), { n: 1 });
  });

  it("an object deleted in between is created by the commit, owned by the caller, with only the buffered members", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", { owner: "carol", policy: OPEN, members: { gone: 1 } });
    r.use(async (o) => {
      await o.set?.("n", json("5"));
      const s = await r.inner.getObject("/a/b");
      assert.equal(await r.inner.deleteObject?.("/a/b", (s as Stored).version), true);
      return "done";
    });
    await putPublic(r, "a/b:v");
    const res = await run(r, "a/b:v", "bob");
    assert.deepEqual([res.status, res.out], [200, "done"]);
    const s = await r.inner.getObject("/a/b");
    assert.deepEqual([s?.owner, s?.policy, s?.members], ["bob", undefined, { n: 5 }]);
  });

  it("growth past the cap in between is 413 object-too-large and the grown object is kept", async () => {
    const r = objectRig({ maxObjectBytes: 30 });
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    const grown = { n: "y".repeat(20) };
    r.use(async (o) => {
      await o.set?.("s", text("x")); // {"n":1,"s":"x"} fits 30
      await rewrite(r.inner, "/a/b", { members: grown }); // {"n":"yyyy..."} is 28; with s it is over
      return "done";
    });
    await putRaw(r, "a/b:v");
    await verbProblem(
      await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
      413,
      "object-too-large",
    );
    assert.deepEqual(await members(r), grown);
  });

  for (const how of ["throw", "reject"] as const) {
    it(`a putObject that ${how}s at the commit is 503 unavailable and nothing is stored`, async () => {
      const r = objectRig({
        objects: (i) => ({
          ...i,
          putObject: () => {
            if (how === "throw") throw new Error("down");
            return Promise.reject(new Error("down"));
          },
        }),
      });
      await seed(r.inner, "/a/b", { members: { n: 1 } });
      r.use(async (o) => {
        await o.set?.("n", json("2"));
        return "done";
      });
      await put(r, "a/b:v");
      await verbProblem(
        await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
        503,
        "unavailable",
      );
      assert.deepEqual(await members(r), { n: 1 });
    });
  }
});

describe("a lost race is decided again, and the third loss is conflict (section 6 step 14)", () => {
  it("two lost writes, then success: the foreign setAt writes after three attempts", async () => {
    const r = objectRig({ objects: losing(2) });
    await seed(r.inner, "/x/y", { members: { n: 1 } });
    r.use((o) => refusal(() => o.setAt?.("x/y", "n", json("2"))));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    assert.equal(((await run(r, "z:v")).out as { code: string }).code, "ok");
    assert.deepEqual(await members(r, "/x/y"), { n: 2 });
    assert.equal(puts(r), 3);
    assert.ok(r.spy.calls.filter((c) => c === "getAccess").length >= 3, "each attempt reads again");
  });

  it("three lost writes are conflict, which the verb may catch, and nothing is stored", async () => {
    const r = objectRig({ objects: losing(3) });
    await seed(r.inner, "/x/y", { members: { n: 1 } });
    r.use((o) => refusal(() => o.setAt?.("x/y", "n", json("2"))));
    await put(r, "z:v");
    r.spy.calls.length = 0;
    assert.equal(((await run(r, "z:v")).out as { code: string }).code, "conflict");
    assert.deepEqual(await members(r, "/x/y"), { n: 1 });
    assert.equal(puts(r), 3, "three attempts and no fourth");
  });

  const against = [
    ["a reader who may no longer write", NO_WRITE, "forbidden"],
    ["a principal who may no longer read either", HIDDEN, "not-found"],
  ] as const;
  for (const [name, policy, want] of against) {
    it(`a race that moves the policy against the caller ends ${want}: ${name}`, async () => {
      const r = objectRig({ objects: losing(1, retarget(policy)) });
      await seed(r.inner, "/x/y", { owner: "carol", policy: OPEN, members: { n: 1 } });
      r.use((o) => refusal(() => o.setAt?.("x/y", "n", json("2"))));
      await putPublic(r, "z:v");
      r.spy.calls.length = 0;
      assert.equal(((await run(r, "z:v", "bob")).out as { code: string }).code, want);
      assert.deepEqual(
        await members(r, "/x/y"),
        { n: 1 },
        "the change under it was not overwritten",
      );
      assert.equal(puts(r), 1, "decided again from the access read, not written again");
    });
  }

  const sent = [
    ["a reader who may no longer write", NO_WRITE, "forbidden"],
    ["a principal who may no longer read either", HIDDEN, "not-found"],
  ] as const;
  for (const [name, policy, want] of sent) {
    it(`a foreign setAt sends the version its decision read: ${name} gets ${want}, the new policy stays`, async () => {
      const r = objectRig({ objects: moving("/x/y", policy) });
      await seed(r.inner, "/x/y", { owner: "carol", policy: OPEN, members: { n: 1 } });
      r.use((o) => refusal(() => o.setAt?.("x/y", "n", json("2"))));
      await putPublic(r, "z:v");
      assert.equal(((await run(r, "z:v", "bob")).out as { code: string }).code, want);
      const o = await r.inner.getObject("/x/y");
      assert.deepEqual(o?.members, { n: 1 });
      assert.deepEqual(o?.policy, policy);
    });

    it(`the bound commit sends the version its decision read: ${name} gets ${want}, the new policy stays`, async () => {
      const r = objectRig({ objects: moving("/a/b", policy) });
      await seed(r.inner, "/a/b", { owner: "carol", policy: OPEN, members: { n: 1 } });
      r.use(async (o) => {
        await o.set?.("n", json("2"));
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

  it("at the commit: two lost writes then success; three are 409 conflict with the output dropped", async () => {
    const r2 = objectRig({ objects: losing(2) });
    await seed(r2.inner, "/a/b", { members: { n: 1 } });
    r2.use(async (o) => {
      await o.set?.("n", json("2"));
      return "done";
    });
    await put(r2, "a/b:v");
    r2.spy.calls.length = 0;
    assert.equal((await run(r2, "a/b:v")).status, 200);
    assert.deepEqual(await members(r2), { n: 2 });
    assert.equal(puts(r2), 3);

    const r3 = objectRig({ objects: losing(3) });
    await seed(r3.inner, "/a/b", { members: { n: 1 } });
    r3.use(async (o) => {
      await o.set?.("n", json("2"));
      return "done";
    });
    await put(r3, "a/b:v");
    r3.spy.calls.length = 0;
    await verbProblem(await r3.call("POST", "/a/b:v", { as: "alice", body: "x" }), 409, "conflict");
    assert.deepEqual(await members(r3), { n: 1 });
    assert.equal(puts(r3), 3);
  });
});

describe("a composed child's write (section 7)", () => {
  // The child is told apart by its source, as objectRead.test.ts does.
  const invoke = (c: { opts: { imports?: unknown; deadlineMs: number } }) =>
    (
      c.opts.imports as { compose: { invoke: (...a: unknown[]) => Promise<Uint8Array> } }
    ).compose.invoke("c/d:v", new Uint8Array(), { remainingMs: c.opts.deadlineMs });

  it("commits at the child's return, and the parent's later getAt sees it", async () => {
    const r = objectRig();
    r.use(async (o, c) => {
      if (c.source === "child") {
        await o.set?.("n", json("7"));
        return "kid";
      }
      const before = o.getAt?.("c/d", "n");
      const kid = JSON.parse(new TextDecoder().decode(await invoke(c)));
      return [before, kid, o.getAt?.("c/d", "n")];
    });
    await put(r, "c/d:v", { src: "child" });
    await put(r, "p/q:v", { src: "parent", query: calls("c/d:v") });
    assert.deepEqual((await run(r, "p/q:v")).out, [NONE, "kid", json("7")]);
    assert.deepEqual(await members(r, "/c/d"), { n: 7 });
  });

  it("a child whose commit is refused reaches the parent's compose call as a refusal, and stores nothing", async () => {
    const r = objectRig();
    await seed(r.inner, "/c/d", { owner: "carol", policy: OPEN, members: { n: 1 } });
    r.use(async (o, c) => {
      if (c.source === "child") {
        await o.set?.("n", json("7"));
        await rewrite(r.inner, "/c/d", { policy: NO_WRITE });
        return "kid";
      }
      return (await refusal(() => invoke(c))).code;
    });
    await putPublic(r, "c/d:v", { src: "child" });
    await putPublic(r, "p/q:v", { src: "parent", query: calls("c/d:v") });
    assert.equal((await run(r, "p/q:v", "bob")).out, "forbidden");
    assert.deepEqual(await members(r, "/c/d"), { n: 1 });
  });

  it("a child that returns after the tree's deadline commits nothing and reaches the parent as a timeout", async () => {
    const r = objectRig();
    await seed(r.inner, "/c/d", { members: { n: 1 } });
    r.use(async (o, c) => {
      if (c.source === "child") {
        await o.set?.("n", json("7"));
        await new Promise((res) => setTimeout(res, c.opts.deadlineMs + 20));
        return "kid";
      }
      return (await refusal(() => invoke(c))).code;
    });
    await put(r, "c/d:v", { src: "child" });
    await put(r, "p/q:v", { src: "parent", query: calls("c/d:v") });
    assert.equal((await run(r, "p/q:v")).out, "timeout");
    assert.deepEqual(await members(r, "/c/d"), { n: 1 });
  });
});

// --- the real runner ---------------------------------------------------------------------------------------------

type Pool = Awaited<ReturnType<typeof tracedPool>>;
type Runner = Awaited<ReturnType<typeof tracedRunner>>;
const delayedPut = (i: ObjectStore): ObjectStore => ({
  ...asyncStore(i),
  putObject: (p, n, v) =>
    new Promise((r) => setTimeout(r, 20)).then(() => i.putObject?.(p, n, v) ?? false),
});
const SEP = "\u0001"; // the runner's wire tag around a code in a caught error's message
const CODE = (c: string) => `${SEP}${c}${SEP}`;

// What a verb does and what is left, as the same cases run on each driver.
function writes(name: string, mk: () => Pool | Runner, spin: string, pool: boolean) {
  describe(`writes on ${name}`, () => {
    const R = () => rig({ runner: mk() as never });

    it("set, get after set and setAt of another path: plain values in, the object stored after the return", async () => {
      const r = R();
      await putPublic(r, "a/b:v", {
        src: verb(
          "obj.set('s', 'hi'); obj.set('n', 5); obj.set('o', {b: 1, a: 2}); obj.setAt('/x/y', 'v', 'z');" +
            "return JSON.stringify([obj.get('s'), obj.get('n'), obj.get('o'), obj.getAt('x/y', 'v')]);",
        ),
      });
      const res = await run(r, "a/b:v", "bob");
      assert.deepEqual([res.status, res.out], [200, ["hi", 5, { a: 2, b: 1 }, "z"]]);
      const s = await r.inner.getObject("/a/b");
      assert.deepEqual(
        [s?.owner, s?.policy, s?.members],
        ["bob", undefined, { s: "hi", n: 5, o: { b: 1, a: 2 } }],
      );
      assert.deepEqual(await members(r, "/x/y"), { v: "z" });
    });

    it("a write the host refuses reaches the guest as a catchable error carrying the code", async () => {
      const r = R();
      await seed(r.inner, "/x/hidden", { owner: "carol", policy: HIDDEN });
      await seed(r.inner, "/x/shown", { owner: "carol", policy: NO_WRITE });
      await putPublic(r, "a/b:v", {
        src: verb(
          "var t = function (f) { try { f(); return 'ok'; } catch (e) { return String(e.message); } };" +
            "return JSON.stringify([t(function () { obj.set('$policy', 'x'); }), t(function () { obj.setAt('x/hidden', 'n', 'x'); }), t(function () { obj.setAt('x/shown', 'n', 'x'); }), t(function () { obj.setAt('a//b', 'n', 'x'); })]);",
        ),
      });
      const out = (await run(r, "a/b:v", "bob")).out as string[];
      assert.equal(out.length, 4);
      assert.ok(out[0]?.includes(CODE("forbidden")), out[0]);
      assert.ok(out[1]?.includes(CODE("not-found")), out[1]);
      assert.ok(out[2]?.includes(CODE("forbidden")), out[2]);
      assert.ok(out[3]?.includes(CODE("forbidden")), out[3]);
      assert.deepEqual(await members(r, "/x/hidden"), { n: 1 });
      assert.deepEqual(await members(r, "/x/shown"), { n: 1 });
    });

    // ADR 0018 section 9: a refusal under a property acl or `final` ends the frame although the guest catches it.
    for (const [what, decl, setup, src, status, code] of [
      [
        "an acl",
        { pattern: "a/b", name: "s", acl: { read: ["public"], write: ["sub:alice"] } },
        { n: 1 },
        "obj.set('n', 2); try { obj.set('s', 'x'); } catch (e) { return 'caught'; } return 'wrote';",
        403,
        "forbidden",
      ],
      [
        "final",
        { pattern: "a/b", name: "id", final: true, acl: { write: ["public"] } },
        { n: 1, id: "1" },
        "obj.set('n', 2); try { obj.set('id', 'x'); } catch (e) { return 'caught'; } return 'wrote';",
        409,
        "property-final",
      ],
    ] as const) {
      it(`${what} refusal the guest catches still answers ${status} ${code}, drops the buffer, and the host answers`, async () => {
        const r = rig({ runner: mk() as never, dataProperties: [decl] });
        await seed(r.inner, "/a/b", { owner: "carol", policy: OPEN, members: setup });
        await putPublic(r, "a/b:v", { src: verb(src) });
        await put(r, "ok:v", { src: verb("return 'up'") });
        await verbProblem(await r.call("POST", "/a/b:v", { as: "bob", body: "x" }), status, code);
        assert.deepEqual(await members(r), setup);
        assert.equal((await run(r, "ok:v")).out, "up");
      });
    }

    it("a function's frame: a write is a catchable forbidden-side-effect and reads work", async () => {
      const r = R();
      await seed(r.inner, "/a/b", { members: { n: 1 } });
      await putFn(r, "a/b:f", {
        src: verb(
          "try { obj.set('n', 2); return 'wrote'; } catch (e) { return String(e.message).indexOf('forbidden-side-effect') >= 0 ? 'refused:' + obj.get('n') : e.message; }",
        ),
      });
      assert.equal((await run(r, "a/b:f", "alice", "GET")).out, "refused:1");
      assert.deepEqual(await members(r), { n: 1 });
    });

    it("a thrown error after set is 422 script-error and the object is unchanged", async () => {
      const r = R();
      await seed(r.inner, "/a/b", { members: { n: 1 } });
      await put(r, "a/b:v", {
        src: verb(
          "obj.set('n', 2); if (obj.get('n') !== 2) return 'no-buffer'; throw new Error('boom')",
        ),
      });
      await verbProblem(
        await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
        422,
        "script-error",
      );
      assert.deepEqual(await members(r), { n: 1 });
    });

    // A runaway verb after a write: the structured error, the buffer dropped, the foreign write kept, the host answering.
    for (const [what, src, status, code] of [
      ["a loop", spin, 504, "timeout"],
      ["a heap bomb", "var a = []; for (;;) a.push(new Array(100000).fill(1))", 0, ""],
    ] as const) {
      it(`${what} after set and setAt: ${status ? `${status} ${code}` : "a failure"}, the bound set is dropped, the foreign setAt kept, the host answers`, async () => {
        const r = R();
        await seed(r.inner, "/a/b", { members: { n: 1 } });
        await put(r, "a/b:v", {
          src: verb(
            `obj.set('n', 2); obj.setAt('/x/y', 'v', 'kept'); if (obj.get('n') !== 2) return 'no-buffer'; ${src}`,
          ),
          query: "wall_ms=300",
        });
        await put(r, "ok:v", { src: verb("return 'up'") });
        let ticks = 0;
        const t = setInterval(() => ticks++, 20);
        const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
        clearInterval(t);
        if (status) await verbProblem(res, status, code);
        else assert.ok(res.status >= 400, `a failure, got ${res.status}`);
        if (pool && status) assert.ok(ticks >= 3, `the event loop kept running (${ticks} ticks)`);
        assert.deepEqual(await members(r), { n: 1 });
        assert.deepEqual(await members(r, "/x/y"), { v: "kept" });
        assert.equal((await run(r, "ok:v")).out, "up");
      });
    }
  });
}

describe("object writes on the Node pool", () => {
  let p: Pool;
  before(async () => {
    p = await tracedPool();
  });
  after(() => p.close());
  writes("the pool", () => p, "while (true) {}", true);

  it("two concurrent first writes of a final member: one wins, the other is 409 property-final (ADR 0018 section 9)", async () => {
    // Whether the loser fails at its call or at its commit, the outcome is the same; the delay makes the commit race likely.
    const r = rig({
      runner: p as never,
      objects: delayedPut,
      dataProperties: [{ pattern: "a/b", name: "id", final: true, acl: { write: ["public"] } }],
    });
    await seed(r.inner, "/a/b", {
      owner: "carol",
      members: {},
      policy: { read: ["public"], write: ["public"] },
    });
    await putPublic(r, "a/b:v", { src: verb("obj.set('id', 'x'); return 'set'") });
    const out = await Promise.all([run(r, "a/b:v", "alice"), run(r, "a/b:v", "bob")]);
    assert.deepEqual(out.map((x) => x.status).sort(), [200, 409]);
    await verbProblem(out.find((x) => x.status === 409)?.res as Response, 409, "property-final");
    assert.deepEqual(await members(r), { id: "x" });
  });

  it("a commit on a store that delays its writes does not block the host", async () => {
    const r = rig({ runner: p as never, objects: delayedPut });
    await put(r, "a/b:v", {
      src: verb("obj.set('n', 1); obj.setAt('/x/y', 'v', 'w'); return 'done'"),
    });
    await put(r, "ok:v", { src: verb("return 'up'") });
    const slow = run(r, "a/b:v");
    assert.equal((await run(r, "ok:v")).out, "up");
    assert.deepEqual([(await slow).status, (await slow).out], [200, "done"]);
    assert.deepEqual(await members(r), { n: 1 });
    assert.deepEqual(await members(r, "/x/y"), { v: "w" });
  });

  it("a child's set commits at its return and the parent's later get sees it", async () => {
    const r = rig({ runner: p as never });
    await put(r, "c/d:v", { src: verb("obj.set('n', 7); return 'kid'") });
    await put(r, "p/q:v", {
      src: verb("var k = compose('c/d:v', ''); return JSON.stringify([k, obj.getAt('c/d', 'n')])"),
      query: calls("c/d:v"),
    });
    const res = await run(r, "p/q:v");
    assert.deepEqual([res.status, res.out], [200, ["kid", 7]]);
    assert.deepEqual(await members(r, "/c/d"), { n: 7 });
  });

  it("a child's commit refusal reaches the parent as a refusal: the grandchild grew the child's object past the cap after the child's set fit", async () => {
    const r = rig({ runner: p as never, maxObjectBytes: 2000 });
    await put(r, "e/f:v", {
      src: verb(`obj.setAt('/c/d', 'big', '${"x".repeat(1500)}'); return 'g'`),
    });
    await put(r, "c/d:v", {
      src: verb(`obj.set('n', '${"y".repeat(600)}'); compose('e/f:v', ''); return 'kid'`),
      query: calls("e/f:v"),
    });
    await put(r, "p/q:v", {
      src: verb("try { return compose('c/d:v', ''); } catch (e) { return e.message; }"),
      query: calls("c/d:v"),
    });
    const res = await run(r, "p/q:v");
    assert.equal(res.status, 200);
    assert.ok(String(res.out).includes(CODE("object-too-large")), String(res.out));
    assert.deepEqual(Object.keys((await members(r, "/c/d")) ?? {}), ["big"]);
  });
});

describe("object writes in process", () => {
  let runner: Runner;
  before(async () => {
    // The synchronous build: the JSPI build awaits any store, which the JSPI suite covers.
    runner = await tracedRunner({ asyncImports: false });
  });
  after(() => runner.close());
  writes("in process", () => runner, "for (;;) Date.now()", false);

  it("on a store that is not sync a write returns unsupported-feature the verb can catch, and stores nothing", async () => {
    // Writes are supplied on a sync store only; elsewhere the runner's own refusal answers.
    const r = rig({ runner: runner as never, objects: asyncStore });
    await put(r, "a/b:v", {
      src: verb(
        "try { obj.set('n', 2); return 'wrote'; } catch (e) { return String(e.message).indexOf('unsupported-feature') >= 0 ? 'refused' : e.message; }",
      ),
    });
    assert.equal((await run(r, "a/b:v")).out, "refused");
    assert.equal(await members(r), undefined);
  });
});

// ADR 0018 section 8, Q8: a shared record commits only at the version the frame first saw.
describe("a shared record that moved since the frame first saw it is 409 conflict (Q8)", () => {
  const KEY = "/@shared/a/b";
  const decl = [{ pattern: "a/b", name: "count", scope: "shared", acl: { write: ["public"] } }];
  const moves: [string, boolean][] = [
    ["a record that did not exist when first read", false],
    ["a record that existed when first read", true],
  ];
  for (const [what, existed] of moves) {
    it(`${what}: the frame answers 409 and its bound buffer is uncommitted`, async () => {
      const r = objectRig({ dataProperties: decl });
      await seed(r.inner, "/a/b", { members: { n: 1 }, policy: OPEN });
      const v0 = existed ? await seed(r.inner, KEY, { owner: null, members: { count: 1 } }) : null;
      r.use(async (o) => {
        await o.get?.("count"); // the frame first sees the record here
        // another invocation commits in between
        const moved = await r.inner.putObject?.(KEY, { owner: null, members: { count: 9 } }, v0);
        assert.equal(typeof moved, "string");
        await o.set?.("count", json("2"));
        await o.set?.("n", json("2")); // the bound write must not land
        return "done";
      });
      await put(r, "a/b:v");
      await verbProblem(
        await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
        409,
        "conflict",
      );
      assert.deepEqual(await members(r, KEY), { count: 9 }, "the other invocation's value stays");
      assert.deepEqual(await members(r), { n: 1 }, "the bound buffer is uncommitted");
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    });
  }

  it("a frame that wrote without reading first is held to the version it saw at its first write", async () => {
    const r = objectRig({ dataProperties: decl });
    await seed(r.inner, "/a/b", { members: { n: 1 }, policy: OPEN });
    r.use(async (o) => {
      await o.set?.("count", json("2")); // first sight: no record
      await r.inner.putObject?.(KEY, { owner: null, members: { count: 9 } }, null);
      await o.set?.("n", json("2"));
      return "done";
    });
    await put(r, "a/b:v");
    await verbProblem(await r.call("POST", "/a/b:v", { as: "alice", body: "x" }), 409, "conflict");
    assert.deepEqual(await members(r, KEY), { count: 9 });
    assert.deepEqual(await members(r), { n: 1 }, "the bound buffer is uncommitted");
  });
});

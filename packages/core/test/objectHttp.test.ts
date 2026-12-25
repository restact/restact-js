// #130: an HTTP verb's frame writes its bound object; the writes commit once, after the status is known, and only
// below 400 (ADR 0013 sections 6 and 7, H§http-commit). Stub runner over a real core and `memoryStore()`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { calls } from "./compose.helpers.ts";
import { aliceOperator } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, who } from "./invoke.helpers.ts";
import { fail, json, losing, type Obj, objectRig, refusal, seed, text } from "./object.helpers.ts";

type Res = { setStatus(n: number): unknown };
const res = (c: { opts: { imports?: unknown } }) => (c.opts.imports as { response: Res }).response;
const puts = (r: { spy: { calls: string[] } }) =>
  r.spy.calls.filter((c) => c === "putObject").length;
const members = async (r: { inner: ObjectStore }, path = "/a/b") =>
  (await r.inner.getObject(path))?.members;
const code = (v: unknown) => (v as { code: string }).code;
const SEEDED = { n: 1, keep: "k" };

// An HTTP verb a/b:h over /a/b, which holds SEEDED, owned by alice (the default owner of seed()).
async function rigged(o: Parameters<typeof objectRig>[0] = {}, query = "http=true") {
  const r = objectRig({ ...o, http: true });
  await seed(r.inner, "/a/b", { members: SEEDED });
  const d = await deploy(r, "a/b:h", { as: "alice", query });
  assert.equal(d.status, 201, await d.clone().text());
  return r;
}
type R = Awaited<ReturnType<typeof rigged>>;
const post = (r: R, route = "a/b:h") => r.call("POST", `/${route}`, { as: "alice", body: "x" });

describe("an HTTP verb's bound writes (#130)", () => {
  it("commit for a status below 400, in one conditional write", async () => {
    const r = await rigged();
    r.use(async (o, c) => {
      await o.set?.("n", json("2"));
      await o.setAt?.("/a/b", "m", text("x"));
      await o.remove?.("keep");
      res(c).setStatus(201);
      return "made";
    });
    r.spy.calls.length = 0;
    const a = await post(r);
    assert.equal(a.status, 201);
    assert.equal(await a.text(), '"made"');
    assert.deepEqual(await members(r), { n: 2, m: "x" });
    assert.equal(puts(r), 1, "one commit");
  });

  it("a status of 400 or more discards them and answers the verb's own status and body", async () => {
    for (const status of [400, 409, 422]) {
      const r = await rigged();
      r.use(async (o, c) => {
        await o.set?.("n", json("2"));
        await o.remove?.("keep");
        res(c).setStatus(status);
        return "refused";
      });
      r.spy.calls.length = 0;
      const a = await post(r);
      assert.equal(a.status, status);
      assert.equal(await a.text(), '"refused"', "the verb's body, not a problem");
      assert.equal(puts(r), 0, `${status} stores nothing`);
      assert.deepEqual(await members(r), SEEDED);
    }
  });

  it("the last status decides: 422 then 201 commits, 201 then 422 discards", async () => {
    for (const [order, want, stored] of [
      [[422, 201], 201, { n: 2, keep: "k" }],
      [[201, 422], 422, SEEDED],
    ] as const) {
      const r = await rigged();
      r.use(async (o, c) => {
        await o.set?.("n", json("2"));
        for (const s of order) res(c).setStatus(s);
        return "x";
      });
      assert.equal((await post(r)).status, want);
      assert.deepEqual(await members(r), stored);
    }
  });

  it("a refused setter discards them: the answer is 500 invalid-verb-response", async () => {
    const r = await rigged();
    r.use(async (o, c) => {
      await o.set?.("n", json("2"));
      await refusal(() => res(c).setStatus(500));
      return "x";
    });
    r.spy.calls.length = 0;
    await assertProblem(await post(r), 500, "invalid-verb-response");
    assert.equal(puts(r), 0);
    assert.deepEqual(await members(r), SEEDED);
  });

  it("an invalid response discards the bound writes: 204 with a body is 500 invalid-verb-response", async () => {
    const r = await rigged();
    r.use(async (o, c) => {
      await o.set?.("n", json("2"));
      res(c).setStatus(204); // the setter accepts it; the body check fails only at return
      return "not empty";
    });
    r.spy.calls.length = 0;
    await assertProblem(await post(r), 500, "invalid-verb-response");
    assert.equal(puts(r), 0);
    assert.deepEqual(await members(r), SEEDED);
  });

  it("an error return discards the bound writes and answers the problem", async () => {
    const r = await rigged();
    r.use(async (o, c) => {
      await o.set?.("n", json("2"));
      res(c).setStatus(201);
      return fail("conflict");
    });
    r.spy.calls.length = 0;
    await assertProblem(await post(r), 409, "conflict");
    assert.equal(puts(r), 0);
    assert.deepEqual(await members(r), SEEDED);
  });

  it("a leading slash on the bound path is still the bound path", async () => {
    const r = await rigged();
    let seen: unknown;
    r.use(async (o) => {
      seen = await refusal(() => o.setAt?.("/a/b", "m", text("x")));
      return "x";
    });
    assert.equal((await post(r)).status, 200);
    assert.equal(code(seen), "ok");
    assert.deepEqual(await members(r), { ...SEEDED, m: "x" });
  });

  it("a refused commit is the frame's answer: 409 conflict, the verb's body dropped", async () => {
    const r = await rigged({ objects: losing(99) });
    r.use(async (o, c) => {
      await o.set?.("n", json("2"));
      res(c).setStatus(201);
      return "made";
    });
    const a = await assertProblem(await post(r), 409, "conflict");
    assert.ok(!JSON.stringify(a).includes("made"));
    assert.deepEqual(await members(r), SEEDED);
  });

  it("an unbound HTTP verb has no object of its own: set is unsupported-feature, a held write to a path is not", async () => {
    const r = await rigged({ operator: aliceOperator });
    r.use(async (o) => [
      code(await refusal(() => o.set?.("n", json("2")))),
      code(await refusal(() => o.setAt?.("/", "n", json("2")))),
      code(await refusal(() => o.setAt?.("x/y", "n", json("2")))),
    ]);
    const d = await deploy(r, ":h", { as: "alice", query: "http=true" });
    assert.equal(d.status, 201, await d.clone().text());
    r.spy.calls.length = 0;
    const a = await post(r, ":h");
    assert.deepEqual(await a.json(), ["unsupported-feature", "unsupported-feature", "ok"]);
    assert.deepEqual(await members(r, "/x/y"), { n: 2 });
  });
});

describe("an HTTP verb's writes to other paths are held and commit below 400 (#225)", () => {
  const OTHER = { v: "old", w: "keep" };
  const withOther = async () => {
    const r = await rigged();
    await seed(r.inner, "/x/y", { members: OTHER });
    return r;
  };

  it("a setAt of another path answered 201 is in the store after the request", async () => {
    const r = await withOther();
    let seen: unknown;
    r.use(async (o, c) => {
      await o.set?.("n", json("2"));
      seen = await refusal(() => o.setAt?.("x/y", "v", text("new")));
      res(c).setStatus(201);
      return "made";
    });
    assert.equal((await post(r)).status, 201);
    assert.equal(code(seen), "ok");
    assert.deepEqual(await members(r, "/x/y"), { v: "new", w: "keep" });
    assert.deepEqual(await members(r), { n: 2, keep: "k" });
  });

  it("a setAt of another path answered 400 or more writes neither that path nor the bound one", async () => {
    for (const status of [400, 409, 500]) {
      const r = await withOther();
      r.use(async (o, c) => {
        await o.set?.("n", json("2"));
        await o.setAt?.("x/y", "v", text("new"));
        res(c).setStatus(status);
        return "refused";
      });
      r.spy.calls.length = 0;
      assert.equal((await post(r)).status, status);
      assert.equal(puts(r), 0, `${status} stores nothing`);
      assert.deepEqual(await members(r, "/x/y"), OTHER, `${status}`);
      assert.deepEqual(await members(r), SEEDED, `${status}`);
    }
  });

  it("a removeAt of a property on another path answered below 400 removes it", async () => {
    const r = await withOther();
    let seen: unknown;
    r.use(async (o, c) => {
      seen = await refusal(() => o.removeAt?.("x/y", "v"));
      res(c).setStatus(201);
      return "made";
    });
    assert.equal((await post(r)).status, 201);
    assert.equal(code(seen), "ok");
    assert.deepEqual(await members(r, "/x/y"), { w: "keep" });
  });

  it("a removeAt of a property on another path answered 400 or more leaves it", async () => {
    for (const status of [400, 409, 500]) {
      const r = await withOther();
      r.use(async (o, c) => {
        await o.removeAt?.("x/y", "v");
        res(c).setStatus(status);
        return "refused";
      });
      r.spy.calls.length = 0;
      assert.equal((await post(r)).status, status);
      assert.equal(puts(r), 0, `${status}`);
      assert.deepEqual(await members(r, "/x/y"), OTHER, `${status}`);
    }
  });

  it("the write reaches the store at the commit, not at the call", async () => {
    const r = await withOther();
    let putsAtCall = -1;
    let storedAtCall: unknown;
    r.use(async (o, c) => {
      r.spy.calls.length = 0;
      await o.setAt?.("x/y", "v", text("new"));
      putsAtCall = puts(r);
      storedAtCall = await members(r, "/x/y");
      res(c).setStatus(201);
      return "made";
    });
    assert.equal((await post(r)).status, 201);
    assert.equal(putsAtCall, 0, "no putObject when setAt returns");
    assert.deepEqual(storedAtCall, OTHER);
    assert.deepEqual(
      await members(r, "/x/y"),
      { v: "new", w: "keep" },
      "written once the frame commits",
    );
    assert.ok(puts(r) >= 1, "the commit wrote it");
  });

  it("a read of a path with held writes sees them; a held set on a free path makes the object exist", async () => {
    const r = await withOther();
    let saw: unknown[] = [];
    r.use(async (o, c) => {
      await o.setAt?.("x/y", "v", text("new"));
      await o.removeAt?.("x/y", "w");
      await o.setAt?.("free/p", "q", text("1"));
      saw = [
        o.getAt?.("x/y", "v"),
        o.getAt?.("x/y", "w"),
        o.getAt?.("free/p", "q"),
        await refusal(() => o.removeAt?.("free/none", "q")),
      ];
      res(c).setStatus(201);
      return "made";
    });
    assert.equal((await post(r)).status, 201);
    assert.deepEqual(saw.slice(0, 3), [text("new"), undefined, text("1")]);
    assert.equal(code(saw[3]), "not-found", "a removal of a property on a free path is not-found");
    assert.deepEqual(await members(r, "/x/y"), { v: "new" });
    assert.deepEqual(await members(r, "/free/p"), { q: "1" });
    assert.equal(await members(r, "/free/none"), undefined);
  });

  it("a commit refused on a later path answers 409 conflict and leaves the earlier commits in the store", async () => {
    // Order: the bound path, then the other paths in call order, stopping at the first refusal. A store that refuses
    // z/w stands for a lost race there; no write spans two objects, so what landed before it stays.
    const refusing =
      (path: string) =>
      (i: ObjectStore): ObjectStore => ({
        ...i,
        putObject: (p, next, v) => (p === path ? false : (i.putObject?.(p, next, v) ?? false)),
      });
    const r = await rigged({ objects: refusing("/z/w") });
    await seed(r.inner, "/x/y", { members: OTHER });
    await seed(r.inner, "/z/w", { members: { c: "d" } });
    r.use(async (o, c) => {
      await o.setAt?.("z/w", "c", text("e"));
      await o.setAt?.("x/y", "v", text("new"));
      await o.set?.("n", json("2"));
      await o.setAt?.("p/q", "k", text("late"));
      res(c).setStatus(201);
      return "made";
    });
    const a = await assertProblem(await post(r), 409, "conflict");
    assert.ok(!JSON.stringify(a).includes("made"), "the verb's body is dropped");
    assert.deepEqual(await members(r), { n: 2, keep: "k" }, "the bound path landed first");
    assert.deepEqual(await members(r, "/z/w"), { c: "d" }, "the refused path is unchanged");
    assert.deepEqual(
      await members(r, "/x/y"),
      OTHER,
      "after the refused path in call order: not written",
    );
    assert.equal(await members(r, "/p/q"), undefined, "likewise");
  });

  describe("what a frame may hold (bounds on held writes)", () => {
    it("holds at most 64 paths; the 65th is object-too-large and the frame still commits the rest", async () => {
      const r = await rigged();
      let seen: unknown[] = [];
      r.use(async (o, c) => {
        seen = [];
        for (let i = 0; i < 65; i++)
          seen.push(await refusal(() => o.setAt?.(`h/p${i}`, "v", text("1"))));
        res(c).setStatus(201);
        return "made";
      });
      assert.equal((await post(r)).status, 201);
      assert.deepEqual(seen.slice(0, 64).map(code), Array(64).fill("ok"));
      assert.equal(code(seen[64]), "object-too-large");
      assert.deepEqual(await members(r, "/h/p63"), { v: "1" });
      assert.equal(await members(r, "/h/p64"), undefined);
    });

    it("the names and values of all held foreign paths share one budget of maxObjectBytes, each entry counting 32 more", async () => {
      // Two entries of 1 + 60 + 32 bytes fill 186 exactly; a third, even empty, does not fit.
      const r = await rigged({ maxObjectBytes: 186 });
      const v = "x".repeat(60);
      let seen: unknown[] = [];
      r.use(async (o, c) => {
        seen = [
          await refusal(() => o.setAt?.("h/a", "v", text(v))),
          await refusal(() => o.setAt?.("h/b", "v", text(v))),
          await refusal(() => o.setAt?.("h/c", "v", text(""))),
        ];
        res(c).setStatus(201);
        return "made";
      });
      assert.equal((await post(r)).status, 201);
      assert.deepEqual(seen.map(code), ["ok", "ok", "object-too-large"]);
      assert.deepEqual(await members(r, "/h/a"), { v });
      assert.deepEqual(await members(r, "/h/b"), { v });
      assert.equal(await members(r, "/h/c"), undefined);
    });

    it("removals on a foreign path count by their names, each entry counting 32 more", async () => {
      // Two entries of 40 + 32 bytes fill 144 exactly.
      const r = await rigged({ maxObjectBytes: 144 });
      await seed(r.inner, "/x/y", { members: OTHER });
      let seen: unknown[] = [];
      r.use(async (o) => {
        seen = [
          await refusal(() => o.removeAt?.("x/y", "n".repeat(40))),
          await refusal(() => o.removeAt?.("x/y", "m".repeat(40))),
          await refusal(() => o.removeAt?.("x/y", "k")),
        ];
        return "x";
      });
      await post(r);
      assert.deepEqual(seen.map(code), ["ok", "ok", "object-too-large"]);
    });

    it("removals on the bound path count by their names against the same cap", async () => {
      const r = await rigged({ maxObjectBytes: 144 });
      let seen: unknown[] = [];
      r.use(async (o) => {
        seen = [
          await refusal(() => o.remove?.("n".repeat(40))),
          await refusal(() => o.remove?.("m".repeat(40))),
          await refusal(() => o.remove?.("k")),
        ];
        return "x";
      });
      await post(r);
      assert.deepEqual(seen.map(code), ["ok", "ok", "object-too-large"]);
    });
  });

  describe("a refused or late commit of a later path", () => {
    const setup = async (
      objects: (i: ObjectStore) => ObjectStore,
      query = "http=true",
      siteCheckTimeMs = 0,
    ) => {
      const r = await rigged({ objects, siteCheckTimeMs }, query);
      await seed(r.inner, "/x/y", { members: OTHER });
      await seed(r.inner, "/z/w", { members: { c: "d" } });
      r.use(async (o, c) => {
        await o.setAt?.("x/y", "v", text("new"));
        await o.setAt?.("z/w", "c", text("e"));
        await o.set?.("n", json("2"));
        res(c).setStatus(201);
        return "made";
      });
      return r;
    };

    it("a putObject that throws on a later path answers 503 unavailable; earlier commits stay, later are not written", async () => {
      const r = await setup((i) => ({
        ...i,
        putObject: (p, next, v) => {
          if (p === "/z/w") throw new Error("down");
          return i.putObject?.(p, next, v) ?? false;
        },
      }));
      const a = await assertProblem(await post(r), 503, "unavailable");
      assert.ok(!JSON.stringify(a).includes("made"));
      assert.deepEqual(await members(r), { n: 2, keep: "k" }, "bound landed first");
      assert.deepEqual(await members(r, "/x/y"), { v: "new", w: "keep" }, "earlier in call order");
      assert.deepEqual(await members(r, "/z/w"), { c: "d" }, "the failing path");
    });

    it("past the frame's deadline between path commits the answer is 504 timeout and later paths are not written", async () => {
      const r = await setup(
        (i) => ({
          ...i,
          putObject: async (p, next, v) => {
            const ok = (await i.putObject?.(p, next, v)) ?? false;
            if (p === "/x/y") await new Promise((res) => setTimeout(res, 1000));
            return ok;
          },
        }),
        "http=true&wall_ms=300",
        // The time a site gives its checks is no time for a frame that none of them judged (ADR 0049 section 6).
        5000,
      );
      await assertProblem(await post(r), 504, "timeout");
      assert.deepEqual(await members(r), { n: 2, keep: "k" });
      assert.deepEqual(await members(r, "/x/y"), { v: "new", w: "keep" });
      assert.deepEqual(await members(r, "/z/w"), { c: "d" });
    });
  });

  // setAtIf on another path stays refused: the existing test "setAtIf on any path is unsupported-consistency with no
  // store call, and no compare" in "what an HTTP verb's frame cannot hold (#130)" pins it, so it is not repeated.
});

describe("what an HTTP verb's frame cannot hold (#130)", () => {
  it("an invalid path is unsupported-feature with no store call", async () => {
    const r = await rigged();
    let saw: unknown[] = [];
    let used = -1;
    r.use(async (o: Obj) => {
      const before = r.spy.calls.length;
      saw = [
        await refusal(() => o.setAt?.("a/../b", "n", json("2"))),
        await refusal(() => o.removeAt?.("a/./b", "n")),
        await refusal(() => o.setAt?.("x/a:b", "n", json("2"))),
      ];
      used = r.spy.calls.length - before;
      return "x";
    });
    await post(r);
    assert.deepEqual(saw.map(code), Array(3).fill("unsupported-feature"));
    assert.equal(used, 0, "the refusals reach no store");
    assert.deepEqual(await members(r), SEEDED);
  });

  it("setAtIf on any path is unsupported-consistency with no store call, and no compare", async () => {
    const r = await rigged();
    let saw: unknown[] = [];
    let used = -1;
    r.use(async (o: Obj) => {
      const before = r.spy.calls.length;
      saw = [
        await refusal(() => o.setAtIf?.("a/b", "n", json("2"), json("1"))),
        await refusal(() => o.setAtIf?.("x/y", "n", json("2"), json("1"))),
      ];
      used = r.spy.calls.length - before;
      return "x";
    });
    await post(r);
    assert.deepEqual(saw.map(code), Array(2).fill("unsupported-consistency"));
    assert.equal(used, 0);
    assert.deepEqual(await members(r), SEEDED);
  });

  it("an uncaught setAtIf refusal answers 501 unsupported-consistency", async () => {
    const r = await rigged();
    r.use((o: Obj) => o.setAtIf?.("a/b", "n", json("2"), json("1")));
    const b = await assertProblem(await post(r), 501, "unsupported-consistency");
    assert.equal(b.restact_code, "unsupported-consistency");
    assert.deepEqual(await members(r), SEEDED);
  });

  // The refusal's own status: 501 unsupported-feature when the verb lets it out, with no store call and nothing written.
  describe("an uncaught unsupported-feature answers 501 (ADR 0013 section 6 step 3)", () => {
    const letOut: [string, (o: Obj) => unknown, string][] = [
      ["an invalid path", (o) => o.setAt?.("a/../b", "n", json("2")), "a/b:h"],
      ["a dot segment in a removal's path", (o) => o.removeAt?.("a/./b", "n"), "a/b:h"],
      ["a path with a colon", (o) => o.setAt?.("x/a:b", "n", json("2")), "a/b:h"],
      [
        "set by an unbound verb, which has no object of its own",
        (o) => o.set?.("n", json("2")),
        ":h",
      ],
      ["a write to the root by an unbound verb", (o) => o.setAt?.("/", "n", json("2")), ":h"],
    ];
    for (const [name, call, route] of letOut) {
      it(name + " is 501 unsupported-feature, and nothing is written", async () => {
        const r = await rigged({ operator: aliceOperator });
        if (route === ":h") {
          const d = await deploy(r, ":h", { as: "alice", query: "http=true" });
          assert.equal(d.status, 201, await d.clone().text());
        }
        let ran = 0;
        r.use((o: Obj) => {
          ran++;
          return call(o);
        });
        r.spy.calls.length = 0;
        const b = await assertProblem(await post(r, route), 501, "unsupported-feature");
        assert.equal(b.restact_code, "unsupported-feature");
        assert.equal(ran, 1, "the verb ran (the intercept fired)");
        assert.equal(puts(r), 0, "no write reached the store");
        assert.deepEqual(await members(r), SEEDED);
      });
    }

    it("a held write to a path with braces commits to the object of that name", async () => {
      const r = await rigged();
      r.use((o: Obj) => o.setAt?.("x/{id}", "n", json("2")));
      assert.equal((await post(r)).status, 200);
      assert.deepEqual((await r.inner.getObject("/x/{id}"))?.members, { n: 2 });
    });

    it("the control: a write to another real path, let out, is 200 and commits", async () => {
      const r = await rigged();
      r.use((o: Obj) => o.setAt?.("x/y", "n", json("2")));
      r.spy.calls.length = 0;
      assert.equal((await post(r)).status, 200);
      assert.deepEqual(await members(r, "/x/y"), { n: 2 });
    });
  });
});

// ADR 0013 section 6 step 3 as amended: the store check comes first, then the frame kind, then the principal.
describe("the order of an HTTP frame's write checks (#130)", () => {
  // ADR 0025: the read tier refuses before the frame-kind check, so a read-only store answers forbidden, not
  // unsupported-feature and not unsupported-consistency.
  it("setAtIf on a read-only store is forbidden: the tier check precedes the frame-kind check", async () => {
    const readOnly = (i: ObjectStore): ObjectStore => {
      const { putObject: _p, deleteObject: _d, ...rest } = i;
      return rest;
    };
    const r = await rigged({ objects: readOnly });
    let saw = "unset";
    r.use(async (o) => {
      saw = code(await refusal(() => o.setAtIf?.("a/b", "n", json("2"), json("1"))));
      return "x";
    });
    r.spy.calls.length = 0;
    assert.equal((await post(r)).status, 200);
    assert.equal(saw, "forbidden");
    assert.deepEqual(await members(r), SEEDED);
  });

  it("an anonymous caller's foreign setAt and its bound set are both unauthorized", async () => {
    const r = await rigged({}, "http=true&exec=public");
    let saw: unknown[] = [];
    r.use(async (o) => {
      saw = [
        await refusal(() => o.setAt?.("x/y", "n", json("2"))),
        await refusal(() => o.set?.("n", json("2"))),
      ];
      return "x";
    });
    r.spy.calls.length = 0;
    await r.call("POST", "/a/b:h", { body: "x" });
    assert.deepEqual(saw.map(code), ["unauthorized", "unauthorized"]);
    assert.equal(puts(r), 0);
    assert.deepEqual(await members(r), SEEDED);
  });
});

describe("core.invoke of an HTTP action (#130)", () => {
  it("answering 422 stores nothing; answering 200 stores", async () => {
    for (const [status, stored] of [
      [422, SEEDED],
      [200, { n: 2, keep: "k" }],
    ] as const) {
      const r = await rigged();
      r.use(async (o, c) => {
        await o.set?.("n", json("2"));
        res(c).setStatus(status);
        return "x";
      });
      const h = await r.core.invoke("a/b:h", new Uint8Array(), { principal: who("alice") });
      assert.equal(h.ok, status < 400, `status ${status}`);
      assert.deepEqual(await members(r), stored, `status ${status}`);
    }
  });
});

describe("a composed HTTP child's writes (#130)", () => {
  // A plain action composes the HTTP action a/b:h, which sets n and answers `status`: the parent's compose result code
  // and the members stored after.
  const composed = async (status: number, objects?: (inner: ObjectStore) => ObjectStore) => {
    const r = objectRig({ http: true, ...(objects ? { objects } : {}) });
    await seed(r.inner, "/a/b", { members: SEEDED });
    let got = "unset";
    r.use(async (o, c) => {
      if (c.source === "child") {
        await o.set?.("n", json("2"));
        res(c).setStatus(status);
        return "no";
      }
      const imp = (
        c.opts.imports as { compose: { invoke: (...a: unknown[]) => Promise<Uint8Array> } }
      ).compose;
      got = code(
        await refusal(() =>
          imp.invoke("a/b:h", new Uint8Array(), { remainingMs: c.opts.deadlineMs }),
        ),
      );
      return "x";
    });
    await put(r, "a/b:h", { src: "child", query: "http=true" });
    await put(r, "p/q:v", { src: "parent", query: calls("a/b:h") });
    r.spy.calls.length = 0;
    await r.call("POST", "/p/q:v", { as: "alice", body: "x" });
    return { got, stored: await members(r) };
  };

  it("are discarded with its 4xx, which reaches the parent's compose call as conflict", async () => {
    assert.deepEqual(await composed(409), { got: "conflict", stored: SEEDED });
  });

  it("commit with its status below 400", async () => {
    assert.deepEqual(await composed(201), { got: "ok", stored: { ...SEEDED, n: 2 } });
  });

  it("refused at the commit reach the parent's compose call as conflict, nothing stored", async () => {
    assert.deepEqual(await composed(201, losing(99)), { got: "conflict", stored: SEEDED });
  });
});

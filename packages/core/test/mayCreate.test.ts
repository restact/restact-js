// ADR 0050: `mayCreate` decides who may create an object, wherever the write comes from. The refusal is the 403 of any
// refused write and is the same at a free path and at an object the caller may not read.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Principal } from "../src/index.ts";
import { type Rig, rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { putPublic, put as putVerb } from "./invoke.helpers.ts";
import { act, type Ctx, enc, nrig, post } from "./native.helpers.ts";
import { asyncStore, json, type Obj, objectRig, refusal, run } from "./object.helpers.ts";
import { dep } from "./runsAs.helpers.ts";

const OPEN = { read: ["public"], write: ["public"] };
const HIDDEN = { read: ["owner"], write: ["owner"], delete: ["owner"] };
const onlyBob = (p: Principal) => p.sub === "bob";
const create = (r: Rig, path: string, as: unknown = "alice") =>
  r.call("PUT", path, { as: as as string, body: { n: 1 } });
const code = async (f: () => unknown) => (await refusal(f)).code;

// A predicate that records what it was asked.
const asking = (answer: (p: Principal, path: string) => unknown) => {
  const asked: [string | null, string][] = [];
  const mayCreate = (p: Principal, path: string) => {
    asked.push([p.sub, path]);
    return answer(p, path);
  };
  return { asked, mayCreate };
};

describe("mayCreate: option validation", () => {
  for (const bad of ["yes", 5, {}, true, null, []]) {
    it(`refuses ${JSON.stringify(bad)} with a TypeError naming the option`, () => {
      assert.throws(
        () => rig({ mayCreate: bad }),
        (e: unknown) => e instanceof TypeError && /mayCreate must be a function/.test(e.message),
      );
    });
  }

  it("refuses the option without a configured principal provider", () => {
    assert.throws(
      () => rig({ configured: false, mayCreate: onlyBob }),
      (e: unknown) => e instanceof TypeError && /mayCreate needs/.test(e.message),
    );
  });
});

describe("mayCreate: PUT", () => {
  it("refuses a create with 403 forbidden and stores nothing, and admits the caller it answers true for", async () => {
    const r = rig({ mayCreate: onlyBob });
    await assertProblem(await create(r, "/zoo"), 403, "forbidden");
    assert.equal(await r.inner.getObject("/zoo"), undefined);
    assert.equal((await create(r, "/zoo", "bob")).status, 201);
  });

  it("covers an object below a stored one, whoever owns that", async () => {
    const r = rig({ mayCreate: onlyBob });
    await seed(r.inner, "/zoo", { policy: OPEN });
    await assertProblem(await create(r, "/zoo/rex"), 403, "forbidden");
  });

  it("is asked with the object path, so a host can admit a prefix", async () => {
    const { asked, mayCreate } = asking((p, path) => path.startsWith(`/users/${p.sub}/`));
    const r = rig({ mayCreate });
    assert.equal((await create(r, "/users/alice/notes")).status, 201);
    await assertProblem(await create(r, "/users/bob/notes"), 403, "forbidden");
    assert.deepEqual(asked, [
      ["alice", "/users/alice/notes"],
      ["alice", "/users/bob/notes"],
    ]);
  });

  it("is not asked for a write to a stored object", async () => {
    const { asked, mayCreate } = asking(() => false);
    const r = rig({ mayCreate });
    await seed(r.inner, "/zoo");
    assert.equal((await create(r, "/zoo")).status, 200);
    assert.deepEqual(asked, []);
  });

  it("is not asked for an anonymous caller, who gets the 401", async () => {
    const { asked, mayCreate } = asking(() => true);
    const r = rig({ mayCreate });
    await assertProblem(await r.call("PUT", "/zoo", { body: { n: 1 } }), 401, "unauthorized");
    assert.deepEqual(asked, []);
  });

  it("sees the caller's roles, groups, scopes and claims", async () => {
    const seen: unknown[] = [];
    const r = rig({
      mayCreate: (p: Principal) => {
        seen.push([p.roles, p.groups, p.scopes, [...p.claims]]);
        return p.roles.includes("editor");
      },
    });
    const as = {
      sub: "dora",
      roles: ["editor"],
      groups: ["g"],
      scopes: ["s"],
      claims: { team: "a", act: "agent" },
    };
    assert.equal((await create(r, "/zoo", as)).status, 201);
    assert.deepEqual(seen, [[["editor"], ["g"], ["s"], [["team", "a"]]]]);
    await assertProblem(await create(r, "/zoo2", { ...as, roles: [] }), 403, "forbidden");
  });

  for (const [name, answer] of [
    ["1", () => 1],
    ['"true"', () => "true"],
    ["undefined", () => undefined],
    ["a promise of true", () => Promise.resolve(true)],
    ["a promise that rejects", () => Promise.reject(new Error("no"))],
    [
      "a throw",
      () => {
        throw new Error("the host's own text");
      },
    ],
  ] as const) {
    it(`${name} refuses`, async () => {
      const r = rig({ mayCreate: answer });
      const body = await assertProblem(await create(r, "/zoo"), 403, "forbidden");
      assert.ok(!JSON.stringify(body).includes("host's own"), "no host text");
      assert.equal(await r.inner.getObject("/zoo"), undefined);
    });
  }

  it("answers before the ancestor guard, so the refusal reads nothing below the path", async () => {
    const r = rig({ mayCreate: onlyBob });
    await seed(r.inner, "/zoo/rex", { owner: "carol" });
    await assertProblem(await create(r, "/zoo"), 403, "forbidden");
    assert.equal(r.spy.calls.filter((c) => c === "foreignBelow").length, 0);
  });

  it("gives a hidden object the answer of a free path", async () => {
    for (const answer of [false, true]) {
      const withObj = rig({ mayCreate: () => answer });
      const empty = rig({ mayCreate: () => answer });
      await seed(withObj.inner, "/pets/fido", { owner: "carol", policy: HIDDEN });
      const free = await snapshot(await create(empty, "/pets/fido"));
      const got = await snapshot(await create(withObj, "/pets/fido"));
      if (answer) {
        assert.equal(free.status, 201);
        assert.equal(got.status, 404);
      } else {
        assert.equal(free.status, 403);
        assert.deepEqual(got, free);
      }
    }
  });

  it("limits a deploy at a new path under strict binding", async () => {
    const r = rig({ mayCreate: onlyBob, noAnchors: true });
    await assertProblem(await create(r, "/pets"), 403, "forbidden");
    await assertProblem(await deploy(r, "pets:feed", { as: "alice" }), 409, "object-binding");
    assert.equal((await create(r, "/pets", "bob")).status, 201);
    assert.equal((await deploy(r, "pets:feed", { as: "bob" })).status, 201);
  });
});

describe("mayCreate: a verb's write", () => {
  for (const binding of ["implicit", "strict"] as const) {
    for (const [name, objects] of [
      ["a sync store", undefined],
      ["an async store", asyncStore],
    ] as const) {
      it(`setAt and setAtIf at a free path are forbidden to the verb (${binding}, ${name})`, async () => {
        const { asked, mayCreate } = asking(onlyBob);
        const r = objectRig({ mayCreate, objectBinding: binding, ...(objects ? { objects } : {}) });
        await seed(r.inner, "/a", { policy: OPEN });
        r.use(async (o) => [
          await code(() => o.setAt?.("x", "k", json("1"))),
          await code(() => o.setAtIf?.("y", "k", json("1"), undefined)),
          await code(() => o.setAt?.("a", "k", json("1"))),
        ]);
        await putPublic(r, "a:v");
        assert.deepEqual((await run(r, "a:v")).out, ["forbidden", "forbidden", "ok"]);
        assert.equal(await r.inner.getObject("/x"), undefined);
        assert.equal(await r.inner.getObject("/y"), undefined);
        // The caller is judged, not the verb's owner: bob runs alice's verb and may create.
        assert.deepEqual((await run(r, "a:v", "bob")).out, ["ok", "ok", "ok"]);
        assert.deepEqual(asked, [
          ["alice", "/x"],
          ["alice", "/y"],
          ["bob", "/x"],
          ["bob", "/y"],
        ]);
      });
    }
  }

  it("a hidden object and a free path are forbidden alike", async () => {
    const r = objectRig({ mayCreate: onlyBob });
    await seed(r.inner, "/a", { policy: OPEN });
    await seed(r.inner, "/hid", { owner: "carol", policy: HIDDEN });
    r.use(async (o) => [
      await refusal(() => o.setAt?.("hid", "k", json("1"))),
      await refusal(() => o.setAt?.("free", "k", json("1"))),
    ]);
    await putVerb(r, "a:v");
    const [hid, free] = (await run(r, "a:v")).out as { code: string }[];
    assert.equal(free?.code, "forbidden");
    assert.deepEqual(hid, free);
  });

  it("a bound write that would create its object is the call's 403", async () => {
    const r = objectRig({ mayCreate: onlyBob });
    await seed(r.inner, "/a", { policy: OPEN });
    r.use(async (o) => {
      await o.set?.("n", json("2"));
      return "done";
    });
    await putPublic(r, "a:v");
    const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
    await assertProblem(res, 403, "forbidden");
    assert.equal(r.imports().length, 1, "the verb ran");
    assert.equal(await r.inner.getObject("/a/b"), undefined);
    assert.equal((await r.call("POST", "/a/b:v", { as: "bob", body: "x" })).status, 200);
  });

  // An HTTP verb's writes are held: asked at the call, and again when they are committed.
  const http = async (mayCreate: unknown, fn: (o: Obj) => unknown) => {
    const r = objectRig({ mayCreate, http: true });
    await seed(r.inner, "/a", { policy: OPEN });
    await seed(r.inner, "/hid", { owner: "carol", policy: HIDDEN });
    const codes: unknown[] = [];
    r.use(async (o) => {
      codes.push(await fn(o));
      return "done";
    });
    await putVerb(r, "a:v", { query: "http=true" });
    const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
    return { r, res, codes };
  };

  it("a held create is refused at the call, and a hidden object the same way", async () => {
    const { r, res, codes } = await http(onlyBob, async (o) => [
      await code(() => o.setAt?.("x", "k", json("1"))),
      await code(() => o.setAt?.("hid", "k", json("1"))),
    ]);
    assert.deepEqual(codes, [["forbidden", "forbidden"]]);
    assert.equal(res.status, 200, "a caught refusal does not end the call, at either path");
    assert.equal(await r.inner.getObject("/x"), undefined);
  });

  it("a held create is asked again at the commit", async () => {
    let n = 0;
    const { r, res, codes } = await http(
      () => ++n === 1,
      (o) => code(() => o.setAt?.("x", "k", json("1"))),
    );
    assert.deepEqual(codes, ["ok"]);
    assert.equal(n, 2);
    await assertProblem(res, 403, "forbidden");
    assert.equal(await r.inner.getObject("/x"), undefined);
  });

  it("gets a new frozen copy each time, so the host cannot change the caller", async () => {
    const claims: string[][] = [];
    const { res } = await http(
      (p: Principal) => {
        assert.ok(Object.isFrozen(p));
        claims.push([...p.claims.keys()]);
        (p.claims as Map<string, string>).set("team", "changed");
        return true;
      },
      (o) => code(() => o.setAt?.("x", "k", json("1"))),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(claims, [[], []], "asked at the call and at the commit, with nothing added");
  });

  it("the core's shared records are not asked about", async () => {
    const { asked, mayCreate } = asking(() => false);
    const r = objectRig({
      mayCreate,
      dataProperties: [{ pattern: "a", name: "c", scope: "shared", acl: { write: ["public"] } }],
    });
    await seed(r.inner, "/a", { policy: OPEN });
    r.use(async (o) => {
      await o.set?.("c", json("1"));
      return "done";
    });
    await putVerb(r, "a:v");
    assert.equal((await run(r, "a:v")).status, 200);
    assert.ok(await r.inner.getObject("/@shared/a"), "the shared record was made");
    assert.deepEqual(asked, []);
  });
});

describe("mayCreate: other ways to write", () => {
  const entry = (over = {}) =>
    act(
      "d/n:mk",
      async (c: Ctx) => {
        await c.objects.setAt("made", "k", 1);
        return enc("made");
      },
      { owner: "platform", policy: { execute: "public" }, produces: "text/plain", ...over },
    );

  it("a native verb's write is judged as its caller", async () => {
    const r = nrig([entry()], { mayCreate: onlyBob });
    await assertProblem(await post(r, "d/n:mk"), 403, "forbidden");
    assert.equal(await r.inner.getObject("/made"), undefined);
    assert.equal((await post(r, "d/n:mk", { as: "bob" })).status, 200);
    assert.ok(await r.inner.getObject("/made"));
  });

  it("a call through /mcp is judged as over HTTP", async () => {
    const r = nrig([entry()], { mayCreate: onlyBob, mcp: true });
    const call = async (as: string) => {
      const res = await r.core.fetch(
        new Request(`http://localhost${BASE}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-as": as },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "call_action", arguments: { route: "d/n:mk" } },
          }),
        }),
        {},
        null,
      );
      return ((await res.json()) as { result: { isError?: boolean; content: unknown } }).result;
    };
    const no = await call("alice");
    assert.equal(no.isError, true);
    assert.match(JSON.stringify(no.content), /forbidden/);
    assert.equal(await r.inner.getObject("/made"), undefined);
    assert.notEqual((await call("bob")).isError, true);
    assert.ok(await r.inner.getObject("/made"));
  });

  it("a verb that runs as its owner is judged as the owner, with the subject alone", async () => {
    const seen: unknown[] = [];
    const r = objectRig({
      runsAsOwner: true,
      mayCreate: (p: Principal) => {
        seen.push([p.sub, p.roles]);
        return p.sub === "bob";
      },
    });
    r.use((o) => code(() => o.setAt?.("x", "k", json("1"))));
    const as = { sub: "bob", roles: ["editor"] };
    assert.equal((await dep(r, as, "runs_as=owner&exec=public", "a:v")).status, 201);
    assert.equal((await run(r, "a:v", "alice")).out, "ok");
    assert.deepEqual(seen, [["bob", []]]);
    assert.equal((await r.inner.getObject("/x"))?.owner, "bob");
  });
});

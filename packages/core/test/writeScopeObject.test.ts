// Restact-Write-Scope at the `object` import (P l.1799-1835, O l.826-832): every function that writes or removes is
// bounded by the request's scope, the refusal is a catchable `forbidden` with a fixed detail, and it is decided before
// anything stored is read. Inside the scope a write behaves as with no field. Stub runner over a real core and
// memoryStore().
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deploy } from "./deploy.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { type Obj, objectRig, refusal, seed, text } from "./object.helpers.ts";
import { as, OPEN, PAIR, sRig } from "./setSubject.helpers.ts";
import {
  assertScopeRefused,
  HDR,
  SCOPE403,
  STATE_CALLS,
  scopeOf,
  watching,
} from "./writeScope.helpers.ts";

type Over = NonNullable<Parameters<typeof objectRig>[0]>;
const SEEDED = { n: "x" };
const OUT = scopeOf("other/x");
const IN = scopeOf("x/y");
const PUBLIC_EXEC = { execute: ["public"] };

// A rig with identity configured (so setSubject exists), an object x/y owned by bob and open to writes, and an action
// at the bound route x/y:v and one at the unbound route z:v, both bob's.
async function world(o: Over = {}) {
  const r = sRig(PAIR, o);
  await seed(r.inner, "/x/y", { owner: "bob", policy: OPEN, members: { ...SEEDED } });
  for (const route of ["x/y:v", "z:v"])
    await putRaw(r, route, { owner: "bob", policy: PUBLIC_EXEC });
  return r;
}
type R = Awaited<ReturnType<typeof world>>;

const go = (
  r: R,
  route: string,
  scope: string | null,
  who: string | null = as("bob"),
  method = "POST",
) =>
  r.call(method, `/${route}`, {
    ...(who === null ? {} : { as: who }),
    ...(method === "POST" ? { body: "x" } : {}),
    headers: scope === null ? {} : { [HDR]: scope },
  });
const membersAt = async (r: R, path = "/x/y") => (await r.inner.getObject(path))?.members;
const refused = (res: Response) => res.json() as Promise<{ code: string; message: string }>;

// [function, route, the call]. The bound functions act on x/y; the others name it.
const WRITERS: [string, string, (o: Obj) => unknown][] = [
  ["set", "x/y:v", (o) => o.set?.("n", text("z"))],
  ["setAt", "z:v", (o) => o.setAt?.("x/y", "n", text("z"))],
  ["setAtIf", "z:v", (o) => o.setAtIf?.("x/y", "n", text("z"), text("x"))],
  ["remove", "x/y:v", (o) => o.remove?.("n")],
  ["removeAt", "z:v", (o) => o.removeAt?.("x/y", "n")],
  ["setSubject", "x/y:v", (o) => o.setSubject?.("for")],
  ["setSubjectAt", "z:v", (o) => o.setSubjectAt?.("x/y", "for")],
];

describe("each writing function is bounded by the scope (P l.1799-1803, O l.826-832)", () => {
  for (const [name, route, call] of WRITERS) {
    it(`${name} outside the scope: the verb's call gets forbidden with the fixed detail and nothing changes`, async () => {
      const r = await world();
      r.use(async (o) => refusal(() => call(o)));
      const res = await go(r, route, OUT);
      assert.equal(res.status, 200);
      assert.deepEqual(await refused(res), { code: "forbidden", message: SCOPE403 });
      assert.deepEqual(await membersAt(r), SEEDED);
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
      assert.equal(
        res.headers.get(HDR),
        OUT,
        "the response carries the scope as applied (P l.1839)",
      );
    });

    it(`${name} outside the scope, let out of the verb: 403 forbidden with the fixed detail and the echo`, async () => {
      const r = await world();
      r.use(async (o) => {
        await call(o);
        return "done";
      });
      await assertScopeRefused(await go(r, route, OUT), OUT);
      assert.deepEqual(await membersAt(r), SEEDED);
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    });

    it(`${name} under the token none: refused`, async () => {
      const r = await world();
      r.use(async (o) => {
        await call(o);
        return "done";
      });
      await assertScopeRefused(await go(r, route, "none"), "none");
      assert.deepEqual(await membersAt(r), SEEDED);
    });

    it(`${name} inside the scope behaves as with no field (P l.1830-1833)`, async () => {
      const base = await world();
      base.use(async (o) => refusal(() => call(o)));
      const plain = await go(base, route, null);
      const r = await world();
      r.use(async (o) => refusal(() => call(o)));
      const res = await go(r, route, IN);
      assert.equal(res.status, plain.status);
      assert.deepEqual(await refused(res), await refused(plain));
      assert.deepEqual(await membersAt(r), await membersAt(base));
      assert.notDeepEqual(await membersAt(r), SEEDED, "the write took place");
      assert.equal(res.headers.get(HDR), IN);
    });
  }
});

describe("creation and the boundary of a member (P l.1799-1803)", () => {
  const setAtFree = (path: string) => (o: Obj) => refusal(() => o.setAt?.(path, "n", text("1")));

  it("a creation outside the scope is refused and the object stays absent; inside it is created", async () => {
    const r = await world();
    r.use(async (o) => setAtFree("free/1")(o));
    assert.deepEqual(await refused(await go(r, "z:v", OUT)), {
      code: "forbidden",
      message: SCOPE403,
    });
    assert.equal(await r.inner.getObject("/free/1"), undefined);
    assert.equal((await refused(await go(r, "z:v", scopeOf("free/1")))).code, "ok");
    assert.deepEqual(await membersAt(r, "/free/1"), { n: "1" });
  });

  it('the member "ws/1" holds ws/1 and ws/1/a and refuses ws/10 and ws', async () => {
    const r = await world();
    for (const p of ["/ws/1", "/ws/1/a", "/ws/10", "/ws"]) {
      await seed(r.inner, p, { owner: "bob", policy: OPEN, members: { n: 0 } });
    }
    let path = "";
    r.use(async (o) => refusal(() => o.setAt?.(path, "n", text("1"))));
    const verdicts: Record<string, string> = {};
    for (const p of ["ws/1", "ws/1/a", "ws/10", "ws"]) {
      path = p;
      const a = await refused(await go(r, "z:v", scopeOf("ws/1")));
      // a refusal carries the fixed detail, so the verdict is the code and the message together
      verdicts[p] = a.code === "forbidden" ? `forbidden:${a.message}` : a.code;
    }
    assert.deepEqual(verdicts, {
      "ws/1": "ok",
      "ws/1/a": "ok",
      "ws/10": `forbidden:${SCOPE403}`,
      ws: `forbidden:${SCOPE403}`,
    });
  });

  it("with two members the second admits what the first does not", async () => {
    const r = await world();
    await seed(r.inner, "/ws/10", { owner: "bob", policy: OPEN, members: { n: 0 } });
    r.use(async (o) => refusal(() => o.setAt?.("ws/10", "n", text("1"))));
    assert.equal((await refused(await go(r, "z:v", scopeOf("other/x", "ws/10")))).code, "ok");
    assert.deepEqual(await refused(await go(r, "z:v", scopeOf("other/x", "ws/1"))), {
      code: "forbidden",
      message: SCOPE403,
    });
  });

  it('the member "a%20b" holds setAt("a b") and refuses setAt("a%20b"): a verb path is never decoded (ADR 0035 section 4)', async () => {
    const r = await world();
    let path = "";
    r.use(async (o) => refusal(() => o.setAt?.(path, "n", text("1"))));
    // Both paths are writable with no field, so the refusal below is the scope's.
    for (const p of ["a b", "a%20b"]) {
      path = p;
      assert.equal((await refused(await go(r, "z:v", null))).code, "ok", p);
    }
    for (const k of ["/a b", "/a%20b"]) {
      const v = (await r.inner.getObject(k))?.version;
      assert.ok(v, `${k} was created`);
      await r.inner.deleteObject?.(k, v);
    }
    path = "a%20b";
    assert.deepEqual(await refused(await go(r, "z:v", scopeOf("a%20b"))), {
      code: "forbidden",
      message: SCOPE403,
    });
    assert.equal(await r.inner.getObject("/a%20b"), undefined);
    path = "a b";
    assert.equal((await refused(await go(r, "z:v", scopeOf("a%20b")))).code, "ok");
    assert.deepEqual(await membersAt(r, "/a b"), { n: "1" });
  });
});

describe("the answer does not depend on what is stored (P l.1827-1830)", () => {
  it("the caller's own object, another owner's, a private one, a public-write one and a free path answer alike", async () => {
    const r = await world();
    await seed(r.inner, "/t/own", { owner: "bob", policy: OPEN, members: { n: 0 } });
    await seed(r.inner, "/t/other", { owner: "alice", members: { n: 0 } });
    await seed(r.inner, "/t/private", {
      owner: "alice",
      policy: { read: ["owner"], write: ["owner"] },
      members: { n: 0 },
    });
    await seed(r.inner, "/t/open", { owner: "alice", policy: OPEN, members: { n: 0 } });
    let path = "";
    r.use(async (o) => refusal(() => o.setAt?.(path, "n", text("1"))));
    const answers: unknown[] = [];
    for (const p of ["t/own", "t/other", "t/private", "t/open", "t/free"]) {
      path = p;
      answers.push(await refused(await go(r, "z:v", OUT)));
    }
    for (const a of answers) assert.deepEqual(a, { code: "forbidden", message: SCOPE403 });
  });
});

describe("no stored state is read or written before the refusal (P l.1827-1830, O l.830-832)", () => {
  // [name, the call at a stored object or a free path]
  const CASES: [string, (o: Obj) => unknown][] = [
    ["setAt", (o) => o.setAt?.("x/y", "n", text("z"))],
    ["setAtIf", (o) => o.setAtIf?.("x/y", "n", text("z"), text("x"))],
    ["removeAt", (o) => o.removeAt?.("x/y", "n")],
    ["a creation by setAt", (o) => o.setAt?.("free/1", "n", text("z"))],
  ];
  for (const [name, call] of CASES) {
    it(`${name} makes no read or write of stored state`, async () => {
      const w = watching();
      const r = await world({ objects: w.wrap });
      let during: string[] = [];
      r.use(async (o) => {
        const from = w.log.length;
        const out = await refusal(() => call(o));
        during = w.log.slice(from);
        return out;
      });
      const res = await go(r, "z:v", OUT);
      assert.deepEqual(await refused(res), { code: "forbidden", message: SCOPE403 });
      assert.deepEqual(
        during.filter((c) => STATE_CALLS.test(c)),
        [],
      );
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    });
  }

  it("an out-of-scope setAtIf whose expected equals the stored value is forbidden, so it is no value oracle", async () => {
    const r = await world();
    for (const expected of [text("x"), text("nope"), undefined]) {
      r.use(async (o) => refusal(() => o.setAtIf?.("x/y", "n", text("z"), expected)));
      assert.deepEqual(await refused(await go(r, "z:v", OUT)), {
        code: "forbidden",
        message: SCOPE403,
      });
    }
    assert.deepEqual(await membersAt(r), SEEDED);
  });
});

describe("a shared name is bounded by the path of the object it is declared on (O l.831, ADR 0035 section 4)", () => {
  const ACL = { read: ["public"], write: ["public"] };
  const KEY = "/@shared/wssh/{id}";
  const DECL = [{ pattern: "wssh/{id}", name: "g", scope: "shared", acl: ACL }];
  const sharedWorld = async (o: Over = {}) => {
    const r = sRig(PAIR, { dataProperties: DECL, ...o });
    await seed(r.inner, "/wssh/1", { owner: "bob", policy: OPEN, members: { n: 0 } });
    await seed(r.inner, KEY, { owner: null, members: { g: 5 } });
    await putRaw(r, "wssh/1:v", { owner: "bob", policy: PUBLIC_EXEC });
    return r;
  };
  const calls: [string, (o: Obj) => unknown, unknown][] = [
    ["set g", (o) => o.set?.("g", text("9")), "9"],
    ["remove g", (o) => o.remove?.("g"), undefined],
  ];
  for (const [name, call, after] of calls) {
    it(`${name}: the member "wssh" admits it`, async () => {
      const r = await sharedWorld();
      r.use(async (o) => refusal(() => call(o)));
      const res = await r.call("POST", "/wssh/1:v", {
        as: as("bob"),
        body: "x",
        headers: { [HDR]: scopeOf("wssh") },
      });
      assert.equal((await refused(res)).code, "ok");
      assert.equal((await r.inner.getObject(KEY))?.members.g, after);
    });
    for (const scope of ["wssh/1", "wssh-x"]) {
      it(`${name}: the member "${scope}" refuses it and reads no shared record`, async () => {
        const w = watching();
        const r = await sharedWorld({ objects: w.wrap });
        let during: string[] = [];
        r.use(async (o) => {
          const from = w.log.length;
          const out = await refusal(() => call(o));
          during = w.log.slice(from);
          return out;
        });
        const res = await r.call("POST", "/wssh/1:v", {
          as: as("bob"),
          body: "x",
          headers: { [HDR]: scopeOf(scope) },
        });
        assert.deepEqual(await refused(res), { code: "forbidden", message: SCOPE403 });
        assert.equal((await r.inner.getObject(KEY))?.members.g, 5);
        assert.deepEqual(
          during.filter((c) => c.includes("@shared")),
          [],
        );
      });
    }
  }

  it("a property declared on a top-level pattern is refused under any member that can be written", async () => {
    // R2: a member cannot hold a brace, so no member equals or contains the target "/{id}".
    const r = sRig(PAIR, {
      dataProperties: [{ pattern: "{id}", name: "g", scope: "shared", acl: ACL }],
    });
    await seed(r.inner, "/p1", { owner: "bob", policy: OPEN, members: { n: 0 } });
    await putRaw(r, "p1:v", { owner: "bob", policy: PUBLIC_EXEC });
    r.use(async (o) => refusal(() => o.set?.("g", text("9"))));
    for (const scope of ["p1", "wssh", "x"]) {
      const res = await r.call("POST", "/p1:v", {
        as: as("bob"),
        body: "x",
        headers: { [HDR]: scopeOf(scope) },
      });
      assert.equal((await refused(res)).message, SCOPE403, scope);
    }
    assert.equal(await r.inner.getObject("/@shared/{id}"), undefined, "nothing was written");
  });
});

describe("the order of the other checks is unchanged (ADR 0035 section 4)", () => {
  it("a function's write under a scope is forbidden-side-effect, whatever the scope (pin)", async () => {
    const r = await world();
    await putRaw(r, "x/y:f", {
      owner: "bob",
      policy: PUBLIC_EXEC,
      declarations: { kind: "function" },
    });
    r.use(async (o) => refusal(() => o.set?.("n", text("z"))));
    for (const scope of [OUT, IN, "none"]) {
      const res = await go(r, "x/y:f", scope, as("bob"), "GET");
      assert.equal((await refused(res)).code, "forbidden-side-effect", scope);
    }
    assert.equal(r.imports().length, 3, "the verb ran each time (the intercept fired)");
  });

  it("the anonymous principal on an authenticated host stays unauthorized, outside the scope too (pin)", async () => {
    const r = await world();
    r.use(async (o) => refusal(() => o.setAt?.("x/y", "n", text("z"))));
    const res = await go(r, "z:v", OUT, null);
    assert.equal((await refused(res)).code, "unauthorized");
  });

  it("a withheld grant keeps its own detail, not the scope's (pin)", async () => {
    const r = await world();
    await putRaw(r, "z:d", {
      owner: "bob",
      policy: PUBLIC_EXEC,
      declarations: { kind: "action", grants: { object: "deny" } },
    });
    r.use(async (o) => refusal(() => o.setAt?.("x/y", "n", text("z"))));
    const plain = await refused(await go(r, "z:d", null));
    const scoped = await refused(await go(r, "z:d", OUT));
    assert.equal(plain.code, "forbidden");
    assert.deepEqual(scoped, plain);
    assert.notEqual(scoped.message, SCOPE403);
    assert.equal(r.imports().length, 2, "the verb ran twice (the intercept fired)");
  });
});

describe("an HTTP verb's writes are checked at the call (ADR 0035 section 4)", () => {
  type Res = { setStatus(n: number): unknown };
  const res = (c: { opts: { imports?: unknown } }) =>
    (c.opts.imports as { response: Res }).response;
  async function rigged() {
    const r = objectRig({ http: true });
    await seed(r.inner, "/a/b", { members: { n: 1 } });
    const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
    assert.equal(d.status, 201, await d.clone().text());
    return r;
  }
  const post = (r: Awaited<ReturnType<typeof rigged>>, scope: string) =>
    r.call("POST", "/a/b:h", { as: "alice", body: "x", headers: { [HDR]: scope } });
  const mem = async (r: Awaited<ReturnType<typeof rigged>>) =>
    (await r.inner.getObject("/a/b"))?.members;
  const puts = (r: { spy: { calls: string[] } }) =>
    r.spy.calls.filter((c) => c === "putObject").length;

  it("an outside setAt is refused at the call and commits nothing", async () => {
    const r = await rigged();
    r.use(async (o) => refusal(() => o.setAt?.("/a/b", "m", text("x"))));
    r.spy.calls.length = 0;
    const out = await post(r, scopeOf("other/x"));
    assert.deepEqual(await refused(out), { code: "forbidden", message: SCOPE403 });
    assert.deepEqual(await mem(r), { n: 1 });
    assert.equal(puts(r), 0);
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("an inside setAt is held and committed once", async () => {
    const r = await rigged();
    r.use(async (o) => o.setAt?.("/a/b", "m", text("x")));
    r.spy.calls.length = 0;
    const out = await post(r, scopeOf("a/b"));
    assert.equal(out.status, 200);
    assert.equal(out.headers.get(HDR), scopeOf("a/b"));
    assert.deepEqual(await mem(r), { n: 1, m: "x" });
    assert.equal(puts(r), 1);
  });

  it("an inside write with a status of 400 or more still commits nothing, and the answer carries the scope", async () => {
    const r = await rigged();
    r.use(async (o, c) => {
      await o.setAt?.("/a/b", "m", text("x"));
      res(c).setStatus(409);
      return "no";
    });
    const out = await post(r, scopeOf("a/b"));
    assert.equal(out.status, 409);
    assert.equal(out.headers.get(HDR), scopeOf("a/b"));
    assert.deepEqual(await mem(r), { n: 1 });
  });
});

describe("one scope for the whole call tree (P l.1799-1803, ADR 0035 section 3)", () => {
  async function tree() {
    const r = objectRig();
    await seed(r.inner, "/x/y", { owner: "bob", policy: OPEN, members: { ...SEEDED } });
    const edge = { callGraph: [{ verb: "c/leaf:v", kind: "action" }] };
    await putRaw(r, "c/top:v", {
      owner: "alice",
      policy: PUBLIC_EXEC,
      src: "top",
      declarations: { kind: "action", ...edge },
    });
    await putRaw(r, "c/leaf:v", { owner: "alice", policy: PUBLIC_EXEC, src: "leaf" });
    r.use(async (o, c) => {
      if (c.source === "leaf") return refusal(() => o.setAt?.("x/y", "n", text("z")));
      const compose = (
        c.opts.imports as { compose: { invoke: (...a: unknown[]) => Promise<Uint8Array> } }
      ).compose;
      // The third argument carries the deadline only; a verb that adds a scope of its own gains nothing.
      const out = await compose.invoke("c/leaf:v", new Uint8Array(), {
        remainingMs: 5000,
        writeScope: ["x/y"],
        scope: IN,
      });
      return JSON.parse(new TextDecoder().decode(out));
    });
    return r;
  }
  const call = (r: Awaited<ReturnType<typeof tree>>, scope: string) =>
    r.call("POST", "/c/top:v", { as: as("bob"), body: "x", headers: { [HDR]: scope } });

  it("a leaf of another owner's composer writes outside the scope: refused", async () => {
    const r = await tree();
    const out = await call(r, OUT);
    assert.deepEqual(await refused(out), { code: "forbidden", message: SCOPE403 });
    assert.deepEqual((await r.inner.getObject("/x/y"))?.members, SEEDED);
    assert.equal(r.imports().length, 2, "both frames ran (the intercept fired)");
  });

  it("the same leaf writes inside the scope: written", async () => {
    const r = await tree();
    const out = await call(r, IN);
    assert.equal((await refused(out)).code, "ok");
    assert.deepEqual((await r.inner.getObject("/x/y"))?.members, { n: "z" });
  });
});

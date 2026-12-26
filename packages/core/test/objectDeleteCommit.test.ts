// #703: the commit of a held delete (a fresh decision, then the store's conditional delete), its place in an HTTP frame,
// composed frames, a secrets mount, and what a hook's claim does once a delete may have landed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putFn, verbProblem } from "./invoke.helpers.ts";
import { type Ctx, fn, unavailableAct } from "./native.helpers.ts";
import { composeFrom, dec, stored as storedVerb } from "./nativeCompose.helpers.ts";
import {
  type Fn,
  fail,
  IN_PROCESS,
  json,
  type ORig,
  objectRig,
  refusal,
  run,
  seed,
} from "./object.helpers.ts";
import {
  code,
  count,
  del,
  delAt,
  drop,
  exists,
  HIDDEN,
  losingDelete,
  members,
  OPEN,
  replace,
  SHOWN,
} from "./objectDelete.helpers.ts";
import { backendOf, MOUNTS, OWNER_ONLY, REF } from "./secrets.helpers.ts";
import { type PRig, PUBLIC, pipeRig, ready, send, stored } from "./webhookPipeline.helpers.ts";

const mine = { owner: "alice", members: { n: 1 } };

describe("the commit decides again on a fresh read", () => {
  for (const [what, change, status, want] of [
    ["delete authority taken", SHOWN, 403, "forbidden"],
    ["the object hidden", HIDDEN, 404, "not-found"],
  ] as const) {
    it(`${what} during the verb: ${status}, the output dropped, the object left`, async () => {
      const r = objectRig();
      await seed(r.inner, "/a/b", { owner: "carol", policy: OPEN });
      r.use(async (o) => {
        const c = await del(o);
        const s = await r.inner.getObject("/a/b");
        if (s) await r.inner.putObject?.("/a/b", { ...s, policy: change }, s.version);
        return `secret-${c}`;
      });
      await put(r, "a/b:v", { query: "exec=public" });
      const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
      assert.ok(!(await res.clone().text()).includes("secret-"));
      await verbProblem(res, status, want);
      assert.equal(await exists(r, "/a/b"), true);
    });
  }

  it("an object already gone at the commit is no refusal", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", mine);
    r.use(async (o) => {
      const c = await del(o);
      drop(r.inner, "/a/b");
      return c;
    });
    await put(r, "a/b:v");
    const res = await run(r, "a/b:v");
    assert.deepEqual([res.status, res.out], [200, "ok"]);
  });

  it("an object replaced by one the caller may still delete is deleted", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", mine);
    r.use(async (o) => {
      const c = await del(o);
      replace(r.inner, "/a/b", { members: { other: 1 } });
      return c;
    });
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v")).out, "ok");
    assert.equal(await exists(r, "/a/b"), false);
  });
});

// The store's writes in the order they land.
const logged =
  (log: string[]) =>
  (i: ObjectStore): ObjectStore => ({
    ...i,
    putObject: (p, n, v) => {
      log.push(`put ${p}`);
      return i.putObject?.(p, n, v) ?? false;
    },
    deleteObject: (p, v) => {
      log.push(`delete ${p}`);
      return i.deleteObject?.(p, v) ?? false;
    },
  });

const httpVerb = async (r: ORig, route: string) => {
  const d = await deploy(r, route, { as: "alice", query: "http=true" });
  assert.equal(d.status, 201, await d.clone().text());
};
const status = (n: number) => (c: { opts: { imports?: unknown } }) =>
  (c.opts.imports as { response: { setStatus(n: number): void } }).response.setStatus(n);

describe("in an HTTP frame a delete of another path is held with the other writes", () => {
  for (const st of [200, 201, 400, 500]) {
    it(`status ${st}: the delete ${st < 400 ? "commits" : "is dropped"}`, async () => {
      const r = objectRig({ http: true });
      await seed(r.inner, "/x/y", mine);
      await seed(r.inner, "/a/b", mine);
      let seenInVerb: unknown;
      r.use(async (o, c) => {
        const codes = [await delAt(o, "x/y"), await del(o)];
        seenInVerb = [
          codes,
          await exists(r, "/x/y"),
          await exists(r, "/a/b"),
          o.getAt?.("x/y", "n"),
        ];
        status(st)(c);
        return "x";
      });
      await httpVerb(r, "a/b:h");
      const res = await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
      assert.equal(res.status, st);
      assert.deepEqual(seenInVerb, [["ok", "ok"], true, true, undefined]);
      assert.equal(await exists(r, "/x/y"), st >= 400);
      assert.equal(await exists(r, "/a/b"), st >= 400);
    });
  }

  it("held paths commit in the order the verb first wrote them", async () => {
    const log: string[] = [];
    const r = objectRig({ http: true, objects: logged(log) });
    for (const p of ["/x/1", "/x/2", "/x/3"]) await seed(r.inner, p, mine);
    let codes: unknown;
    r.use(async (o) => {
      codes = [
        (await refusal(() => o.setAt?.("x/1", "n", json("2")))).code,
        await delAt(o, "x/2"),
        (await refusal(() => o.setAt?.("x/3", "n", json("2")))).code,
      ];
      return "x";
    });
    await httpVerb(r, "z:h");
    log.length = 0;
    await r.call("POST", "/z:h", { as: "alice", body: "x" });
    assert.deepEqual(codes, ["ok", "ok", "ok"]);
    assert.deepEqual(log, ["put /x/1", "delete /x/2", "put /x/3"]);
  });

  it("set then delete of a held free path stores and deletes nothing", async () => {
    const r = objectRig({ http: true });
    let codes: unknown;
    r.use(async (o) => {
      codes = [(await refusal(() => o.setAt?.("x/y", "n", json("1")))).code, await delAt(o, "x/y")];
      await seed(r.inner, "/x/y", { owner: "carol", members: { theirs: 1 } });
      return "x";
    });
    await httpVerb(r, "z:h");
    r.spy.calls.length = 0;
    const res = await r.call("POST", "/z:h", { as: "alice", body: "x" });
    assert.equal(res.status, 200);
    assert.deepEqual(codes, ["ok", "ok"]);
    assert.equal(count(r, "putObject") + count(r, "deleteObject"), 0);
    assert.deepEqual(await members(r, "/x/y"), { theirs: 1 });
  });

  it("a refusal at the commit drops the output and the later held writes", async () => {
    const r = objectRig({ http: true });
    await seed(r.inner, "/x/1", { owner: "alice", policy: OPEN });
    await seed(r.inner, "/x/2", mine);
    r.use(async (o) => {
      const codes = [
        await delAt(o, "x/1"),
        (await refusal(() => o.setAt?.("x/2", "n", json("9")))).code,
      ];
      replace(r.inner, "/x/1", { owner: "carol", policy: SHOWN });
      return `secret-${codes}`;
    });
    await httpVerb(r, "z:h");
    const res = await r.call("POST", "/z:h", { as: "alice", body: "x" });
    assert.ok(!(await res.clone().text()).includes("secret-"));
    await assertProblem(res, 403, "forbidden");
    assert.equal(await exists(r, "/x/1"), true);
    assert.deepEqual(await members(r, "/x/2"), { n: 1 });
  });

  it("deletes count inside the 64 held paths, with the writes", async () => {
    const r = objectRig({ http: true });
    for (let i = 0; i < 33; i++) await seed(r.inner, `/d/${i}`, mine);
    let codes: string[] = [];
    let said: unknown;
    r.use(async (o) => {
      codes = [];
      for (let i = 0; i < 32; i++)
        codes.push((await refusal(() => o.setAt?.(`s/${i}`, "n", json("1")))).code);
      for (let i = 0; i < 33; i++) codes.push(await delAt(o, `d/${i}`));
      said = await refusal(() => o.deleteAt?.("d/32"));
      return "x";
    });
    await httpVerb(r, "z:h");
    const res = await r.call("POST", "/z:h", { as: "alice", body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(codes, [...Array(64).fill("ok"), "object-too-large"]);
    assert.deepEqual(said, {
      code: "object-too-large",
      message: "the call holds writes to as many objects as it may",
    });
    assert.equal(await exists(r, "/d/31"), false);
    assert.equal(await exists(r, "/d/32"), true);
  });
});

describe("a composed child is its own frame", () => {
  // The verb's source picks the program: the deployed `src` is the key.
  type Invoke = (route: string, input: Uint8Array, call: { remainingMs: number }) => unknown;
  const compose = async (c: { opts: { imports?: unknown } }, route: string) => {
    const i = c.opts.imports as { compose: { invoke: Invoke } };
    await i.compose.invoke(route, new Uint8Array(), { remainingMs: 1000 });
  };
  const programs = (r: ORig, table: Record<string, Fn>) =>
    r.use((o, c) => (table[c.source] as Fn)(o, c));
  const calls = (route: string) => `calls=${encodeURIComponent(route)}`;

  for (const [what, route, path] of [
    ["the parent's bound object", "c:v", "a/b"],
    ["a third object", "c:v", "x/y"],
    ["its own bound object", "k/l:v", "k/l"],
  ] as const) {
    it(`a child deletes ${what}; the parent then reads it as absent, even when the parent fails after`, async () => {
      const r = objectRig();
      await seed(r.inner, `/${path}`, mine);
      let seenByParent: unknown;
      let childCode: unknown;
      programs(r, {
        child: async (o) => {
          childCode = path === "k/l" ? await del(o) : await delAt(o, path);
          return "c";
        },
        parent: async (o, c) => {
          await compose(c, route);
          seenByParent = o.getAt?.(path, "n");
          return fail("invalid-input", "after");
        },
      });
      await put(r, route, { src: "child" });
      await put(r, "a/b:v", { src: "parent", query: calls(route) });
      const res = await run(r, "a/b:v");
      assert.equal(childCode, "ok");
      assert.equal(seenByParent, undefined);
      assert.ok(res.status >= 400);
      assert.equal(await exists(r, `/${path}`), false, "the child's commit stands");
    });
  }

  it("the parent's held delete is unseen by the child", async () => {
    const r = objectRig();
    await seed(r.inner, "/a/b", mine);
    let childSaw: unknown;
    let codes: unknown;
    programs(r, {
      child: (o) => {
        childSaw = o.getAt?.("a/b", "n");
        return "c";
      },
      parent: async (o, c) => {
        codes = await del(o);
        await compose(c, "c:v");
        return "p";
      },
    });
    await put(r, "c:v", { src: "child" });
    await put(r, "a/b:v", { src: "parent", query: calls("c:v") });
    const res = await run(r, "a/b:v");
    assert.deepEqual([res.status, codes], [200, "ok"]);
    assert.deepEqual(childSaw, json("1"));
    assert.equal(await exists(r, "/a/b"), false);
  });

  it("a function parent cannot reach it: its child is a function frame", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/y", mine);
    let childCode: unknown;
    programs(r, {
      child: async (o) => {
        childCode = await delAt(o, "x/y");
        return "c";
      },
      parent: async (_o, c) => {
        await compose(c, "c:f");
        return "p";
      },
    });
    await putFn(r, "c:f", { src: "child" });
    await putFn(r, "a/b:f", { src: "parent", query: calls("c:f") });
    const res = await run(r, "a/b:f", "alice", "GET");
    assert.equal(res.status, 200);
    assert.equal(childCode, "forbidden-side-effect");
    assert.equal(await exists(r, "/x/y"), true);
  });
});

describe("at a secrets mount the backend value goes first, then the object", () => {
  const rigAt = (o: { fail?: boolean; flags?: typeof IN_PROCESS } = {}) => {
    const order: string[] = [];
    const b = backendOf({ failDelete: o.fail === true }, order);
    const r = objectRig({
      secrets: { mounts: MOUNTS, backend: b },
      ...(o.flags ? { flags: o.flags } : {}),
      objects: logged(order),
    });
    return { r, b, order };
  };
  const plant = async (r: ORig, order: string[]) => {
    await seed(r.inner, REF, { owner: "alice", policy: OWNER_ONLY, members: { version: "v1" } });
    order.length = 0;
  };

  it("deleteAt removes the value and then the object, at the call", async () => {
    const { r, b, order } = rigAt();
    await plant(r, order);
    let there: unknown;
    r.use(async (o) => {
      const c = await delAt(o, "vault/db");
      there = await exists(r, REF);
      return c;
    });
    await put(r, "z:v");
    assert.equal((await run(r, "z:v")).out, "ok");
    assert.equal(there, false);
    assert.deepEqual(order, ["backend.delete", `delete ${REF}`]);
    assert.deepEqual(
      b.ops.map((x) => [x.op, x.path, x.version]),
      [["delete", REF, "v1"]],
    );
  });

  it("a backend failure is unavailable and the object is left", async () => {
    const { r, b, order } = rigAt({ fail: true });
    await plant(r, order);
    r.use((o) => delAt(o, "vault/db"));
    await put(r, "z:v");
    assert.equal((await run(r, "z:v")).out, "unavailable");
    assert.equal(b.ops.length, 1, "the backend was asked");
    assert.equal(await exists(r, REF), true);
    assert.deepEqual(order, ["backend.delete"]);
  });

  it("a caller without delete reaches no backend", async () => {
    const { r, b, order } = rigAt();
    await plant(r, order);
    r.use((o) => delAt(o, "vault/db"));
    await put(r, "z:v", { query: "exec=public" });
    assert.equal((await run(r, "z:v", "bob")).out, "not-found");
    assert.equal(b.ops.length, 0);
    assert.equal(await exists(r, REF), true);
  });

  for (const end of ["returns", "traps"] as const) {
    it(`on a runner without asyncImports the delete is held, and ${end === "returns" ? "commits" : "is dropped"} when the verb ${end}`, async () => {
      const { r, b, order } = rigAt({ flags: IN_PROCESS });
      await plant(r, order);
      let mid: unknown;
      r.use((o) => {
        let c = "ok";
        const got = o.deleteAt?.("vault/db");
        if (got !== undefined) c = "returned a value";
        mid = [c, r.inner.getObject(REF) !== undefined, b.ops.length];
        return end === "returns" ? "done" : fail("script-runtime", "boom", true);
      });
      await put(r, "z:v");
      const res = await run(r, "z:v");
      assert.deepEqual(mid, ["ok", true, 0]);
      assert.equal(res.status === 200, end === "returns");
      assert.equal(await exists(r, REF), end === "traps");
      assert.equal(b.ops.length, end === "returns" ? 1 : 0);
    });
  }
});

describe("a mount object that moved between the decision and the backend delete", () => {
  it("is decided again: the value goes, and only the current version is deleted", async () => {
    const b = backendOf();
    let moved = 0;
    const versions: string[] = [];
    const r = objectRig({
      secrets: { mounts: MOUNTS, backend: b },
      objects: (i) => ({
        ...i,
        getObject: (p) => {
          if (p === REF && moved++ === 0) replace(i, REF, { members: { version: "v2" } });
          return i.getObject(p);
        },
        deleteObject: (p, v) => {
          versions.push(v);
          return i.deleteObject?.(p, v) ?? false;
        },
      }),
    });
    await seed(r.inner, REF, { owner: "alice", policy: OWNER_ONLY, members: { version: "v1" } });
    const before = (await r.inner.getObject(REF))?.version;
    r.use((o) => delAt(o, "vault/db"));
    await put(r, "z:v");
    assert.equal((await run(r, "z:v")).out, "ok");
    assert.ok(moved >= 1, "the intercept fired");
    assert.equal(versions.length, 1);
    assert.notEqual(versions[0], before);
    assert.deepEqual(
      b.ops.map((x) => [x.op, x.version]),
      [["delete", "v2"]],
    );
  });
});

// The value is gone from the backend even when the object's own delete then loses every race.
describe("a secrets backend delete counts as a write", () => {
  it('a parent that then passes up ctx.unavailable(5) says nothing about "nothing was written" and sends no Retry-After', async () => {
    const b = backendOf();
    let lost = 0;
    const r = objectRig({
      secrets: { mounts: MOUNTS, backend: b },
      nativeVerbs: [fn("q:f", (c: Ctx) => Promise.reject(c.unavailable(5)))],
      objects: losingDelete(3, () => lost++),
    });
    await seed(r.inner, "/a/b", mine);
    await seed(r.inner, REF, { owner: "alice", policy: OWNER_ONLY, members: { version: "v1" } });
    let code: unknown;
    r.use(async (o, c) => {
      code = await delAt(o, "vault/db");
      return dec(await composeFrom(c, "q:f"));
    });
    await storedVerb(r, "a/b:up", "action", "x", [["q:f", "function"]]);
    const res = await r.call("POST", "/a/b:up", { as: "alice", body: "x" });
    assert.equal(code, "conflict");
    assert.equal(lost, 3);
    assert.equal(b.ops[0]?.op, "delete", "the backend value was removed");
    const body = await verbProblem(res, 503, "unavailable", ":up");
    assert.equal(body.detail, unavailableAct());
    assert.equal(res.headers.get("retry-after"), null);
  });
});

describe("a held delete and the frame's bounds", () => {
  it("a refusal that ends the frame drops the held delete, so the object reads again", async () => {
    const r = objectRig({
      http: true,
      dataProperties: [{ pattern: "x/z", name: "n", final: true }],
    });
    await seed(r.inner, "/x/y", mine);
    await seed(r.inner, "/x/z", mine);
    let got: unknown[] = [];
    r.use(async (o) => {
      const gone = [await delAt(o, "x/y"), (await o.getAt?.("x/y", "n")) === undefined];
      const last = await refusal(() => o.setAt?.("x/z", "n", { tag: "json", val: "2" }));
      got = [...gone, last.code, (await o.getAt?.("x/y", "n")) === undefined];
      return "x";
    });
    await httpVerb(r, "z:h");
    assert.equal((await r.call("POST", "/z:h", { as: "alice", body: "x" })).status, 409);
    assert.deepEqual(got, ["ok", true, "property-final", false]);
    assert.equal(await exists(r, "/x/y"), true);
  });

  it("drops the object's held sets from the HTTP frame's budget", async () => {
    // One entry of 1 + 60 + 32 bytes fits in 100; two do not.
    const r = objectRig({ http: true, maxObjectBytes: 100 });
    const v = { tag: "text", val: "x".repeat(60) } as const;
    let codes: unknown;
    r.use(async (o) => {
      const set = async (p: string) => (await refusal(() => o.setAt?.(p, "v", v))).code;
      codes = [await set("h/a"), await set("h/b"), await delAt(o, "h/a"), await set("h/b")];
      return "x";
    });
    await httpVerb(r, "z:h");
    const res = await r.call("POST", "/z:h", { as: "alice", body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(codes, ["ok", "object-too-large", "ok", "ok"]);
    assert.equal(await exists(r, "/h/b"), true);
  });

  it("a held delete of a child that returns after the tree's deadline deletes nothing", async () => {
    const r = objectRig();
    await seed(r.inner, "/c/d", mine);
    let childCode: unknown;
    let seenByParent: string | undefined;
    r.use(async (o, c) => {
      if (c.source === "child") {
        childCode = await del(o);
        await new Promise((done) => setTimeout(done, c.opts.deadlineMs + 20));
        return "c";
      }
      try {
        await composeFrom(c, "c/d:v");
      } catch (e) {
        seenByParent = code(e);
      }
      return "p";
    });
    await put(r, "c/d:v", { src: "child" });
    await put(r, "a/b:v", { src: "parent", query: "calls=c%2Fd%3Av" });
    await run(r, "a/b:v");
    assert.equal(childCode, "ok");
    assert.equal(seenByParent, "timeout");
    assert.equal(await exists(r, "/c/d"), true);
  });
});

describe("a composed child's delete is in the tree's write count", () => {
  it("a later native refusal through the parent sends no Retry-After", async () => {
    const r = objectRig({
      nativeVerbs: [fn("q:f", (c: Ctx) => Promise.reject(c.unavailable(5)))],
    });
    await seed(r.inner, "/a/b", mine);
    await seed(r.inner, "/x/y", mine);
    let childCode: unknown;
    r.use(async (o, c) => {
      if (c.source === "child") {
        childCode = await delAt(o, "x/y");
        return "c";
      }
      await composeFrom(c, "a/b:w");
      return dec(await composeFrom(c, "q:f"));
    });
    await storedVerb(r, "a/b:w", "action", "child");
    await storedVerb(r, "a/b:up", "action", "parent", [
      ["a/b:w", "action"],
      ["q:f", "function"],
    ]);
    const res = await r.call("POST", "/a/b:up", { as: "alice", body: "x" });
    assert.equal(childCode, "ok");
    assert.equal(await exists(r, "/x/y"), false);
    const body = await verbProblem(res, 503, "unavailable", ":up");
    assert.equal(body.detail, unavailableAct());
    assert.equal(res.headers.get("retry-after"), null);
  });
});

describe("a hook's claim once a delete may have landed", () => {
  const T = () => Math.floor(Date.now() / 1000);
  const settled = async (r: PRig) => {
    await r.rec.until(() => r.rec.accepts.length + r.rec.releases.length >= 1, 1500, "the finish");
    return { accepts: r.rec.accepts.length, releases: r.rec.releases.length };
  };
  const setup = async (over: (i: ObjectStore) => ObjectStore) => {
    let tries = 0;
    const r = pipeRig({
      configured: false,
      objects: (i) => {
        const w = over(i);
        return {
          ...w,
          deleteObject: (p, v) => {
            tries++;
            return w.deleteObject?.(p, v) ?? false;
          },
        };
      },
    });
    // The hook is anonymous, so the objects it deletes admit everyone.
    await ready(r, { policy: { ...PUBLIC, delete: ["public"] } });
    await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
    return { r, tries: () => tries };
  };
  it("a delete that only lost on a version conflict: released", async () => {
    const { r, tries } = await setup((i) => ({ ...i, deleteObject: () => false }));
    r.run((o) => {
      o.deleteAt?.("x/y");
    });
    const first = await send(r);
    assert.equal(first.status, 409, await first.clone().text());
    assert.equal(tries(), 3);
    assert.deepEqual(await settled(r), { accepts: 0, releases: 1 });
  });

  it("a delete that landed and a later one lost: accepted", async () => {
    const { r } = await setup((i) => ({
      ...i,
      deleteObject: (p, v) => (p === "/x/y" ? false : (i.deleteObject?.(p, v) ?? false)),
    }));
    r.run((o) => {
      o.delete?.();
      o.deleteAt?.("x/y");
    });
    const t = T();
    const first = await send(r, { t });
    assert.equal(first.status, 409, await first.clone().text());
    assert.equal(await stored(r, "/a/b"), undefined, "the bound delete is in the store");
    assert.deepEqual(await settled(r), { accepts: 1, releases: 0 });
    assert.equal((await send(r, { t })).headers.get("restact-webhook-replay"), "1");
  });

  it("a secrets value removed, though the object's delete lost every race: accepted", async () => {
    const { r, tries } = await setup((i) => ({ ...i, deleteObject: () => false }));
    await seed(r.inner, "/vault/tmp", {
      owner: "alice",
      policy: { ...PUBLIC, delete: ["public"] },
      members: { version: "v1" },
    });
    r.run((o) => {
      o.deleteAt?.("vault/tmp");
    });
    const first = await send(r);
    assert.equal(first.status, 409, await first.clone().text());
    assert.equal(tries(), 3);
    assert.ok(
      r.b.ops.some((x) => x.op === "delete" && x.path === "/vault/tmp"),
      "the backend value was removed",
    );
    assert.deepEqual(await settled(r), { accepts: 1, releases: 0 });
  });

  it("a store that throws on the delete: it may have landed, so accepted", async () => {
    const { r, tries } = await setup((i) => ({
      ...i,
      deleteObject: () => {
        throw new Error("store down");
      },
    }));
    r.run((o) => {
      o.delete?.();
    });
    const first = await send(r);
    assert.ok(first.status >= 500, `status ${first.status}`);
    assert.equal(tries(), 1);
    assert.deepEqual(await settled(r), { accepts: 1, releases: 0 });
  });
});

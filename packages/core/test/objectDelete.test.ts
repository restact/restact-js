// #703: the `object` import's `delete` and `deleteAt`. A delete of the bound object is held until the verb returns, one
// of another path commits at the call, and the refusals come in one order, telling a non-reader what a free path would.
// Stub runner over a real core and `memoryStore()`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SCOPE_DETAIL } from "../src/writeScope.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putFn, putPublic, putRaw, verbProblem } from "./invoke.helpers.ts";
import {
  fail,
  IN_PROCESS,
  json,
  NONE,
  type Obj,
  objectRig,
  readOnly,
  refusal,
  run,
  seed,
} from "./object.helpers.ts";
import {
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
  STORES,
  seen,
} from "./objectDelete.helpers.ts";
import { backendOf, MOUNTS, OWNER_ONLY, REF } from "./secrets.helpers.ts";

type F = "delete" | "deleteAt";
const BOTH: F[] = ["delete", "deleteAt"];
// `delete` acts on the bound object (x/y:v); `deleteAt` names x/y from z:v.
const route = (f: F) => (f === "delete" ? "x/y:v" : "z:v");
const call = (o: Obj, f: F) => (f === "delete" ? del(o) : delAt(o, "x/y"));
const mine = { owner: "alice", members: { n: 1 } };

for (const [store, wrap] of STORES) {
  describe(`delete and deleteAt remove the object (${store})`, () => {
    it("delete is held until the verb returns, and returns nothing", async () => {
      const r = objectRig({ objects: wrap });
      await seed(r.inner, "/x/y", mine);
      let mid: unknown;
      let got: unknown;
      r.use(async (o) => {
        got = await o.delete?.();
        mid = await members(r, "/x/y");
        return "done";
      });
      await put(r, "x/y:v");
      r.spy.calls.length = 0;
      const res = await run(r, "x/y:v");
      assert.deepEqual([res.status, res.out], [200, "done"]);
      assert.equal(got, undefined);
      assert.deepEqual(mid, { n: 1 }, "stored until the return");
      assert.equal(await exists(r, "/x/y"), false);
      assert.equal(count(r, "deleteObject"), 1);
      assert.equal(count(r, "putObject"), 0);
    });

    it("deleteAt of another path deletes at the call", async () => {
      const r = objectRig({ objects: wrap });
      await seed(r.inner, "/x/y", mine);
      let there: unknown;
      r.use(async (o) => {
        const c = await delAt(o, "/x/y");
        there = await exists(r, "/x/y");
        return c;
      });
      await put(r, "z:v");
      const res = await run(r, "z:v");
      assert.deepEqual([res.status, res.out], [200, "ok"]);
      assert.equal(there, false);
    });

    it("deleteAt of the bound path, with or without /, is delete()", async () => {
      for (const at of ["a/b", "/a/b"]) {
        const r = objectRig({ objects: wrap });
        await seed(r.inner, "/a/b", mine);
        let mid: unknown;
        r.use(async (o) => {
          const c = await delAt(o, at);
          mid = await exists(r, "/a/b");
          return [c, o.get?.("n")];
        });
        await put(r, "a/b:v");
        const res = await run(r, "a/b:v");
        assert.deepEqual(res.out, ["ok", NONE], at);
        assert.equal(mid, true, "held");
        assert.equal(await exists(r, "/a/b"), false);
      }
    });

    for (const [name, end] of [
      ["a trap", fail("script-runtime", "boom", true)],
      ["a limit", fail("cpu-budget", "spent", true)],
      ["an error return", fail("invalid-input", "bad")],
    ] as const) {
      it(`${name} after delete leaves the object, while a deleteAt of another path stays deleted`, async () => {
        const r = objectRig({ objects: wrap });
        await seed(r.inner, "/a/b", mine);
        await seed(r.inner, "/x/y", mine);
        let codes: unknown;
        r.use(async (o) => {
          codes = [await del(o), await delAt(o, "x/y")];
          return end;
        });
        await put(r, "a/b:v");
        const res = await run(r, "a/b:v");
        assert.deepEqual(codes, ["ok", "ok"]);
        assert.ok(res.status >= 400, `failed (${res.status})`);
        assert.equal(await exists(r, "/a/b"), true);
        assert.equal(await exists(r, "/x/y"), false);
      });
    }

    it("a child object the caller may not see is left alone when its parent path is deleted", async () => {
      const outcome = async (child: boolean) => {
        const r = objectRig({ objects: wrap });
        await seed(r.inner, "/x/y", mine);
        if (child) await seed(r.inner, "/x/y/c", { owner: "carol", policy: HIDDEN });
        r.use((o) => delAt(o, "x/y"));
        await put(r, "z:v");
        const res = await seen(await r.call("POST", "/z:v", { as: "alice", body: "x" }));
        assert.equal(await exists(r, "/x/y"), false);
        assert.equal(await exists(r, "/x/y/c"), child);
        return res;
      };
      assert.deepEqual(await outcome(true), await outcome(false));
    });
  });

  describe(`the frame after a delete (${store})`, () => {
    for (const f of BOTH) {
      it(`after ${f}: reads are none, deletes and removes are not-found, writes are conflict and nothing is buffered`, async () => {
        const r = objectRig({ objects: wrap, identity: { discloseRealIdentity: true } } as never);
        await seed(r.inner, "/x/y", mine);
        let out: unknown;
        r.use(async (o) => {
          const first = await call(o, f);
          const reads = [o.get ? await o.get("n") : null, await o.getAt?.("x/y", "n")];
          const gone = [];
          for (const g of [
            () => o.delete?.(),
            () => o.deleteAt?.("x/y"),
            () => o.remove?.("n"),
            () => o.removeAt?.("x/y", "n"),
          ]) {
            if (f === "deleteAt" && gone.length % 2 === 0) {
              gone.push("skip");
              continue;
            }
            gone.push((await refusal(g)).code);
          }
          const writes = [];
          for (const g of [
            () => o.set?.("n", json("2")),
            () => o.setAt?.("x/y", "n", json("2")),
            () => o.setAtIf?.("x/y", "n", json("2"), json("1")),
            () => o.setSubject?.("n"),
            () => o.setSubjectAt?.("x/y", "n"),
          ]) {
            // the unbound frame's own-object calls name the root, which is no object
            if (f === "deleteAt" && writes.length % 3 === 0) {
              writes.push("skip");
              continue;
            }
            const x = await refusal(g);
            writes.push(x.code === "conflict" ? x.message : x.code);
          }
          out = { first, reads, gone, writes };
          return "done";
        });
        await put(r, route(f));
        const res = await run(r, route(f));
        const W = "the object was deleted earlier in this call";
        assert.deepEqual(out, {
          first: "ok",
          reads: [undefined, undefined],
          gone:
            f === "delete"
              ? Array(4).fill("not-found")
              : ["skip", "not-found", "skip", "not-found"],
          writes: f === "delete" ? Array(5).fill(W) : ["skip", W, W, "skip", W],
        });
        assert.deepEqual([res.status, res.out], [200, "done"]);
        assert.equal(await exists(r, "/x/y"), false, "no write recreated it");
      });
    }

    it("shared names read none after a delete, and a shared write still commits", async () => {
      const r = objectRig({
        objects: wrap,
        dataProperties: [
          {
            pattern: "x/y",
            name: "s",
            scope: "shared",
            acl: { read: ["public"], write: ["public"] },
          },
        ],
      });
      await seed(r.inner, "/x/y", mine);
      let got: unknown;
      r.use(async (o) => {
        await o.set?.("s", json("1"));
        const c = await del(o);
        got = [
          c,
          await o.get?.("s"),
          await o.getAt?.("x/y", "s"),
          (await refusal(() => o.set?.("s", json("2")))).code,
        ];
        return "done";
      });
      await put(r, "x/y:v");
      const res = await run(r, "x/y:v");
      assert.deepEqual(got, ["ok", undefined, undefined, "ok"]);
      assert.equal(res.status, 200);
      assert.equal(await exists(r, "/x/y"), false);
      assert.deepEqual(await members(r, "/@shared/x/y"), { s: 2 });
    });

    it("set then delete of a stored object writes nothing and deletes it", async () => {
      const r = objectRig({ objects: wrap });
      await seed(r.inner, "/x/y", mine);
      r.use(async (o) => {
        await o.set?.("n", json("2"));
        await o.remove?.("n");
        await o.set?.("m", json("3"));
        return del(o);
      });
      await put(r, "x/y:v");
      r.spy.calls.length = 0;
      assert.deepEqual((await run(r, "x/y:v")).out, "ok");
      assert.equal(await exists(r, "/x/y"), false);
      assert.equal(count(r, "putObject"), 0);
      assert.equal(count(r, "deleteObject"), 1);
    });

    for (const late of [false, true]) {
      it(`set then delete on a free path stores nothing and deletes nothing${late ? ", though another writer creates the object meanwhile" : ""}`, async () => {
        const r = objectRig({ objects: wrap });
        r.use(async (o) => {
          await o.set?.("n", json("2"));
          const c = await del(o);
          if (late) await seed(r.inner, "/x/y", { owner: "carol", members: { theirs: 1 } });
          return [c, o.get?.("n"), await del(o)];
        });
        await put(r, "x/y:v");
        r.spy.calls.length = 0;
        const res = await run(r, "x/y:v");
        assert.deepEqual([res.status, res.out], [200, ["ok", NONE, "not-found"]]);
        assert.equal(count(r, "putObject") + count(r, "deleteObject"), 0);
        assert.deepEqual(await members(r, "/x/y"), late ? { theirs: 1 } : undefined);
      });
    }

    // The commit's answer for such a caller is "no object", which at the call would drop the buffered set.
    for (const http of [false, true]) {
      it(`${http ? "set-at then delete-at of another path in an HTTP frame" : "set then delete"} by a caller who may write but neither read nor delete: not-found, and the set commits`, async () => {
        const r = objectRig({ objects: wrap, ...(http ? { http } : {}) });
        const policy = { read: ["owner"], write: ["public"], delete: ["owner"] };
        await seed(r.inner, "/x/y", { owner: "carol", policy, members: { n: 1 } });
        r.use(async (o) => [
          (await refusal(() => (http ? o.setAt?.("x/y", "n", json("2")) : o.set?.("n", json("2")))))
            .code,
          await (http ? delAt(o, "x/y") : del(o)),
        ]);
        const route = http ? "z:h" : "x/y:v";
        if (http) {
          const d = await deploy(r, route, { as: "alice", query: "http=true&exec=public" });
          assert.equal(d.status, 201, await d.clone().text());
        } else await put(r, route);
        r.spy.calls.length = 0;
        const res = await run(r, route);
        assert.deepEqual([res.status, res.out], [200, ["ok", "not-found"]]);
        assert.deepEqual(await members(r, "/x/y"), { n: 2 });
        assert.equal(count(r, "deleteObject"), 0);
      });
    }

    it("a set on another path is kept beside a delete", async () => {
      const r = objectRig({ objects: wrap });
      await seed(r.inner, "/x/y", mine);
      await seed(r.inner, "/x/z", mine);
      r.use(async (o) => [
        await del(o),
        (await refusal(() => o.setAt?.("x/z", "n", json("7")))).code,
      ]);
      await put(r, "x/y:v");
      assert.deepEqual((await run(r, "x/y:v")).out, ["ok", "ok"]);
      assert.equal(await exists(r, "/x/y"), false);
      assert.deepEqual(await members(r, "/x/z"), { n: 7 });
    });
  });
}

describe("a sync store gives a synchronous import", () => {
  it("deleteAt returns no promise and the object is gone on return", async () => {
    const r = objectRig({ flags: IN_PROCESS });
    await seed(r.inner, "/x/y", mine);
    let got: unknown = "unset";
    let there: unknown;
    r.use((o) => {
      got = o.deleteAt?.("x/y");
      there = r.inner.getObject("/x/y");
      return "done";
    });
    await put(r, "z:v");
    assert.equal((await run(r, "z:v")).status, 200);
    assert.equal(got, undefined);
    assert.equal(there, undefined);
  });
});

describe("the refusals that reach no store", () => {
  const none = async (
    r: ReturnType<typeof objectRig>,
    rt: string,
    want: string,
    as: string | null = "alice",
    method = "POST",
  ) => {
    r.spy.calls.length = 0;
    const res = await run(r, rt, as, method);
    assert.equal(res.out, want);
    assert.deepEqual(r.spy.calls, []);
  };

  for (const f of BOTH) {
    it(`${f}: a withheld object grant is forbidden`, async () => {
      const r = objectRig();
      r.use((o) => call(o, f));
      await putRaw(r, route(f), { declarations: { kind: "action", grants: { object: "deny" } } });
      await none(r, route(f), "forbidden");
    });

    it(`${f}: a function is forbidden-side-effect, before the anonymous refusal`, async () => {
      const r = objectRig();
      r.use((o) => call(o, f));
      await putFn(r, route(f), { query: "exec=public" });
      await none(r, route(f), "forbidden-side-effect", "alice", "GET");
      await none(r, route(f), "forbidden-side-effect", null, "GET");
    });

    it(`${f}: an anonymous caller is unauthorized`, async () => {
      const r = objectRig();
      r.use((o) => call(o, f));
      await putPublic(r, route(f));
      await none(r, route(f), "unauthorized", null);
    });
  }

  it("an anonymous caller is unauthorized before the path is judged", async () => {
    const r = objectRig();
    r.use((o) => delAt(o, "a//b"));
    await putPublic(r, "z:v");
    await none(r, "z:v", "unauthorized", null);
  });

  it("a path that addresses no object is forbidden, and so is delete() of an unbound verb", async () => {
    const r = objectRig();
    let got: unknown;
    r.use(async (o) => {
      const out = [await del(o)];
      for (const at of ["", "@x/y", "a/@b", "a//b", "a/..", "a:b", 5]) out.push(await delAt(o, at));
      got = out;
      return "done";
    });
    await put(r, ":v");
    r.spy.calls.length = 0;
    assert.equal((await run(r, ":v")).status, 200);
    assert.deepEqual(got, Array(8).fill("forbidden"));
    assert.deepEqual(r.spy.calls, []);
  });

  // Unlike setAt, which keeps ADR 0013's answer in such a frame: the draft gives delete-at `forbidden` in every frame.
  it("in an HTTP frame such a path is forbidden too, after the anonymous refusal; setAt keeps unsupported-feature", async () => {
    const r = objectRig({ http: true });
    let got: unknown;
    r.use(async (o) => {
      got = [
        await del(o),
        await delAt(o, "a//b"),
        (await refusal(() => o.setAt?.("a//b", "n", json("1")))).code,
      ];
      return "done";
    });
    const d = await deploy(r, ":h", { as: "alice", query: "http=true&exec=public" });
    assert.equal(d.status, 201, await d.clone().text());
    for (const as of ["alice", null]) {
      got = undefined;
      r.spy.calls.length = 0;
      await r.call("POST", "/:h", { ...(as ? { as } : {}), body: "x" });
      const want = as ? "forbidden" : "unauthorized";
      assert.deepEqual(got, [want, want, "unsupported-feature"], String(as));
      assert.deepEqual(r.spy.calls, []);
    }
  });

  it("outside the write scope: forbidden with the fixed detail, the same for an existing and a free path, before any read", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/y", mine);
    let got: unknown;
    r.use(async (o) => {
      got = [await refusal(() => o.deleteAt?.("x/y")), await refusal(() => o.deleteAt?.("x/free"))];
      return "done";
    });
    await put(r, "z:v");
    r.spy.calls.length = 0;
    const res = await r.call("POST", "/z:v", {
      as: "alice",
      body: "x",
      headers: { "restact-write-scope": '"other"' },
    });
    assert.equal(res.status, 200, await res.clone().text());
    const want = { code: "forbidden", message: SCOPE_DETAIL.outside };
    assert.deepEqual(got, [want, want]);
    assert.deepEqual(r.spy.calls, []);
  });

  it("a read-only store answers forbidden", async () => {
    const r = objectRig({ objects: readOnly });
    await seed(r.inner, "/x/y", mine);
    r.use(async (o) => [await del(o), await delAt(o, "x/y")]);
    await put(r, "x/y:v");
    assert.deepEqual((await run(r, "x/y:v")).out, ["forbidden", "forbidden"]);
  });
});

describe("existence, then the object's delete rule", () => {
  for (const f of BOTH) {
    it(`${f} of a free path is not-found and writes nothing`, async () => {
      const r = objectRig();
      r.use((o) => call(o, f));
      await put(r, route(f));
      r.spy.calls.length = 0;
      assert.equal((await run(r, route(f))).out, "not-found");
      assert.equal(count(r, "putObject") + count(r, "deleteObject"), 0);
    });

    for (const [who, policy, want] of [
      ["a reader", SHOWN, "forbidden"],
      ["a non-reader", HIDDEN, "not-found"],
    ] as const) {
      it(`${f}: ${who} without delete is ${want}, catchable, and the frame's other writes stay`, async () => {
        const r = objectRig();
        await seed(r.inner, "/x/y", { owner: "carol", policy });
        await seed(r.inner, "/x/z", mine);
        r.use(async (o) => [
          (await refusal(() => o.setAt?.("x/z", "n", json("9")))).code,
          await call(o, f),
        ]);
        await put(r, route(f));
        const res = await run(r, route(f));
        assert.deepEqual([res.status, res.out], [200, ["ok", want]]);
        assert.equal(await exists(r, "/x/y"), true);
        assert.deepEqual(await members(r, "/x/z"), { n: 9 });
      });
    }

    it(`${f}: a non-reader who holds delete deletes`, async () => {
      const r = objectRig();
      await seed(r.inner, "/x/y", { owner: "carol", policy: { ...HIDDEN, delete: ["public"] } });
      r.use((o) => call(o, f));
      await put(r, route(f));
      assert.equal((await run(r, route(f))).out, "ok");
      assert.equal(await exists(r, "/x/y"), false);
    });

    it(`${f}: a non-reader's refusal, caught or not, is the free path's answer`, async () => {
      const answers = async (stored: boolean, caught: boolean) => {
        const r = objectRig();
        if (stored) await seed(r.inner, "/x/y", { owner: "carol", policy: HIDDEN });
        r.use(async (o) =>
          caught
            ? refusal(() => (f === "delete" ? o.delete?.() : o.deleteAt?.("x/y")))
            : f === "delete"
              ? o.delete?.()
              : o.deleteAt?.("x/y"),
        );
        await put(r, route(f));
        const res = await seen(await r.call("POST", `/${route(f)}`, { as: "alice", body: "x" }));
        assert.equal(await exists(r, "/x/y"), stored);
        return res;
      };
      for (const caught of [true, false]) {
        const free = await answers(false, caught);
        assert.equal(free.status, caught ? 200 : 404);
        assert.deepEqual(await answers(true, caught), free);
      }
    });

    it(`${f}: an unparseable policy and a failed read are unavailable, never a pass`, async () => {
      for (const bad of ["policy", "read"] as const) {
        const r = objectRig(
          bad === "read"
            ? {
                objects: (i) => ({
                  ...i,
                  getAccess: () => {
                    throw new Error("down");
                  },
                  getObject: () => {
                    throw new Error("down");
                  },
                }),
              }
            : {},
        );
        await seed(r.inner, "/x/y", bad === "policy" ? { policy: { read: 7 } as never } : mine);
        r.use((o) => call(o, f));
        await put(r, route(f));
        r.spy.calls.length = 0;
        const res = await run(r, route(f));
        assert.equal(res.out, "unavailable", bad);
        assert.equal(count(r, "deleteObject"), 0);
      }
    });
  }

  it("property acls and final are not consulted", async () => {
    const r = objectRig({
      dataProperties: [
        { pattern: "x/y", name: "n", final: true },
        { pattern: "x/y", name: "m", acl: { write: ["owner"] } },
      ],
    });
    await seed(r.inner, "/x/y", { owner: "carol", policy: OPEN, members: { n: 1, m: 2 } });
    r.use((o) => delAt(o, "x/y"));
    await put(r, "z:v");
    assert.equal((await run(r, "z:v")).out, "ok");
    assert.equal(await exists(r, "/x/y"), false);
  });

  it("an owner over the object cap can delete, and the usage falls", async () => {
    const r = objectRig({ ownerQuota: { objects: 1 } });
    await seed(r.inner, "/x/a", mine);
    await seed(r.inner, "/x/b", mine);
    r.use(async (o) => {
      const codes = [await delAt(o, "x/a"), await delAt(o, "x/b")];
      codes.push((await refusal(() => o.setAt?.("x/c", "n", json("1")))).code);
      return codes;
    });
    await put(r, "z:v");
    assert.deepEqual((await run(r, "z:v")).out, ["ok", "ok", "ok"]);
    assert.equal(await exists(r, "/x/c"), true);
  });

  it("an uncaught refusal answers its status", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/y", { owner: "carol", policy: SHOWN });
    r.use((o) => o.delete?.());
    await putPublic(r, "x/y:v");
    await verbProblem(await r.call("POST", "/x/y:v", { as: "bob", body: "x" }), 403, "forbidden");
    assert.equal(await exists(r, "/x/y"), true);
  });
});

describe("a runs-as-owner verb deletes with its owner's authority", () => {
  const verb = async (stored: Parameters<typeof seed>[2], query: string) => {
    const r = objectRig({ runsAsOwner: true } as never);
    await seed(r.inner, "/x/y", stored);
    r.use((o) => delAt(o, "x/y"));
    await put(r, "z:v", { query });
    return { r, out: (await run(r, "z:v", "bob")).out };
  };

  it("bob invoking alice's verb deletes alice's object, which bob may not without runs_as", async () => {
    const stored = { owner: "alice", policy: SHOWN };
    const plain = await verb(stored, "exec=public");
    assert.equal(plain.out, "forbidden");
    const lent = await verb(stored, "exec=public&runs_as=owner");
    assert.equal(lent.out, "ok");
    assert.equal(await exists(lent.r, "/x/y"), false);
  });

  it("bob's own hidden object is not-found to alice's verb", async () => {
    const { r, out } = await verb({ owner: "bob", policy: HIDDEN }, "exec=public&runs_as=owner");
    assert.equal(out, "not-found");
    assert.equal(await exists(r, "/x/y"), true);
  });
});

describe("a delete that loses the race is decided again", () => {
  for (const f of BOTH) {
    const scenario = async (wrap: ReturnType<typeof losingDelete>, as = "bob") => {
      const r = objectRig({ objects: wrap });
      await seed(r.inner, "/x/y", { owner: "carol", policy: OPEN });
      r.use((o) => call(o, f));
      await putPublic(r, route(f));
      r.spy.calls.length = 0;
      const res = await run(r, route(f), as);
      return { r, res };
    };
    // A held delete answers at the commit, so its refusal is the response's and not the verb's to catch.
    const answer = (res: Awaited<ReturnType<typeof run>>) =>
      res.status === 200 ? res.out : (res.out as { restact_code: string }).restact_code;

    for (const [what, onLose, want] of [
      ["a policy that now refuses", (i) => replace(i, "/x/y", { policy: SHOWN }), "forbidden"],
      // A held delete is refused at the commit; one made at the call answers as its own first read would.
      [
        "an object now hidden",
        (i) => replace(i, "/x/y", { policy: HIDDEN }),
        f === "delete" ? "conflict" : "not-found",
      ],
      ["an object that is gone", (i) => drop(i, "/x/y"), f === "delete" ? "conflict" : "not-found"],
      [
        "a replaced object the caller may delete",
        (i) => replace(i, "/x/y", { members: { z: 1 } }),
        "ok",
      ],
    ] as [string, (i: Parameters<typeof drop>[0]) => void, string][]) {
      it(`${f}: lost once to ${what} is ${want}`, async () => {
        const { r, res } = await scenario(losingDelete(1, onLose));
        assert.equal(answer(res), want);
        assert.equal(
          await exists(r, "/x/y"),
          want === "forbidden" || what === "an object now hidden",
        );
        const retried = what === "a replaced object the caller may delete";
        assert.equal(count(r, "deleteObject"), retried ? 2 : 1);
      });
    }

    it(`${f}: two lost then success; three are conflict and the object stays`, async () => {
      const two = await scenario(losingDelete(2));
      assert.equal(answer(two.res), "ok");
      assert.equal(count(two.r, "deleteObject"), 3);
      assert.equal(await exists(two.r, "/x/y"), false);
      const three = await scenario(losingDelete(3));
      assert.equal(answer(three.res), "conflict");
      assert.equal(count(three.r, "deleteObject"), 3);
      assert.equal(await exists(three.r, "/x/y"), true);
    });
  }
});

// A delete made at the call closes its path for the frame, so the closed paths share a budget of maxObjectBytes.
describe("the budget of paths a frame has deleted at the call", () => {
  // 18 bytes each, plus the per-entry overhead of 32: two fit in 120, a third does not.
  const P = (i: number) => `d/${i}${"x".repeat(15)}`;
  const CAP = 120;
  const make = async (o: Obj, path: string) =>
    (await refusal(() => o.setAt?.(path, "n", json("1")))).code;
  const fill = async (o: Obj) => {
    const out = [];
    for (const i of [0, 1]) out.push(await make(o, P(i)), await delAt(o, P(i)));
    return out;
  };

  it("past it delete is object-too-large, catchable: the object stays and no delete runs", async () => {
    const r = objectRig({ maxObjectBytes: CAP });
    let codes: unknown;
    r.use(async (o) => {
      codes = [
        ...(await fill(o)),
        await make(o, P(2)),
        await delAt(o, P(2)),
        await make(o, P(3)),
        await delAt(o, P(3)),
        await make(o, P(2)),
      ];
      return "done";
    });
    await put(r, "z:v");
    r.spy.calls.length = 0;
    const res = await run(r, "z:v");
    assert.deepEqual([res.status, res.out], [200, "done"]);
    const full = "object-too-large";
    assert.deepEqual(codes, ["ok", "ok", "ok", "ok", "ok", full, "ok", full, "ok"]);
    assert.equal(count(r, "deleteObject"), 2);
    assert.equal(await exists(r, `/${P(2)}`), true);
    assert.equal(await exists(r, `/${P(3)}`), true);
  });

  it("says that the call's deletes are spent, not that an object is too large", async () => {
    const r = objectRig({ maxObjectBytes: CAP });
    let last: unknown;
    r.use(async (o) => {
      await fill(o);
      await make(o, P(2));
      last = await refusal(() => o.deleteAt?.(P(2)));
      return "done";
    });
    await put(r, "z:v");
    await run(r, "z:v");
    assert.deepEqual(last, {
      code: "object-too-large",
      message: "the call has deleted as many objects as it may",
    });
  });

  it("a delete decided again after a lost race is charged once", async () => {
    // Room for one path of 18 bytes and its 32, not for two.
    const r = objectRig({ maxObjectBytes: 60, objects: losingDelete(2) });
    await seed(r.inner, `/${P(0)}`, { owner: "alice", members: {} });
    r.use((o) => delAt(o, P(0)));
    await put(r, "z:v");
    assert.equal((await run(r, "z:v")).out, "ok");
    assert.equal(count(r, "deleteObject"), 3);
  });

  it("counts a path's UTF-8 bytes", async () => {
    // 15 characters and 41 bytes: with the 32 it passes 70, and by characters it would not.
    const path = `d/${"€".repeat(13)}`;
    const r = objectRig({ maxObjectBytes: 70 });
    await seed(r.inner, `/${path}`, { owner: "alice", members: {} });
    r.use((o) => delAt(o, path));
    await put(r, "z:v");
    assert.equal((await run(r, "z:v")).out, "object-too-large");
    assert.equal(await exists(r, `/${path}`), true);
  });

  it("a secrets mount past it is still forbidden", async () => {
    const b = backendOf();
    const r = objectRig({ maxObjectBytes: CAP, secrets: { mounts: MOUNTS, backend: b } });
    await seed(r.inner, REF, { owner: "alice", policy: OWNER_ONLY, members: { version: "v1" } });
    let codes: unknown;
    r.use(async (o) => {
      codes = [...(await fill(o)), await delAt(o, REF.slice(1))];
      return "done";
    });
    await put(r, "z:v");
    await run(r, "z:v");
    assert.deepEqual(codes, ["ok", "ok", "ok", "ok", "forbidden"]);
    assert.equal(b.ops.length, 0);
    assert.equal(await exists(r, REF), true);
  });

  it("authority comes first: past it a caller without delete still gets forbidden or not-found", async () => {
    const r = objectRig({ maxObjectBytes: CAP });
    await seed(r.inner, "/s/shown", { owner: "carol", policy: SHOWN });
    await seed(r.inner, "/s/hidden", { owner: "carol", policy: HIDDEN });
    let codes: unknown;
    r.use(async (o) => {
      await fill(o);
      codes = [];
      // Long enough that each would be past the budget if it were charged first.
      for (const at of ["s/shown", "s/hidden", `s/${"f".repeat(60)}`])
        (codes as string[]).push(await delAt(o, at));
      return "done";
    });
    await put(r, "z:v");
    await run(r, "z:v");
    assert.deepEqual(codes, ["forbidden", "not-found", "not-found"]);
  });

  it("is each frame's own: a composed child deletes after its parent's is spent", async () => {
    type Invoke = (route: string, input: Uint8Array, o: { remainingMs: number }) => unknown;
    const r = objectRig({ maxObjectBytes: CAP });
    await seed(r.inner, `/${P(2)}`, mine);
    let parent: unknown;
    let child: unknown;
    r.use(async (o, c) => {
      if (c.source === "child") {
        child = await delAt(o, P(2));
        return "c";
      }
      parent = [...(await fill(o)), await delAt(o, P(2))];
      const i = c.opts.imports as { compose: { invoke: Invoke } };
      await i.compose.invoke("c:v", new Uint8Array(), { remainingMs: 1000 });
      return "p";
    });
    await put(r, "c:v", { src: "child" });
    await put(r, "z:v", { src: "parent", query: "calls=c%3Av" });
    assert.equal((await run(r, "z:v")).status, 200);
    assert.deepEqual(parent, ["ok", "ok", "ok", "ok", "object-too-large"]);
    assert.equal(child, "ok");
    assert.equal(await exists(r, `/${P(2)}`), false);
  });
});

// The verb may be acting on what it could not read, or the frame is already refused.
describe("no delete follows a failed read or a refusal that ended the frame", () => {
  for (const [what, want, status] of [
    ["a failed read", "unavailable", 503],
    ["a final refusal", "property-final", 409],
  ] as const) {
    it(`after ${what}, deleteAt and delete() are ${want} and delete nothing`, async () => {
      let failed = 0;
      const r = objectRig({
        dataProperties: [{ pattern: "x/z", name: "n", final: true }],
        objects: (i) => {
          const guard = (p: string) => {
            if (p !== "/x/bad") return;
            failed++;
            throw new Error("down");
          };
          return {
            ...i,
            getObject: (p) => {
              guard(p);
              return i.getObject(p);
            },
            getAccess: (p) => {
              guard(p);
              return i.getAccess?.(p);
            },
          };
        },
      });
      for (const p of ["/x/y", "/x/z", "/a/b", "/x/bad"]) await seed(r.inner, p, mine);
      let codes: unknown;
      r.use(async (o) => {
        const first = await refusal(() =>
          what === "a failed read" ? o.getAt?.("x/bad", "n") : o.setAt?.("x/z", "n", json("2")),
        );
        codes = [first.code, await delAt(o, "x/y"), await del(o)];
        return "done";
      });
      await put(r, "a/b:v");
      r.spy.calls.length = 0;
      const res = await run(r, "a/b:v");
      assert.equal(res.status, status);
      assert.equal(failed > 0, what === "a failed read", "the failing read was reached");
      assert.deepEqual(codes, [want, want, want]);
      assert.equal(count(r, "deleteObject"), 0);
      assert.equal(await exists(r, "/x/y"), true);
      assert.equal(await exists(r, "/a/b"), true);
    });
  }
});

describe("an ETag from before a verb delete", () => {
  it("is 412 against the re-created object, which its new creator owns", async () => {
    const r = objectRig();
    await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN });
    r.use((o) => delAt(o, "x/y"));
    await put(r, "z:v");
    const tag = (await r.call("GET", "/x/y", { as: "alice" })).headers.get("etag") as string;
    assert.ok(tag);
    assert.equal((await run(r, "z:v")).out, "ok");
    const made = await r.call("PUT", "/x/y", { as: "bob", body: { n: 1 } });
    assert.ok(made.ok, await made.clone().text());
    assert.equal((await r.inner.getObject("/x/y"))?.owner, "bob");
    await assertProblem(
      await r.call("PUT", "/x/y", { as: "bob", body: { n: 2 }, headers: { "if-match": tag } }),
      412,
      "precondition-failed",
    );
  });
});

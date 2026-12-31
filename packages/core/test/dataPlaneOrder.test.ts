import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { ObjectStore, Stored } from "../src/index.ts";
import { over } from "./cascade.helpers.ts";
import { bodyOf, ok, PATH, type Rig, rig, SHARED_KEY, seed, sideTag } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";

// ADR 0005's five-step write order, observed through the calls the store receives.
describe("order of store calls on a write", () => {
  // ADR 0018 section 5: a merge needs the stored members, so an update past authority reads them once.
  it("with getAccess: the access read, one member read for the merge, then the write", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    assert.ok(ok(await r.call("PUT", PATH, { as: "alice", body: { n: 2 } })));
    assert.deepEqual(r.spy.calls, ["getAccess", "getObject", "putObject"]);
  });

  it("a create reads no members: the path holds none to merge", async () => {
    const r = rig();
    assert.ok(ok(await r.call("PUT", PATH, { as: "alice", body: { n: 2 } })));
    // the ancestor-creation guard (ADR 0027 section 8) asks for foreign records below, after authority and before the write
    assert.deepEqual(r.spy.calls, ["getAccess", "foreignBelow", "putObject"]);
  });

  it("with getAccess and a precondition: access read, then getObject for the ETag, then the write", async () => {
    const r = rig({ etagKey: SHARED_KEY });
    await seed(r.inner, PATH);
    const res = await r.call("PUT", PATH, {
      as: "alice",
      body: { n: 2 },
      headers: { "if-match": await sideTag(r.inner) },
    });
    assert.ok(ok(res));
    assert.deepEqual(
      r.spy.calls,
      ["getAccess", "getObject", "putObject"],
      "the precondition and the merge share one member read",
    );
  });

  it("without getAccess: one getObject serves the decision and the precondition", async () => {
    const r = rig({ etagKey: SHARED_KEY, objects: ({ getAccess: _g, ...rest }) => rest });
    await seed(r.inner, PATH);
    const res = await r.call("PUT", PATH, {
      as: "alice",
      body: { n: 2 },
      headers: { "if-match": await sideTag(r.inner) },
    });
    assert.ok(ok(res));
    assert.deepEqual(r.spy.calls, ["getObject", "putObject"]);
  });

  it("a 403, a failed precondition or a read-only store ends before the write", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    await r.call("PUT", PATH, { as: "bob", body: { n: 2 } });
    assert.deepEqual(r.spy.calls, ["getAccess"], "403");
    r.spy.calls.length = 0;
    const res = await r.call("PUT", PATH, {
      as: "alice",
      body: { n: 2 },
      headers: { "if-match": '"nope"' },
    });
    await assertProblem(res, 412, "precondition-failed");
    assert.deepEqual(r.spy.calls, ["getAccess", "getObject"], "412");
  });

  it("the size check needs the merged members: read after authority, and no write follows a 413", async () => {
    const r = rig({ maxObjectBytes: 1024 });
    await seed(r.inner, PATH, { members: { s: "x".repeat(600) } });
    r.spy.calls.length = 0;
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: { t: "x".repeat(600) } }),
      413,
      "object-too-large",
    );
    assert.deepEqual(r.spy.calls, ["getAccess", "getObject"]);
  });

  it("a 403 reads no members: authority is decided before the merge needs them", async () => {
    const r = rig({ maxObjectBytes: 1024 });
    await seed(r.inner, PATH, { members: { s: "x".repeat(600) } });
    r.spy.calls.length = 0;
    await assertProblem(
      await r.call("PUT", PATH, { as: "bob", body: { t: "x".repeat(600) } }),
      403,
      "forbidden",
    );
    assert.deepEqual(r.spy.calls, ["getAccess"]);
  });

  it("a body over the cap is still 413 from the body alone, with no member read", async () => {
    const r = rig({ maxObjectBytes: 1024 });
    await seed(r.inner, PATH);
    r.spy.calls.length = 0;
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: bodyOf(1025) }),
      413,
      "object-too-large",
    );
    assert.deepEqual(r.spy.calls, ["getAccess"]);
  });

  it("a read by GET uses getObject alone", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    await r.call("GET", PATH, { as: "bob" });
    assert.deepEqual(r.spy.calls, ["getObject"]);
  });

  it("stored-data-independent refusals reach no store: malformed body, read-only 405, anonymous 401", async () => {
    const a = rig();
    await a.call("PUT", PATH, { as: "alice", body: "{bad" });
    await a.call("PUT", PATH, { body: { n: 1 } });
    assert.deepEqual(a.spy.calls, []);
    assert.equal(
      a.provider.calls,
      2,
      "authentication ran, so the empty list is not a skipped request",
    );
    const w = mock.method(console, "warn", () => {});
    const ro = rig({ objects: ({ putObject: _p, deleteObject: _d, ...rest }) => rest });
    w.mock.restore();
    await seed(ro.inner, PATH);
    ro.spy.calls.length = 0;
    await assertProblem(
      await ro.call("PUT", PATH, { as: "alice", body: { n: 2 } }),
      405,
      "method-not-allowed",
    );
    assert.deepEqual(ro.spy.calls, []);
  });
});

// A store that loses the race on purpose: `before` runs just ahead of the real conditional write, so
// the write sees a moved version, as it would had another writer landed between the read and the write.
function racing(
  inner: ObjectStore,
  before: (op: "put" | "delete", n: number) => void | Promise<void>,
) {
  const n = { put: 0, delete: 0 };
  const log: { op: string; ifVersion: string | null }[] = [];
  const store: ObjectStore = {
    ...inner,
    putObject: async (p, next, v) => {
      log.push({ op: "put", ifVersion: v });
      await before("put", ++n.put);
      return inner.putObject?.(p, next, v) as string | false;
    },
    deleteObject: async (p, v) => {
      log.push({ op: "delete", ifVersion: v });
      await before("delete", ++n.delete);
      return inner.deleteObject?.(p, v) as boolean;
    },
  };
  return { store, log };
}

async function bump(s: ObjectStore, path: string, members: Record<string, unknown>, extra = {}) {
  const cur = await s.getObject(path);
  await s.putObject?.(
    path,
    { owner: cur?.owner ?? "alice", policy: cur?.policy, members, ...extra } as never,
    cur?.version ?? null,
  );
}

describe("compare-and-swap races", () => {
  it("a create that loses to another creator is re-decided against the winner, not written over it", async () => {
    let inner!: ObjectStore;
    let log!: ReturnType<typeof racing>["log"];
    const r = rig({
      objects: (i) => {
        inner = i;
        const x = racing(i, async (_op, n) => {
          fired++;
          if (n === 1)
            await i.putObject?.(
              PATH,
              { owner: "alice", policy: { read: ["public"] }, members: { who: "alice" } },
              null,
            );
        });
        log = x.log;
        return x.store;
      },
    });
    let fired = 0;
    const res = await r.call("PUT", PATH, { as: "bob", body: { who: "bob" } });
    assert.ok(fired >= 1, "the race was staged");
    await assertProblem(res, 403, "forbidden"); // bob may read alice's object
    const got = await inner.getObject(PATH);
    assert.equal(got?.owner, "alice");
    assert.deepEqual(got?.members, { who: "alice" });
    assert.equal(log.length, 1, "the re-decided request is refused, so it writes nothing more");
  });

  it("the winner's policy is applied to the loser: a private winner makes the loser a non-reader", async () => {
    let inner!: ObjectStore;
    const r = rig({
      objects: (i) => {
        inner = i;
        return racing(i, async (_op, n) => {
          if (n === 1)
            await i.putObject?.(
              PATH,
              { owner: "alice", policy: { read: ["owner"] }, members: { who: "alice" } },
              null,
            );
        }).store;
      },
    });
    const res = await r.call("PUT", PATH, { as: "bob", body: { who: "bob" } });
    await assertProblem(res, 404, "not-found");
    assert.deepEqual((await inner.getObject(PATH))?.members, { who: "alice" });
  });

  it("a replacement that loses once is re-decided and then lands, tied to the new version", async () => {
    let inner!: ObjectStore;
    let log!: ReturnType<typeof racing>["log"];
    const r = rig({
      objects: (i) => {
        inner = i;
        const x = racing(i, async (_op, n) => {
          if (n === 1) await bump(i, PATH, { n: "other" });
        });
        log = x.log;
        return x.store;
      },
    });
    const v1 = await seed(r.inner, PATH);
    const res = await r.call("PUT", PATH, { as: "alice", body: { n: "mine" } });
    assert.ok(ok(res), `status ${res.status}`);
    assert.equal(log.length, 2);
    assert.equal(log[0]?.ifVersion, v1);
    assert.notEqual(log[1]?.ifVersion, v1, "the retry passes the version it read again");
    assert.deepEqual((await inner.getObject(PATH))?.members, { n: "mine" });
  });

  it("a merge that loses a race is re-merged onto the winner's members, not written over them", async () => {
    const r = rig({
      objects: (i) =>
        racing(i, async (_op, n) => {
          if (n === 1) await bump(i, PATH, { n: "other", m: "winner" });
        }).store,
    });
    await seed(r.inner, PATH, { members: { n: 1 } });
    const res = await r.call("PUT", PATH, { as: "alice", body: { n: "mine" } });
    assert.ok(ok(res), `status ${res.status}`);
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { n: "mine", m: "winner" });
  });

  it("If-Match: the loser of a race is re-evaluated against the new ETag and ends 412", async () => {
    let inner!: ObjectStore;
    const r = rig({
      etagKey: SHARED_KEY,
      objects: (i) => {
        inner = i;
        return racing(i, async (_op, n) => {
          if (n === 1) await bump(i, PATH, { n: "other" });
        }).store;
      },
    });
    await seed(r.inner, PATH, { members: { n: 1 } });
    const res = await r.call("PUT", PATH, {
      as: "alice",
      body: { n: "mine" },
      headers: { "if-match": await sideTag(r.inner) },
    });
    await assertProblem(res, 412, "precondition-failed");
    assert.deepEqual((await inner.getObject(PATH))?.members, { n: "other" });
  });

  it("the retry decides authority first: a loser whose authority the winner removed gets 403, not 412", async () => {
    let inner!: ObjectStore;
    const r = rig({
      etagKey: SHARED_KEY,
      objects: (i) => {
        inner = i;
        return racing(i, async (_op, n) => {
          if (n === 1)
            await bump(i, PATH, { n: "other" }, { policy: { read: ["public"], write: ["owner"] } });
        }).store;
      },
    });
    await seed(r.inner, PATH, {
      owner: "alice",
      members: { n: 1 },
      policy: { read: ["public"], write: ["public"] },
    });
    const res = await r.call("PUT", PATH, {
      as: "bob",
      body: { n: "bob" },
      headers: { "if-match": await sideTag(r.inner) },
    });
    await assertProblem(res, 403, "forbidden");
    assert.deepEqual((await inner.getObject(PATH))?.members, { n: "other" });
  });

  it("three lost races is 409 conflict after exactly three attempts, and nothing of the caller's is written", async () => {
    let inner!: ObjectStore;
    let log!: ReturnType<typeof racing>["log"];
    const r = rig({
      objects: (i) => {
        inner = i;
        const x = racing(i, async () => {
          await bump(i, PATH, { n: "other" });
        });
        log = x.log;
        return x.store;
      },
    });
    await seed(r.inner, PATH);
    const res = await r.call("PUT", PATH, { as: "alice", body: { n: "mine" } });
    assert.equal(res.headers.get("retry-after"), null, "a write conflict gives no retry time");
    await assertProblem(res, 409, "conflict");
    assert.equal(log.length, 3);
    assert.deepEqual((await inner.getObject(PATH))?.members, { n: "other" });
  });

  for (const member of ["deleteBound", "deleteObject"] as const) {
    // `meanwhile` runs before each store delete reaches the store; `tries` counts them.
    const contested = (meanwhile: (i: ObjectStore, n: number) => Promise<void>) => {
      let n = 0;
      const act = () => meanwhile(r.inner, ++n);
      const r: Rig = rig({
        verbs: (i) =>
          over(i, {
            deleteBound:
              member === "deleteObject"
                ? undefined
                : async (real, a: { path: string; version: string }) => {
                    await act();
                    return real.deleteBound?.(a);
                  },
          }),
        objects: (i) => racing(i, act).store,
      });
      return { r, tries: () => n };
    };

    it(`DELETE through ${member}: a lost race to another delete re-decides to the absent answer; three losses are 409`, async () => {
      const once = contested(async (i, n) => {
        if (n === 1) await i.deleteObject?.(PATH, (await i.getObject(PATH))?.version as string);
      });
      await seed(once.r.inner, PATH);
      await assertProblem(await once.r.call("DELETE", PATH, { as: "alice" }), 404, "not-found");
      assert.equal(once.tries(), 1);

      const always = contested(async (i) => {
        await bump(i, PATH, { n: "other" });
      });
      await seed(always.r.inner, PATH);
      await assertProblem(await always.r.call("DELETE", PATH, { as: "alice" }), 409, "conflict");
      assert.equal(always.tries(), 3);
      assert.ok(await always.r.inner.getObject(PATH));
    });
  }

  it("two creators at once: exactly one wins and owns, the other is refused", async () => {
    const r = rig();
    const rs = await Promise.all(
      ["alice", "bob"].map((u) =>
        r.call("PUT", PATH, { as: u, body: { who: u, $policy: { read: ["public"] } } }),
      ),
    );
    const winners = rs
      .map((x, i) => ({ x, u: ["alice", "bob"][i] as string }))
      .filter((w) => ok(w.x));
    assert.equal(winners.length, 1);
    const loser = rs.find((x) => !ok(x)) as Response;
    await assertProblem(loser, 403, "forbidden");
    const got = await r.inner.getObject(PATH);
    assert.equal(got?.owner, winners[0]?.u);
    assert.deepEqual(got?.members, { who: winners[0]?.u });
  });

  it("many writers at one ETag: exactly one wins, the rest are 412", async () => {
    const r = rig({ etagKey: SHARED_KEY });
    await seed(r.inner, PATH, { members: { n: 0 } });
    const tag = await sideTag(r.inner);
    const rs = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        r.call("PUT", PATH, {
          as: "alice",
          body: { n: i + 1 },
          headers: { "if-match": tag },
        }),
      ),
    );
    assert.equal(rs.filter(ok).length, 1);
    for (const x of rs.filter((y) => !ok(y))) await assertProblem(x, 412, "precondition-failed");
  });

  it("many create-only writers: exactly one wins, the rest are 412", async () => {
    const r = rig();
    const rs = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        r.call("PUT", PATH, { as: "alice", body: { n: i }, headers: { "if-none-match": "*" } }),
      ),
    );
    assert.equal(rs.filter(ok).length, 1);
    for (const x of rs.filter((y) => !ok(y))) await assertProblem(x, 412, "precondition-failed");
  });
});

// ADR 0018 section 5: authority, then the precondition, then final, then size, each refusal hiding the later ones.
describe("order of refusals on a merge", () => {
  const decls = [
    { pattern: "pets", name: "locked", acl: { write: ["sub:alice"] } },
    { pattern: "pets", name: "tag", final: true },
  ];
  const setup = async (
    policy: Stored["policy"] = { read: ["public"], write: ["public"] },
    over = {},
  ) => {
    const r = rig({ dataProperties: decls, ...over });
    await seed(r.inner, PATH, { owner: "alice", members: { locked: "a", tag: "t", n: 1 }, policy });
    return r;
  };
  const unchanged = async (r: Awaited<ReturnType<typeof setup>>) =>
    assert.deepEqual((await r.inner.getObject(PATH))?.members, { locked: "a", tag: "t", n: 1 });

  it("authority before a precondition: a reader the member acl refuses gets 403, not 412", async () => {
    const r = await setup();
    const res = await r.call("PUT", PATH, {
      as: "bob",
      body: { locked: "b" },
      headers: { "if-match": '"stale"' },
    });
    await assertProblem(res, 403, "forbidden");
    await unchanged(r);
  });

  it("authority before final: the refused name is 403 even when another named member is final", async () => {
    const r = await setup();
    await assertProblem(
      await r.call("PUT", PATH, { as: "bob", body: { locked: "b", tag: "u" } }),
      403,
      "forbidden",
    );
    await unchanged(r);
  });

  it("a precondition before final: a stale If-Match on a final member is 412, not 409", async () => {
    const r = await setup();
    const res = await r.call("PUT", PATH, {
      as: "alice",
      body: { tag: "u" },
      headers: { "if-match": '"stale"' },
    });
    await assertProblem(res, 412, "precondition-failed");
    await unchanged(r);
  });

  it("a non-reader's If-Match always fails 412, before final", async () => {
    const r = await setup({ read: ["owner"], write: ["public"] });
    const res = await r.call("PUT", PATH, {
      as: "bob",
      body: { tag: "u" },
      headers: { "if-match": '"anything"' },
    });
    await assertProblem(res, 412, "precondition-failed");
    await unchanged(r);
  });

  it("final before size: a final member in an oversize merge is 409, not 413", async () => {
    const r = await setup({ write: ["public"] }, { maxObjectBytes: 1024 });
    const res = await r.call("PUT", PATH, {
      as: "alice",
      // the body alone fits the cap; only the merge with the stored members does not
      body: { tag: "u", pad: "x".repeat(1000) },
    });
    await assertProblem(res, 409, "property-final");
    await unchanged(r);
  });
});

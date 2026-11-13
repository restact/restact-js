import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { bodyOf, ok, PATH, rig, SHARED_KEY, seed, sideTag } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";

// ADR 0005's five-step write order, observed through the calls the store receives.
describe("order of store calls on a write", () => {
  it("with getAccess: one access read, then the write; no getObject", async () => {
    const r = rig();
    await seed(r.inner, PATH);
    assert.ok(ok(await r.call("PUT", PATH, { as: "alice", body: { n: 2 } })));
    assert.deepEqual(r.spy.calls, ["getAccess", "putObject"]);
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
    assert.deepEqual(r.spy.calls, ["getAccess", "getObject", "putObject"]);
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

  it("the size check reads no members", async () => {
    const r = rig({ maxObjectBytes: 1024 });
    await seed(r.inner, PATH);
    const big = bodyOf(1025);
    await assertProblem(
      await r.call("PUT", PATH, { as: "alice", body: big }),
      413,
      "object-too-large",
    );
    assert.deepEqual(
      r.spy.calls,
      ["getAccess"],
      "the cap is checked from the body, with no member read",
    );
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
            await i.putObject?.(PATH, { owner: "alice", members: { who: "alice" } }, null);
        });
        log = x.log;
        return x.store;
      },
    });
    let fired = 0;
    const res = await r.call("PUT", PATH, { as: "bob", body: { who: "bob" } });
    assert.ok(fired >= 1, "the race was staged");
    await assertProblem(res, 403, "forbidden"); // bob may read alice's default-public object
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
          if (n === 1) await bump(i, PATH, { n: "other" }, { policy: { write: ["owner"] } });
        }).store;
      },
    });
    await seed(r.inner, PATH, { owner: "alice", members: { n: 1 }, policy: { write: ["public"] } });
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
    await assertProblem(res, 409, "conflict");
    assert.equal(log.length, 3);
    assert.deepEqual((await inner.getObject(PATH))?.members, { n: "other" });
  });

  it("DELETE: a lost race to another delete re-decides to the absent answer; three losses are 409", async () => {
    const once = rig({
      objects: (i) =>
        racing(i, async (_op, n) => {
          if (n === 1) await i.deleteObject?.(PATH, (await i.getObject(PATH))?.version as string);
        }).store,
    });
    await seed(once.inner, PATH);
    await assertProblem(await once.call("DELETE", PATH, { as: "alice" }), 404, "not-found");

    let log!: ReturnType<typeof racing>["log"];
    const always = rig({
      objects: (i) => {
        const x = racing(i, async () => {
          await bump(i, PATH, { n: "other" });
        });
        log = x.log;
        return x.store;
      },
    });
    await seed(always.inner, PATH);
    await assertProblem(await always.call("DELETE", PATH, { as: "alice" }), 409, "conflict");
    assert.equal(log.length, 3);
    assert.ok(await always.inner.getObject(PATH));
  });

  it("two creators at once: exactly one wins and owns, the other is refused", async () => {
    const r = rig();
    const rs = await Promise.all(
      ["alice", "bob"].map((u) => r.call("PUT", PATH, { as: u, body: { who: u } })),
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

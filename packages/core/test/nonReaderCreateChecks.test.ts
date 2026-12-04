// #404: a caller who may not read an existing object gets, for a PUT, the answer the same PUT gets at a path holding no
// object (draft-byrd-restact-protocol-00, non-reader). A create at a free path is refused for the members measured as
// stored, the `$policy` measured as stored and, under strict binding, an ancestor claim; the non-reader's answer must
// carry the same refusals, or the status tells an existing object from an absent one without creating anything.
// Each case runs on two cores that differ only in the stored object, as nonReader.test.ts does.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, Stored } from "../src/index.ts";
import { type Rig, rig, seed, snapshot } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";

const OWNER_ONLY = { read: ["owner"], write: ["owner"], delete: ["owner"] };
// 9e15 is 4 bytes in a request and 16 once stored, so a body under the cap can be over it as stored.
const nums = (n: number) => Array(n).fill("9e15").join(",");
const CAP = 256;

type Case = {
  name: string;
  rigOpts?: Parameters<typeof rig>[0];
  body: string | object;
  want: [number, string];
  // The hidden object at HIDDEN, and the state both cores share (the free path's surroundings).
  plant: (r: Rig, hidden: boolean) => Promise<void>;
};
const HIDDEN = "/pets/fido";
const FREE = "/pets/other";

const cases: Case[] = [
  {
    name: "A: a `$policy` over the cap only as stored (131-byte request, cap 256)",
    rigOpts: { maxObjectBytes: CAP },
    body: `{"x":1,"$policy":{"inherit":[${nums(20)}]}}`,
    want: [413, "object-too-large"],
    plant: async (r, hidden) => {
      if (hidden) await seed(r.inner, HIDDEN, { policy: OWNER_ONLY });
    },
  },
  {
    name: "B: members over the cap only as stored (107-byte request, cap 256)",
    rigOpts: { maxObjectBytes: CAP },
    body: `{"a":[${nums(20)}]}`,
    want: [413, "object-too-large"],
    plant: async (r, hidden) => {
      if (hidden) await seed(r.inner, HIDDEN, { policy: OWNER_ONLY });
    },
  },
  {
    // The rig is strict with a provider. alice owns what is below both paths, so bob would claim it.
    name: "C: the ancestor-creation guard",
    body: { n: 2 },
    want: [409, "ancestor-claim"],
    plant: async (r, hidden) => {
      if (hidden) await seed(r.inner, HIDDEN, { policy: OWNER_ONLY });
      await seed(r.inner, `${HIDDEN}/rex`);
      await seed(r.inner, `${FREE}/rex`);
    },
  },
];

const put = (r: Rig, path: string, body: string | object, headers: Record<string, string> = {}) =>
  r.call("PUT", path, { as: "bob", body, headers });

describe("a non-reader's PUT gets the free path's refusal (#404)", () => {
  for (const c of cases) {
    it(c.name, async () => {
      const withObj = rig(c.rigOpts);
      const empty = rig(c.rigOpts);
      await c.plant(withObj, true);
      await c.plant(empty, false);
      const before = await withObj.inner.getObject(HIDDEN);

      // The baseline first: if the free path stops refusing, this test says so instead of passing on two 404s.
      const free = await put(empty, HIDDEN, c.body);
      await assertProblem(free.clone(), c.want[0], c.want[1]);

      const got = await put(withObj, HIDDEN, c.body);
      await assertProblem(got.clone(), c.want[0], c.want[1]);
      // Status, problem body and every header field, as the rule names them.
      assert.deepEqual(await snapshot(got), await snapshot(free));
      assert.deepEqual(
        await withObj.inner.getObject(HIDDEN),
        before,
        "the hidden object is untouched",
      );
    });

    it(`${c.name}: the same for a hidden object whose write is held by a role, and for If-Match: *`, async () => {
      const withObj = rig(c.rigOpts);
      const empty = rig(c.rigOpts);
      await c.plant(withObj, true);
      await c.plant(empty, false);
      await withObj.inner.putObject?.(
        HIDDEN,
        {
          ...(await withObj.inner.getObject(HIDDEN)),
          policy: { read: ["role:x"], write: ["role:x"], delete: ["role:x"] },
        } as never,
        (await withObj.inner.getObject(HIDDEN))?.version ?? null,
      );
      // No object at a free path, so If-Match: * fails there (412) and the hidden path must say the same.
      const h = { "if-match": "*" };
      assert.deepEqual(
        await snapshot(await put(withObj, HIDDEN, c.body, h)),
        await snapshot(await put(empty, HIDDEN, c.body, h)),
      );
      // Without the precondition the refusal is the free path's too.
      const got = await put(withObj, HIDDEN, c.body);
      await assertProblem(got, c.want[0], c.want[1]);
    });
  }

  // The free path weighs the stored size and the claim before the quota (ADR 0033 section 8 keeps the 429 last).
  for (const c of cases) {
    it(`${c.name}: refused before the owner quota, as at a free path, when the caller's figure is full`, async () => {
      const opts = { ...c.rigOpts, ownerQuota: { objects: 0 } };
      const withObj = rig(opts);
      const empty = rig(opts);
      await c.plant(withObj, true);
      await c.plant(empty, false);
      const free = await put(empty, HIDDEN, c.body);
      await assertProblem(free.clone(), c.want[0], c.want[1]);
      assert.deepEqual(await snapshot(await put(withObj, HIDDEN, c.body)), await snapshot(free));
    });
  }
});

// What must not move: the rest of the non-reader branch keeps its 404 where a free path would succeed.
describe("a non-reader's PUT that would succeed at a free path is still not-found (#404 controls)", () => {
  it("a small body on a strict core with nothing foreign below is 404, the same as a GET of an absent path", async () => {
    const r = rig({ maxObjectBytes: CAP });
    await seed(r.inner, HIDDEN, { policy: OWNER_ONLY });
    const before = await r.inner.getObject(HIDDEN);
    const got = await put(r, HIDDEN, { n: 2 });
    await assertProblem(got.clone(), 404, "not-found");
    assert.deepEqual(
      await snapshot(got),
      await snapshot(await rig().call("GET", HIDDEN, { as: "bob" })),
    );
    // A free path would have succeeded, so a create there is a 201: the control is real.
    assert.equal((await put(rig({ maxObjectBytes: CAP }), FREE, { n: 2 })).status, 201);
    assert.deepEqual(await r.inner.getObject(HIDDEN), before);
  });

  it("a body over maxObjectBytes as sent is 413 at both paths", async () => {
    const r = rig({ maxObjectBytes: CAP });
    await seed(r.inner, HIDDEN, { policy: OWNER_ONLY });
    const body = { s: "x".repeat(CAP) };
    const hidden = await put(r, HIDDEN, body);
    await assertProblem(hidden.clone(), 413, "object-too-large");
    assert.deepEqual(await snapshot(hidden), await snapshot(await put(r, FREE, body)));
  });

  it("a full owner quota is 429 at the hidden path and at the free path alike (ADR 0033 section 8)", async () => {
    const opts = { ownerQuota: { objects: 0 } };
    const withObj = rig(opts);
    await seed(withObj.inner, HIDDEN, { policy: OWNER_ONLY });
    const free = await put(rig(opts), HIDDEN, { n: 2 });
    await assertProblem(free.clone(), 429, "quota");
    assert.deepEqual(await snapshot(await put(withObj, HIDDEN, { n: 2 })), await snapshot(free));
  });
});

// A free path's PUT reads the ancestors to represent inherited properties, and answers 503 when that read or an
// ancestor's stored policy fails; the hidden path must answer 503 too, or the status separates the two.
describe("a non-reader's PUT answers 503 where the free path's ancestor read fails (#404)", () => {
  const decl = [{ pattern: "a/b/c", name: "color", inherit: true, default: "grey" }];
  const failing = (path: string) => (o: ObjectStore) =>
    ({
      ...o,
      getObject: (p: string) => {
        if (p === path) throw new Error("store down");
        return o.getObject(p);
      },
    }) as ObjectStore;

  const pairOf = async (mk: (hidden: boolean) => Promise<Rig>) => {
    const call = async (hidden: boolean) =>
      snapshot(await (await mk(hidden)).call("PUT", "/a/b/c", { as: "bob", body: { n: 2 } }));
    return { free: await call(false), hidden: await call(true) };
  };

  it("an ancestor whose stored policy cannot be parsed", async () => {
    const { free, hidden } = await pairOf(async (hid) => {
      const r = rig({ dataProperties: decl });
      await seed(r.inner, "/a/b", { members: { color: "blue" } });
      // A matcher this core does not know, as written by another server sharing the store.
      const stored = (await r.inner.getObject("/a/b")) as Stored;
      await r.inner.putObject?.(
        "/a/b",
        { ...stored, policy: { bogus: 1 } } as never,
        stored.version,
      );
      if (hid) await seed(r.inner, "/a/b/c", { owner: "alice", policy: OWNER_ONLY });
      return r;
    });
    assert.equal(free.status, 503, "the free path is the baseline");
    assert.deepEqual(hidden, free);
  });

  it("an ancestor whose read fails", async () => {
    const { free, hidden } = await pairOf(async (hid) => {
      const r = rig({ dataProperties: decl, objects: failing("/a/b") } as never);
      await seed(r.inner, "/a/b", { members: { color: "blue" } });
      if (hid) await seed(r.inner, "/a/b/c", { owner: "alice", policy: OWNER_ONLY });
      return r;
    });
    assert.equal(free.status, 503, "the free path is the baseline");
    assert.deepEqual(hidden, free);
  });
});

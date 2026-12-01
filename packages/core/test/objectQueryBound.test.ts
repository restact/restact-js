// ADR 0031 section 6: one call examines at most queryExaminedLimit (default 10,000) records, the reserved keys and the
// objects the caller may not read among them; past it the call refuses 501 unsupported-feature with a fixed detail, or,
// under path order after a row, returns a short page. Objects are written straight to the store.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem, makeCore } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import { refusal } from "./object.helpers.ts";
import {
  answer,
  as,
  ask,
  bulk,
  FULL,
  HOSTS,
  type Host,
  json,
  mk,
  num,
  OWN,
  type Page,
  paths,
  REFUSAL,
  seed,
  walk,
} from "./objectQuery.helpers.ts";

const LIMIT = 10_000;
const hidden = () => ({ policy: OWN });

// The 501 a refused call ends the invocation with, whatever the verb does after.
async function refused(res: Response, verb = ":v") {
  const body = await assertProblem(res, 501, "unsupported-feature");
  assert.equal(body.detail, REFUSAL);
  assert.equal(body.restact_verb, verb);
}

describe("path order (ADR 0031 section 6)", () => {
  for (const h of HOSTS) {
    it(`${h.name}: a run of 10,001 objects that give no row, then a readable one, refuses; a verb that catches it still ends 501`, async () => {
      const r = await mk(h);
      await bulk(r.inner, LIMIT + 1, (i) => `/pb/u${num(i)}`, hidden);
      await seed(r.inner, "/pb/z", {
        owner: "alice",
        members: { n: 1 },
        policy: { read: ["public"] },
      });
      for (const catches of [false, true]) {
        const res = await answer(r, "bob", async (o) => {
          if (!catches) return ask(o, { prefix: "pb/", limit: 5 });
          const e = await refusal(() => ask(o, { prefix: "pb/", limit: 5 }));
          return `caught ${e.code}`;
        });
        await refused(res);
      }
    });

    it(`${h.name}: reserved keys count as examined`, async () => {
      const r = await mk(h);
      await bulk(r.inner, LIMIT + 1, (i) => `/pb/@r${num(i)}`);
      await seed(r.inner, "/pb/z", {
        owner: "alice",
        members: { n: 1 },
        policy: { read: ["public"] },
      });
      await refused(await answer(r, "bob", (o) => ask(o, { prefix: "pb/" })));
    });

    it(`${h.name}: a readable object as the 10,000th examined is a row, not a refusal`, async () => {
      const r = await mk(h);
      await bulk(r.inner, 4999, (i) => `/pb/@r${num(i)}`);
      await bulk(r.inner, 5000, (i) => `/pb/u${num(i)}`, hidden);
      await seed(r.inner, "/pb/z", {
        owner: "alice",
        members: { n: 1 },
        policy: { read: ["public"] },
      });
      const page = await as<Page>(r, "bob", (o) => ask(o, { prefix: "pb/", limit: 5 }));
      assert.deepEqual(paths(page), ["pb/z"]);
    });

    it(`${h.name}: a readable object inside the first 10,000 gives a short page with a cursor at it, never at an unreadable object`, async () => {
      const r = await mk(h);
      await seed(r.inner, "/pb/0", {
        owner: "alice",
        members: { n: 1 },
        policy: { read: ["public"] },
      });
      await bulk(r.inner, LIMIT + 1, (i) => `/pb/u${num(i)}`, hidden);
      const page = await as<Page>(r, "bob", (o) => ask(o, { prefix: "pb/", limit: 5 }));
      assert.deepEqual(paths(page), ["pb/0"]);
      assert.equal(page.cursor?.path, "pb/0", "the cursor is the readable row's");
      // from there no candidate gives a row within the bound, so the call cannot advance and refuses
      const res = await answer(r, "bob", (o) =>
        ask(o, { prefix: "pb/", limit: 5, cursor: page.cursor as never }),
      );
      await refused(res);
    });

    it(`${h.name}: a readable row that does not match the predicate still advances the cursor`, async () => {
      const r = await mk(h);
      await bulk(r.inner, LIMIT + 1, (i) => `/pb/n${num(i)}`);
      await seed(r.inner, "/pb/zz", {
        owner: "alice",
        members: { n: 0 },
        policy: { read: ["public"] },
      });
      const out = await as<{ first: Page; rest: string[] }>(r, "bob", async (o) => {
        const first = await ask(o, { prefix: "pb/", predicate: ["n", "0"] });
        const rest = await walk(
          o,
          {
            prefix: "pb/",
            predicate: ["n", "0"],
            ...(first.cursor ? { cursor: first.cursor } : {}),
          },
          5,
        );
        return { first, rest: paths(rest.rows) };
      });
      assert.deepEqual(out.first.objects, [], "no match among the first 10,000");
      assert.equal(
        out.first.cursor?.path,
        `pb/n${num(LIMIT - 1)}`,
        "the 10,000th candidate it examined",
      );
      assert.deepEqual(out.rest, ["pb/zz"]);
    });
  }
});

describe("property order (ADR 0031 section 6)", () => {
  // 9,000 readable, the rest unreadable or reserved, so every kind of candidate counts toward the bound
  async function prefixOf(h: Host, total: number) {
    const r = await mk(h);
    await bulk(
      r.inner,
      9000,
      (i) => `/po/r${num(i)}`,
      (i) => ({ members: { n: i % 100 } }),
    );
    await bulk(r.inner, total - 9001, (i) => `/po/u${num(i)}`, hidden);
    await bulk(r.inner, 1, () => "/po/@x");
    return r;
  }

  for (const h of HOSTS) {
    it(`${h.name}: a prefix of 10,001 objects refuses, whatever the cursor, limit, direction or predicate`, async () => {
      const r = await prefixOf(h, LIMIT + 1);
      const variants = [
        { orderBy: "n", limit: 5 },
        { orderBy: "n", limit: 1 },
        { orderBy: "n", descending: true },
        { orderBy: "n", predicate: ["n", "3"] as [string, string] },
        { orderBy: "n", cursor: { orderValue: "n:50", path: "po/r04999" } },
        { orderBy: "n", cursor: { orderValue: "n:99", path: "po/zzzzz" } },
      ];
      for (const v of variants) {
        await refused(await answer(r, "bob", (o) => ask(o, { prefix: "po/", ...v })), ":v");
      }
    });

    it(`${h.name}: a prefix of 10,000 objects answers`, async () => {
      const r = await prefixOf(h, LIMIT);
      const page = await as<Page>(r, "bob", (o) =>
        ask(o, { prefix: "po/", orderBy: "n", limit: 5 }),
      );
      // n is i % 100, so the smallest five are n 0 at i 0, 100, 200, 300, 400
      assert.deepEqual(
        paths(page),
        [0, 100, 200, 300, 400].map((i) => `po/r${num(i)}`),
      );
      assert.notEqual(page.cursor, null);
    });
  }
});

describe("the refusal (ADR 0031 section 6)", () => {
  for (const h of FULL) {
    it(`${h.name}: buffered writes are dropped, the answer holds if the verb catches it, and the host answers the next call`, async () => {
      const r = await mk(h);
      await seed(r.inner, "/a/b", {
        owner: "alice",
        policy: { read: ["public"] },
        members: { n: 1 },
      });
      await bulk(r.inner, LIMIT + 1, (i) => `/po/u${num(i)}`, hidden);
      await put(r, "a/b:w");
      let caught = "";
      // alice owns a/b, so her writes are allowed and the refusal is what drops them
      const res = await answer(
        r,
        "alice",
        async (o) => {
          await o.set?.("n", json("9"));
          await o.set?.("m", json("1"));
          caught = (await refusal(() => ask(o, { prefix: "po/", orderBy: "n" }))).code;
          return "the verb's own answer";
        },
        "a/b:w",
      );
      assert.ok(caught !== "" && caught !== "ok", "the verb saw the call fail");
      await refused(res, ":w");
      assert.deepEqual((await r.inner.getObject("/a/b"))?.members, { n: 1 }, "nothing was stored");
      assert.equal((await answer(r, "alice", () => "up")).status, 200);
    });
  }
});

describe("queryExaminedLimit (ADR 0031 section 6)", () => {
  for (const bad of [
    0,
    1,
    9999,
    -1,
    10000.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "10000",
    null,
    true,
  ]) {
    it(`createCore refuses ${String(bad)} with a TypeError`, () => {
      assert.throws(() => makeCore({ queryExaminedLimit: bad } as never), TypeError);
    });
  }
  for (const ok of [undefined, 10000, 10001, 250000]) {
    it(`createCore takes ${String(ok)}`, () => {
      makeCore((ok === undefined ? {} : { queryExaminedLimit: ok }) as never);
    });
  }

  for (const h of FULL) {
    it(`${h.name}: a raised limit moves the bound`, async () => {
      for (const [extra, refuses] of [
        [11_999, false],
        [12_000, true],
      ] as const) {
        const r = await mk(h, { queryExaminedLimit: 12_000 } as never);
        await bulk(r.inner, extra, (i) => `/pb/u${num(i)}`, hidden);
        await seed(r.inner, "/pb/z", {
          owner: "alice",
          members: { n: 1 },
          policy: { read: ["public"] },
        });
        const res = await answer(r, "bob", (o) => ask(o, { prefix: "pb/", limit: 5 }));
        if (refuses) await refused(res);
        else {
          assert.equal(res.status, 200, "the 12,000th examined is the readable one");
          assert.deepEqual(paths((await res.json()) as Page), ["pb/z"]);
        }
      }
    });
  }
});

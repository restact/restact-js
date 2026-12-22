// ADR 0031 sections 4 to 6, the cases that pin the examined bound over ancestor reads, the end of a range, shared
// declarations, forged path-order cursors, the page budget under a property order, a store that lies about a page,
// and the code-point order of rows beside held writes.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore, Stored } from "../src/index.ts";
import { IN_PROCESS } from "./compose.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { NONE, objectRig, refusal } from "./object.helpers.ts";
import {
  answer,
  as,
  ask,
  bulk,
  type Cursor,
  EMPTY,
  FULL,
  HOSTS,
  json,
  mk,
  num,
  OWN,
  type Page,
  PUB,
  paths,
  REFUSAL,
  seed,
  text,
  walk,
} from "./objectQuery.helpers.ts";

const LIMIT = 10_000;
const hidden = () => ({ policy: OWN });
const INHERIT = [{ pattern: "ws", name: "color", inherit: true }];

async function refused(res: Response) {
  const body = await assertProblem(res, 501, "unsupported-feature");
  assert.equal(body.detail, REFUSAL);
}

// Each distinct ancestor record counts once toward the bound, found or not (section 6). Rows are ordered by a
// property so the call examines the whole prefix, and every candidate is readable, so each reads its ancestors.
describe("ancestor reads count toward the examined bound", () => {
  // Candidates /ws/g<i>/k each have an absent ancestor /ws/g<i> of their own; /ws is the one every row shares.
  async function tree(h: (typeof HOSTS)[number], distinct: number, sharing: number) {
    const r = await mk(h, { dataProperties: INHERIT });
    await seed(r.inner, "/ws", { owner: "alice", policy: PUB, members: { color: "red" } });
    await bulk(r.inner, distinct, (i) => `/ws/g${num(i)}/k`);
    // under /ws/g00000, whose record is read once however many candidates sit below it
    await bulk(r.inner, sharing, (i) => `/ws/g00000/x${num(i)}`);
    return r;
  }
  const rows = (o: Parameters<typeof ask>[0]) => ask(o, { prefix: "ws/", orderBy: "n", limit: 5 });

  for (const h of HOSTS) {
    it(`${h.name}: 5,000 candidates with 5,000 ancestors and one shared one pass 10,000 and refuse`, async () => {
      const r = await tree(h, 5000, 0);
      await refused(await answer(r, "bob", rows));
    });

    it(`${h.name}: exactly 10,000 reads, one ancestor shared by two candidates, answers; one more refuses`, async () => {
      // 4,999 + 1 candidates, 4,999 distinct ancestors + /ws = 10,000
      const exact = await tree(h, 4999, 1);
      const page = await as<Page>(exact, "bob", rows);
      assert.equal(page.objects.length, 5, "a page of rows");
      // one more candidate under the same ancestor reads nothing new, but is itself examined: 10,001
      const over = await tree(h, 4999, 2);
      await refused(await answer(over, "bob", rows));
    });

    it(`${h.name}: a verb that catches the refusal still ends 501`, async () => {
      const r = await tree(h, 5000, 0);
      const res = await answer(r, "bob", async (o) => {
        const e = await refusal(() => rows(o));
        return `caught ${e.code}`;
      });
      await refused(res);
    });
  }
});

// A call never examines more than the bound, ancestors included, in path order too (section 6): the row whose
// ancestor reads would cross it is not returned.
describe("path order stops where the ancestor reads would cross the bound", () => {
  // Hidden fillers sort first, so the readable rows' reads start at a known count.
  async function filled(h: (typeof HOSTS)[number], fillers: number, readable: string[]) {
    const r = await mk(h, { dataProperties: INHERIT });
    await seed(r.inner, "/ws", { owner: "alice", policy: PUB, members: { color: "red" } });
    await bulk(r.inner, fillers, (i) => `/ws/a${num(i)}`, hidden);
    for (const p of readable)
      await seed(r.inner, `/${p}`, { owner: "alice", policy: PUB, members: { n: 1 } });
    return r;
  }
  for (const h of HOSTS) {
    it(`${h.name}: with an earlier row the page is short, with the cursor at the last row returned`, async () => {
      // 9,996 fillers, then z1/k: 9,997 examined, ancestors /ws/z1 and /ws: 9,999. z2/k: 10,000, its ancestor 10,001.
      const r = await filled(h, LIMIT - 4, ["ws/z1/k", "ws/z2/k"]);
      const out = await as<{ first: Page; second: Page }>(r, "bob", async (o) => {
        const first = await ask(o, { prefix: "ws/" });
        return {
          first,
          second: await ask(o, {
            prefix: "ws/",
            ...(first.cursor ? { cursor: first.cursor } : {}),
          }),
        };
      });
      assert.deepEqual(paths(out.first), ["ws/z1/k"]);
      assert.deepEqual(out.first.cursor, { orderValue: "s:ws/z1/k", path: "ws/z1/k" });
      assert.deepEqual(
        paths(out.second),
        ["ws/z2/k"],
        "the next call, a fresh count, gives the next row",
      );
      assert.equal(out.second.cursor, null);
    });

    it(`${h.name}: a row whose reads land exactly on the bound is returned, with no cursor at the end`, async () => {
      // 9,997 fillers, z1/k: 9,998, ancestors /ws/z1 and /ws: 10,000
      const r = await filled(h, LIMIT - 3, ["ws/z1/k"]);
      const page = await as<Page>(r, "bob", (o) => ask(o, { prefix: "ws/" }));
      assert.deepEqual(paths(page), ["ws/z1/k"]);
      assert.equal(page.cursor, null);
    });

    it(`${h.name}: with no row before it, a row whose ancestor reads cross the bound refuses, caught or not`, async () => {
      // 9,998 fillers, z1/k: 9,999, ancestors /ws/z1: 10,000 and /ws: 10,001
      const r = await filled(h, LIMIT - 2, ["ws/z1/k"]);
      await refused(await answer(r, "bob", (o) => ask(o, { prefix: "ws/" })));
      const caught = await answer(r, "bob", async (o) => {
        const e = await refusal(() => ask(o, { prefix: "ws/" }));
        return `caught ${e.code}`;
      });
      await refused(caught);
    });
  }
});

describe("a page that fills exactly at the end of the range has no cursor", () => {
  for (const h of HOSTS) {
    it(`${h.name}: path order, property order and descending order, and the scan's own page size`, async () => {
      const r = await mk(h);
      for (const i of [1, 2, 3])
        await seed(r.inner, `/ex/${i}`, { owner: "alice", policy: PUB, members: { n: i } });
      await bulk(r.inner, 100, (i) => `/ex2/${num(i)}`);
      await bulk(r.inner, 101, (i) => `/ex3/${num(i)}`);
      const out = await as<Record<string, Page>>(r, "bob", async (o) => ({
        path3: await ask(o, { prefix: "ex/", limit: 3 }),
        path2: await ask(o, { prefix: "ex/", limit: 2 }),
        prop3: await ask(o, { prefix: "ex/", orderBy: "n", limit: 3 }),
        prop2: await ask(o, { prefix: "ex/", orderBy: "n", limit: 2 }),
        desc3: await ask(o, { prefix: "ex/", descending: true, limit: 3 }),
        desc2: await ask(o, { prefix: "ex/", descending: true, limit: 2 }),
        hundred: await ask(o, { prefix: "ex2/", limit: 100 }),
        hundredOne: await ask(o, { prefix: "ex3/", limit: 100 }),
      }));
      for (const k of ["path3", "prop3", "desc3"]) {
        assert.equal(out[k]?.objects.length, 3, k);
        assert.equal(out[k]?.cursor, null, `${k}: nothing remains, so no cursor`);
      }
      // the control: the same call stopped one row short has a cursor at its last row
      assert.equal(out.path2?.cursor?.path, "ex/2");
      assert.equal(out.prop2?.cursor?.path, "ex/2");
      assert.equal(out.desc2?.cursor?.path, "ex/2");
      assert.equal(out.hundred?.objects.length, 100);
      assert.equal(out.hundred?.cursor, null, "exactly a full page of the range");
      assert.equal(out.hundredOne?.objects.length, 100);
      assert.equal(out.hundredOne?.cursor?.path, "ex3/00099", "one more object remains");
    });
  }
});

// Shared declarations keep one record per pattern; its acl alone decides who reads, and the owner is no exception
// for a name whose acl refuses everyone but the owner (shape-at lists the same names).
describe("rows match get-at for a shared declaration", () => {
  const DECLS = [
    { pattern: "p/q", name: "count", scope: "shared" },
    { pattern: "p/q", name: "hidden", scope: "shared", acl: { read: ["owner"] } },
  ];
  for (const h of HOSTS) {
    for (const who of ["bob", "alice"]) {
      it(`${h.name}, ${who}: the public shared value is a property, the owner-only one is not`, async () => {
        const r = await mk(h, { dataProperties: DECLS });
        await seed(r.inner, "/p/q", { owner: "alice", policy: PUB, members: { open: "y" } });
        await seed(r.inner, "/@shared/p/q", { owner: null, members: { count: 7, hidden: 1 } });
        const out = await as<{ page: Page; count: unknown; hidden: unknown }>(
          r,
          who,
          async (o) => ({
            page: await ask(o, { prefix: "p/" }),
            count: await o.getAt?.("p/q", "count"),
            hidden: await o.getAt?.("p/q", "hidden"),
          }),
        );
        assert.deepEqual(out.count, json("7"), "premise: get-at reads the shared value");
        assert.equal(out.hidden, NONE, "premise: get-at reads none of the owner-only one");
        assert.deepEqual(paths(out.page), ["p/q"]);
        assert.deepEqual(out.page.objects[0]?.properties, [
          ["count", json("7")],
          ["open", text("y")],
        ]);
      });
    }
  }
});

// A cursor is a (order-value, path) position; under path order a row's position is its own path twice, so a forged
// cursor whose two parts differ shows the rows strictly after that pair, and none a walk from the start would not show.
describe("a forged path-order cursor shows only the rows after its position", () => {
  const CASES: [string, Cursor, string[]][] = [
    [
      "order-value before the path",
      { orderValue: "s:fc/b", path: "fc/d" },
      ["fc/c", "fc/d", "fc/e"],
    ],
    ["order-value after the path", { orderValue: "s:fc/d", path: "fc/b" }, ["fc/d", "fc/e"]],
    ["the two equal", { orderValue: "s:fc/b", path: "fc/b" }, ["fc/c", "fc/d", "fc/e"]],
    [
      "the same order-value, a lower path",
      { orderValue: "s:fc/c", path: "fc/a" },
      ["fc/c", "fc/d", "fc/e"],
    ],
    ["an order-value past every row", { orderValue: "s:fc/zz", path: "fc/a" }, []],
    [
      "an order-value before every row",
      { orderValue: "s:fc/", path: "fc/e" },
      ["fc/a", "fc/b", "fc/c", "fc/d", "fc/e"],
    ],
  ];
  for (const h of HOSTS) {
    it(`${h.name}: every case, and never a row the walk from the start lacks`, async () => {
      const r = await mk(h);
      for (const p of ["a", "b", "c", "d", "e"])
        await seed(r.inner, `/fc/${p}`, { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, "/fc/c0", { owner: "alice", policy: OWN, members: { n: 1 } });
      await seed(r.inner, "/fc/@r", { owner: "alice", policy: PUB, members: { n: 1 } });
      const out = await as<{ all: string[]; got: string[][] }>(r, "bob", async (o) => ({
        all: paths((await walk(o, { prefix: "fc/" })).rows),
        got: await Promise.all(
          CASES.map(async ([, cursor]) => paths(await ask(o, { prefix: "fc/", cursor }))),
        ),
      }));
      assert.deepEqual(
        out.all,
        ["fc/a", "fc/b", "fc/c", "fc/d", "fc/e"],
        "premise: the walk shows the readable rows",
      );
      CASES.forEach(([name, , want], i) => {
        assert.deepEqual(out.got[i], want, name);
        for (const p of out.got[i] ?? [])
          assert.ok(out.all.includes(p), `${name}: ${p} is not in the walk`);
      });
    });
  }
});

describe("the 4 MiB page budget under a property order", () => {
  const MiB = 1024 * 1024;
  const big = (mib: number) => "x".repeat(Math.round(mib * MiB));
  for (const h of HOSTS) {
    it(`${h.name}: a page stops before a row that would pass 4 MiB, its cursor at the last row`, async () => {
      const r = await mk(h, { maxObjectBytes: 8 * MiB });
      for (let i = 1; i <= 5; i++)
        await seed(r.inner, `/bo/${i}`, {
          owner: "alice",
          policy: PUB,
          members: { n: i, big: big(1.5) },
        });
      const out = await as<{ first: Page; all: string[] }>(r, "bob", async (o) => ({
        first: await ask(o, { prefix: "bo/", orderBy: "n" }),
        all: paths((await walk(o, { prefix: "bo/", orderBy: "n" })).rows),
      }));
      assert.deepEqual(paths(out.first), ["bo/1", "bo/2"]);
      assert.deepEqual(out.first.cursor, { orderValue: "n:2", path: "bo/2" });
      assert.deepEqual(
        out.all,
        ["bo/1", "bo/2", "bo/3", "bo/4", "bo/5"],
        "each once across the pages",
      );
    });

    for (const descending of [false, true]) {
      it(`${h.name}: a row that alone passes the budget is still the page's one row, ${descending ? "descending" : "ascending"}`, async () => {
        const r = await mk(h, { maxObjectBytes: 8 * MiB });
        // the big row sorts first in the direction asked
        const bigN = descending ? 2 : 1;
        await seed(r.inner, "/bs/0", {
          owner: "alice",
          policy: PUB,
          members: { n: bigN, big: big(5) },
        });
        await seed(r.inner, "/bs/1", { owner: "alice", policy: PUB, members: { n: 3 - bigN } });
        const out = await as<{ first: Page; all: string[] }>(r, "bob", async (o) => ({
          first: await ask(o, { prefix: "bs/", orderBy: "n", descending }),
          all: paths((await walk(o, { prefix: "bs/", orderBy: "n", descending })).rows),
        }));
        assert.deepEqual(paths(out.first), ["bs/0"], "a page is never empty while rows remain");
        assert.ok(out.first.cursor, "the other row remains");
        assert.deepEqual(out.all, ["bs/0", "bs/1"]);
      });
    }
  }
});

// The core does not trust the store's page (section 6): a page past what was asked, or one that is empty and says more,
// is a failed read, and the scan is asked for no more than the bound leaves.
describe("a store that lies about a page", () => {
  type Item = { path: string; object: Stored };
  const OBJ: Stored = { owner: "alice", policy: PUB, members: { n: 1 }, version: "1" } as Stored;
  const FAB = (n: number, from = 0): Item[] =>
    Array.from({ length: n }, (_, i) => ({ path: `/lz/${num(from + i, 4)}`, object: OBJ }));
  const wrap =
    (f: (asked: number, call: number) => { items: Item[]; more: boolean }) =>
    (i: ObjectStore): ObjectStore => {
      let call = 0;
      return { ...i, scan: (_p, _a, limit) => f(limit, call++) } as ObjectStore;
    };

  for (const h of HOSTS) {
    it(`${h.name}: a page with more items than asked is a 503 and no rows`, async () => {
      const r = await mk(h, { objects: wrap((asked) => ({ items: FAB(asked + 1), more: false })) });
      let seen: Page | undefined;
      const res = await answer(r, "bob", async (o) => {
        seen = await ask(o, { prefix: "lz/" });
        return "fine";
      });
      assert.deepEqual(seen, EMPTY);
      await assertProblem(res, 503, "unavailable");
    });

    it(`${h.name}: an empty page that says more is a 503 without asking again`, async () => {
      let calls = 0;
      // a spinning core would call forever: after six calls the store admits the end, and the count shows the spin
      const r = await mk(h, {
        objects: wrap(() => {
          calls++;
          return { items: [], more: calls <= 5 };
        }),
      });
      let seen: Page | undefined;
      const res = await answer(r, "bob", async (o) => {
        seen = await ask(o, { prefix: "lz/" });
        return "fine";
      });
      assert.ok(calls >= 1, "the scan was called (the intercept fired)");
      assert.ok(calls <= 2, `the core asked ${calls} times`);
      assert.deepEqual(seen, EMPTY);
      await assertProblem(res, 503, "unavailable");
    });

    for (const order of [undefined, "n"] as const) {
      it(`${h.name}: no scan is asked for more than the bound leaves, ${order ? "ordered by n" : "in path order"}`, async () => {
        const asks: { limit: number; got: number }[] = [];
        const r = await mk(h, {
          objects: (i) =>
            ({
              ...i,
              scan: (p, a, limit, o) => {
                const real = i.scan?.(p, a, limit, o) as { items: unknown[] };
                asks.push({ limit, got: real.items.length });
                return real;
              },
            }) as ObjectStore,
        });
        await bulk(r.inner, LIMIT + 10, (i) => `/lb/u${num(i)}`, hidden);
        await refused(
          await answer(r, "bob", (o) =>
            ask(o, { prefix: "lb/", ...(order ? { orderBy: order } : {}) }),
          ),
        );
        assert.ok(asks.length >= 2, "the scan paged (the intercept fired)");
        let examined = 0;
        for (const a of asks) {
          assert.ok(a.limit >= 1, "a scan asks for at least one");
          assert.ok(
            a.limit <= Math.max(1, LIMIT - examined),
            `asked ${a.limit} with ${examined} examined`,
          );
          examined += a.got;
        }
        assert.ok(examined <= LIMIT + 1, `the store handed over ${examined} records`);
      });
    }
  }
});

// Held writes are no candidates (section 4), so only the stored keys are merged, and they sort by code point: U+E000
// before U+1F600, though not by UTF-16 unit.
describe("held keys are no candidates beside stored ones in code-point order", () => {
  const E000 = String.fromCodePoint(0xe000);
  const EMOJI = String.fromCodePoint(0x1f600);
  for (const h of FULL) {
    it(`${h.name}: a held path between two stored ones is not a row, and a held overwrite keeps the stored value`, async () => {
      const r = objectRig({ ...(h.pool ? {} : { flags: IN_PROCESS }), http: true });
      await seed(r.inner, "/a/b", { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, "/cp/a", { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, `/cp/${EMOJI}`, { owner: "alice", policy: PUB, members: { n: 1 } });
      const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
      assert.equal(d.status, 201, await d.clone().text());
      r.use(async (o) => {
        await o.setAt?.(`cp/${EMOJI}`, "n", json("3"));
        await o.setAt?.(`cp/${E000}`, "n", json("2"));
        return ask(o, { prefix: "cp/" });
      });
      const res = await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
      assert.equal(res.status, 200, await res.clone().text());
      const page = (await res.json()) as Page;
      assert.deepEqual(
        page.objects.map((x) => [x.path, x.properties]),
        ["cp/a", `cp/${EMOJI}`].map((k) => [k, [["n", json("1")]]]),
      );
      assert.equal(page.cursor, null);
    });
  }
});

// The bound reached after a readable candidate that gave no row (it failed the predicate) is still a short page with a
// cursor at that candidate, never a refusal: the row need not match (section 6).
describe("path order at the bound after a readable candidate", () => {
  async function filled(h: (typeof HOSTS)[number], fillers: number, objs: [string, number][]) {
    const r = await mk(h, { dataProperties: INHERIT });
    await seed(r.inner, "/ws", { owner: "alice", policy: PUB, members: { color: "red" } });
    await bulk(r.inner, fillers, (i) => `/ws/a${num(i)}`, hidden);
    for (const [p, n] of objs)
      await seed(r.inner, `/${p}`, { owner: "alice", policy: PUB, members: { n } });
    return r;
  }
  for (const h of HOSTS) {
    it(`${h.name}: a readable candidate that failed the predicate, then an overrun, is an empty page with the cursor at it`, async () => {
      // 9,997 fillers, y0: 9,998 and /ws: 9,999 (no row, n is 1). z1/k: 10,000, its ancestor /ws/z1: 10,001.
      const r = await filled(h, LIMIT - 3, [
        ["ws/y0", 1],
        ["ws/z1/k", 2],
      ]);
      const page = await as<Page>(r, "bob", (o) =>
        ask(o, { prefix: "ws/", predicate: ["n", "2"] }),
      );
      assert.deepEqual(page.objects, []);
      assert.deepEqual(page.cursor, { orderValue: "s:ws/y0", path: "ws/y0" });
    });

    it(`${h.name}: the cursor is at the last readable candidate, not at the last row returned`, async () => {
      // 9,996 fillers, y0 (a row): 9,997 and /ws: 9,998; y1 (no row): 9,999; z1/k: 10,000, /ws/z1: 10,001.
      const r = await filled(h, LIMIT - 4, [
        ["ws/y0", 2],
        ["ws/y1", 1],
        ["ws/z1/k", 2],
      ]);
      const page = await as<Page>(r, "bob", (o) =>
        ask(o, { prefix: "ws/", predicate: ["n", "2"] }),
      );
      assert.deepEqual(paths(page), ["ws/y0"]);
      assert.deepEqual(page.cursor, { orderValue: "s:ws/y1", path: "ws/y1" });
    });
  }
});

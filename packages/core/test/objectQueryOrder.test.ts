// ADR 0031 section 5: the order, the predicate and the limit of a query page, on the pool and in process, under
// full and read. Every query is bob's, who may not read the decoys or alice's `hid` property.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  as,
  ask,
  bulk,
  CP_PATHS,
  DECOYS,
  HOSTS,
  mk,
  ORDER,
  ORDER_DECLS,
  ORDER_PATHS,
  type Page,
  PUB,
  paths,
  pv,
  seed,
  seedOrder,
  text,
  walk,
} from "./objectQuery.helpers.ts";

const reversed = <T>(a: T[]) => [...a].reverse();
const SORTED_PATHS = [...ORDER_PATHS].sort();

async function ordered(h: (typeof HOSTS)[number]) {
  const r = await mk(h, { dataProperties: ORDER_DECLS });
  await seedOrder(r.inner);
  return r;
}

describe("the fixture is what the order tests assume", () => {
  it("bob reads every item's v and none of the decoys", async () => {
    const r = await mk(HOSTS[0] as (typeof HOSTS)[number]);
    await seedOrder(r.inner);
    const out = await as<unknown[]>(r, "bob", (o) => [
      ...ORDER.map((i) => o.getAt?.(i.path, "v")),
      ...DECOYS.map((p) => o.getAt?.(p, "v")),
    ]);
    const want = ORDER.map((i) => (i.members.v === undefined ? "<none>" : pv(i.members.v)));
    assert.deepEqual(out, [...want, "<none>", "<none>"]);
  });
});

describe("order by a property (ADR 0031 section 5)", () => {
  for (const h of HOSTS) {
    it(`${h.name}: type rank, code point strings, numbers, false before true, path tie-break; each row's order-value`, async () => {
      const r = await ordered(h);
      const page = await as<Page>(r, "bob", (o) => ask(o, { prefix: "o/", orderBy: "v" }));
      assert.deepEqual(paths(page), ORDER_PATHS);
      assert.deepEqual(
        page.objects.map((x) => x.orderValue),
        ORDER.map((i) => i.ov),
      );
      assert.equal(page.cursor, null, "all sixteen fit one page");
    });

    it(`${h.name}: descending reverses everything, ties included`, async () => {
      const r = await ordered(h);
      const page = await as<Page>(r, "bob", (o) =>
        ask(o, { prefix: "o/", orderBy: "v", descending: true }),
      );
      assert.deepEqual(paths(page), reversed(ORDER_PATHS));
    });

    it(`${h.name}: with no order-by the path orders, ascending and descending, by code point`, async () => {
      const r = await ordered(h);
      const out = await as<{ up: Page; down: Page }>(r, "bob", async (o) => ({
        up: await ask(o, { prefix: "o/" }),
        down: await ask(o, { prefix: "o/", descending: true }),
      }));
      assert.deepEqual(paths(out.up), SORTED_PATHS);
      assert.deepEqual(paths(out.down), reversed(SORTED_PATHS));
      assert.deepEqual(
        out.up.objects.map((x) => x.orderValue),
        SORTED_PATHS.map((p) => text(p)),
      );
    });

    it(`${h.name}: a key that sorts after by UTF-16 unit sorts first by code point, and the path breaks a tie by code point`, async () => {
      const r = await ordered(h);
      const out = await as<{ byPath: Page; tie: Page; tieDown: Page }>(r, "bob", async (o) => ({
        byPath: await ask(o, { prefix: "cp/" }),
        tie: await ask(o, { prefix: "cp/", orderBy: "v" }),
        tieDown: await ask(o, { prefix: "cp/", orderBy: "v", descending: true }),
      }));
      assert.deepEqual(paths(out.byPath), CP_PATHS, "U+E000 before U+1F600");
      assert.deepEqual(paths(out.tie), CP_PATHS);
      assert.deepEqual(paths(out.tieDown), reversed(CP_PATHS));
    });

    it(`${h.name}: an absent order-by name orders as text(""), which is path order`, async () => {
      const r = await ordered(h);
      const page = await as<Page>(r, "bob", (o) => ask(o, { prefix: "o/", orderBy: "nope" }));
      assert.deepEqual(paths(page), SORTED_PATHS);
      assert.ok(
        page.objects.every((x) => JSON.stringify(x.orderValue) === JSON.stringify(text(""))),
      );
    });

    it(`${h.name}: a property the caller may not read orders as text(""), and its owner's order differs`, async () => {
      const r = await ordered(h);
      const bob = await as<Page>(r, "bob", (o) => ask(o, { prefix: "h/", orderBy: "hid" }));
      assert.deepEqual(paths(bob), ["h/a", "h/b", "h/c"]);
      assert.deepEqual(
        bob.objects.map((x) => x.orderValue),
        [text(""), text(""), text("")],
      );
      const alice = await as<Page>(r, "alice", (o) => ask(o, { prefix: "h/", orderBy: "hid" }));
      assert.deepEqual(paths(alice), ["h/b", "h/c", "h/a"], "premise: alice orders on hid");
      assert.deepEqual(
        alice.objects.map((x) => x.orderValue),
        [text("a"), text("m"), text("z")],
      );
    });

    for (const name of ["$k", "@x"]) {
      it(`${h.name}: the reserved name ${name} orders as text("") even for the object's owner`, async () => {
        const r = await ordered(h);
        for (const who of ["bob", "alice"]) {
          const page = await as<Page>(r, who, (o) => ask(o, { prefix: "r/", orderBy: name }));
          assert.deepEqual(paths(page), ["r/a", "r/b"], who);
        }
      });
    }

    it(`${h.name}: no decoy is ever a row, whatever the order`, async () => {
      const r = await ordered(h);
      const out = await as<string[][]>(r, "bob", async (o) => [
        paths(await ask(o, { prefix: "o/", orderBy: "v" })),
        paths(await ask(o, { prefix: "o/", orderBy: "v", descending: true })),
        paths(await ask(o, { prefix: "o/" })),
        paths((await walk(o, { prefix: "o/", orderBy: "v", limit: 3 })).rows),
      ]);
      assert.ok(
        out.every((x) => x.length > 0),
        "each query gave rows (the intercept fired)",
      );
      for (const p of out.flat()) assert.ok(!DECOYS.includes(p), `${p} is a decoy`);
    });
  }
});

// The predicate is one key == literal applied to the readable value (ADR 0031 section 5).
const PRED: Record<string, Record<string, unknown>> = {
  "pr/1": { s: "abc", n: 5 },
  "pr/2": { s: "ABC", n: "5" },
  "pr/3": { n: 50, b: true, a: [1, 2], o: { b: 1, a: 2 } },
  "pr/4": { n: 1e21 },
  "pr/5": { n: "five", b: "true" },
  "pr/6": { s: '"abc"' },
  "pr/7": { hid: "z", n: 0 },
};
const MATCHES: [string, [string, string], string[], string][] = [
  ["a string, byte for byte", ["s", "abc"], ["pr/1"], "bob"],
  ["a string, case sensitive", ["s", "ABC"], ["pr/2"], "bob"],
  ["a string never matches its json form", ["s", '"abc"'], ["pr/6"], "bob"],
  ["a number or the string of its digits", ["n", "5"], ["pr/1", "pr/2"], "bob"],
  ["a literal parsed as json, spaces ignored", ["n", " 5 "], ["pr/1"], "bob"],
  ["5.0 is the number 5", ["n", "5.0"], ["pr/1"], "bob"],
  ["5e0 is the number 5", ["n", "5e0"], ["pr/1"], "bob"],
  ["50 is not 5", ["n", "50"], ["pr/3"], "bob"],
  ["1e21 as written", ["n", "1e21"], ["pr/4"], "bob"],
  ["1e21 as digits is the same canonical json", ["n", "1000000000000000000000"], ["pr/4"], "bob"],
  ["a boolean, or the string true", ["b", "true"], ["pr/3", "pr/5"], "bob"],
  ["an array, spaces ignored", ["a", "[1, 2]"], ["pr/3"], "bob"],
  ["an array, order matters", ["a", "[2,1]"], [], "bob"],
  ["an object, keys in any order", ["o", '{"a":2,"b":1}'], ["pr/3"], "bob"],
  ["an object written in the stored key order", ["o", '{ "b": 1, "a": 2 }'], ["pr/3"], "bob"],
  ["a literal that does not parse matches strings only", ["n", "five"], ["pr/5"], "bob"],
  ["a broken json literal matches no object", ["o", "{bad"], [], "bob"],
  ["a property bob may not read never matches", ["hid", "z"], [], "bob"],
  ["the same property matches for its owner", ["hid", "z"], ["pr/7"], "alice"],
  ["a reserved $ name never matches", ["$k", "z"], [], "alice"],
  ["a reserved @ name never matches", ["@x", "z"], [], "alice"],
  ["an absent key never matches, even the empty literal", ["nope", ""], [], "bob"],
  ["an absent key never matches", ["nope", "x"], [], "bob"],
];

describe("predicate (ADR 0031 section 5)", () => {
  for (const h of HOSTS) {
    it(`${h.name}: each literal matches what ADR 0031 says`, async () => {
      const r = await mk(h, {
        dataProperties: [{ pattern: "pr", name: "hid", acl: { read: ["owner"] } }],
      });
      for (const [p, members] of Object.entries(PRED)) {
        await seed(r.inner, `/${p}`, { owner: "alice", policy: PUB, members: members as never });
      }
      await seed(r.inner, "/pr/8", {
        owner: "alice",
        policy: PUB,
        members: { $k: "z", "@x": "z", n: 0 } as never,
      });
      for (const [name, predicate, want, who] of MATCHES) {
        const page = await as<Page>(r, who, (o) => ask(o, { prefix: "pr/", predicate }));
        assert.deepEqual(paths(page), want, `${who}: ${name}`);
      }
    });
  }
});

describe("limit (ADR 0031 section 5)", () => {
  // 0 is the largest page, as the WIT's `limit` says; below 0 is 1.
  const CASES: [number, number][] = [
    [0, 100],
    [-3, 1],
    [1, 1],
    [5, 5],
    [100, 100],
    [101, 100],
    [4294967295, 100],
  ];
  for (const h of HOSTS) {
    it(`${h.name}: the effective limit is 1 to 100, 0 or none is 100, and a cursor says more remain`, async () => {
      const r = await mk(h);
      await bulk(r.inner, 150, (i) => `/l/${String(i).padStart(3, "0")}`);
      const out = await as<Record<string, Page>>(r, "bob", async (o) => {
        const res: Record<string, Page> = {};
        for (const [limit] of CASES) {
          res[`path ${limit}`] = await ask(o, { prefix: "l/", limit });
          res[`n ${limit}`] = await ask(o, { prefix: "l/", orderBy: "n", limit });
        }
        // No limit at all: `ask` would fill one in, so call the import directly.
        const q = o.query as (...x: unknown[]) => unknown;
        for (const [k, orderBy] of [
          ["path", undefined],
          ["n", "n"],
        ] as const)
          res[`${k} none`] = (await q(
            "l/",
            orderBy,
            false,
            undefined,
            undefined,
            undefined,
          )) as Page;
        return res;
      });
      for (const k of ["path", "n"]) {
        const p = out[`${k} none`] as Page;
        assert.equal(p.objects.length, 100, `${k} order, no limit`);
        assert.notEqual(p.cursor, null, `${k} order, no limit: 150 rows, so more remain`);
      }
      for (const [limit, count] of CASES) {
        for (const k of ["path", "n"]) {
          const p = out[`${k} ${limit}`] as Page;
          assert.equal(p.objects.length, count, `${k} order, limit ${limit}`);
          assert.notEqual(p.cursor, null, `${k} order, limit ${limit}: 150 rows, so more remain`);
        }
      }
    });

    it(`${h.name}: 150 rows in pages of 100 are 100 and 50, each once`, async () => {
      const r = await mk(h);
      await bulk(r.inner, 150, (i) => `/l/${String(i).padStart(3, "0")}`);
      const w = await as<{ sizes: number[]; paths: string[] }>(r, "bob", async (o) => {
        const x = await walk(o, { prefix: "l/", limit: 4294967295 });
        return {
          sizes: x.pages.filter((p) => p.objects.length > 0).map((p) => p.objects.length),
          paths: paths(x.rows),
        };
      });
      assert.deepEqual(w.sizes, [100, 50]);
      assert.deepEqual(
        w.paths,
        Array.from({ length: 150 }, (_, i) => `l/${String(i).padStart(3, "0")}`),
      );
    });
  }
});

describe("the 4 MiB page budget (ADR 0031 section 5)", () => {
  const MiB = 1024 * 1024;
  const big = (mib: number) => "x".repeat(Math.round(mib * MiB));
  for (const h of HOSTS) {
    it(`${h.name}: a page stops before a row that would pass 4 MiB`, async () => {
      const r = await mk(h, { maxObjectBytes: 8 * MiB });
      for (let i = 1; i <= 5; i++) {
        await seed(r.inner, `/bg/${i}`, {
          owner: "alice",
          policy: PUB,
          members: { big: big(1.5) },
        });
      }
      const out = await as<{ n: number; cursor: string | null; all: string[] }>(
        r,
        "bob",
        async (o) => {
          const p = await ask(o, { prefix: "bg/" });
          const w = await walk(o, { prefix: "bg/" });
          return { n: p.objects.length, cursor: p.cursor?.path ?? null, all: paths(w.rows) };
        },
      );
      assert.equal(out.n, 2, "two 1.5 MiB rows fit, a third would pass 4 MiB");
      assert.equal(out.cursor, "bg/2");
      assert.deepEqual(
        out.all,
        ["bg/1", "bg/2", "bg/3", "bg/4", "bg/5"],
        "each once across the pages",
      );
    });

    it(`${h.name}: a page holds a row that alone passes the budget, so paging never stalls`, async () => {
      const r = await mk(h, { maxObjectBytes: 8 * MiB });
      await seed(r.inner, "/bg/0", { owner: "alice", policy: PUB, members: { big: big(5) } });
      await seed(r.inner, "/bg/1", { owner: "alice", policy: PUB, members: { n: 1 } });
      const out = await as<{ first: string[]; all: string[] }>(r, "bob", async (o) => ({
        first: paths(await ask(o, { prefix: "bg/" })),
        all: paths((await walk(o, { prefix: "bg/" })).rows),
      }));
      assert.deepEqual(out.first, ["bg/0"]);
      assert.deepEqual(out.all, ["bg/0", "bg/1"]);
    });
  }
});

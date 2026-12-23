// ADR 0031 sections 3 and 5: the prefix grammar, the cursor (its encoding, a forged one, an undecodable one, the paths it
// may name) and paging over many objects. A stub runner over a real core, on the pool and in process, under full and
// read. Every query is bob's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { refusal } from "./object.helpers.ts";
import {
  answer,
  as,
  ask,
  bulk,
  type Cursor,
  EMPTY,
  HOSTS,
  mk,
  num,
  ORDER,
  ORDER_DECLS,
  ORDER_PATHS,
  OWN,
  type Page,
  PREFIX_REFUSAL,
  PUB,
  paths,
  refusedPrefix,
  seed,
  seedOrder,
  storeCalls,
  walk,
} from "./objectQuery.helpers.ts";

const MAX = 32; // maxPathBytes of the prefix tests
const cut = (n: number) => String.fromCharCode(n);
const SORTED_PATHS = [...ORDER_PATHS].sort();
const idx = (p: string) => ORDER_PATHS.indexOf(p);

describe("the prefix grammar (ADR 0031 section 3)", () => {
  const TREE = ["top", "ws/1", "ws/1/a", "ws/1/b/c", "ws/10/x", "ws/2/z"];
  const FOUND: [string, string[]][] = [
    ["", TREE],
    ["ws/", ["ws/1", "ws/1/a", "ws/1/b/c", "ws/10/x", "ws/2/z"]],
    ["ws/1/", ["ws/1/a", "ws/1/b/c"]],
    ["ws/1/b/", ["ws/1/b/c"]],
    ["ws/10/", ["ws/10/x"]],
    ["WS/", []],
    ["nope/", []],
    ["ws/a@b/", []],
    [`${"a".repeat(MAX - 1)}/`, []],
    [`${"a".repeat(MAX)}/`, []],
    // one leading "/" is read as absent: the same rows, and no row's path has one
    ["/", TREE],
    ["/ws/1/", ["ws/1/a", "ws/1/b/c"]],
    ["/ws/10/", ["ws/10/x"]],
  ];
  // The longest prefixes a path of MAX bytes can begin with, in characters and in bytes, reach the store. The leading
  // "/" is not counted.
  const READS = [
    "ws/a@b/",
    `${"a".repeat(MAX - 2)}/`,
    `${"é".repeat(15)}/`,
    "/ws/1/",
    `/${"a".repeat(MAX - 2)}/`,
  ];
  // No path of MAX bytes is longer than these, so none can be under them.
  const TOO_LONG = [
    `${"a".repeat(MAX - 1)}/`,
    `${"a".repeat(MAX)}/`,
    `/${"a".repeat(MAX)}/`,
    `${"é".repeat(16)}/`,
    `{${"a".repeat(MAX)}}/`,
    "ab/".repeat(100_000),
  ];
  const MALFORMED = [
    "//ws/1/",
    "///",
    "/ws/1",
    "ws/1",
    "ws",
    "ws//1/",
    "ws/1//",
    "//",
    "@x/",
    "ws/@x/",
    "ws/@/",
    `ws/${cut(0)}/`,
    `ws/${cut(0xd800)}/`,
    `ws/${cut(0xdc00)}${cut(0xd800)}/`,
    // the form is judged at any length
    "a".repeat(MAX + 1),
    `${"a".repeat(MAX)}//`,
    `${"a".repeat(MAX)}/@x/`,
    `${"a".repeat(MAX)}/../`,
    `${"a".repeat(MAX)}:b/`,
    "./",
    "../",
    "ws/./",
    "ws/../",
    "a:b/",
    "ws/a:b/",
    5 as unknown as string,
    {} as unknown as string,
  ];

  for (const h of HOSTS) {
    it(`${h.name}: the empty prefix finds every client-addressable object, ws/1/ finds below ws/1 and not ws/1`, async () => {
      const r = await mk(h, { maxPathBytes: MAX });
      for (const p of TREE)
        await seed(r.inner, `/${p}`, { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, "/@shared/x", { owner: "alice", policy: PUB, members: { n: 1 } });
      const out = await as<Record<string, string[]>>(r, "bob", async (o) => {
        const res: Record<string, string[]> = {};
        for (const [prefix] of FOUND) res[prefix] = paths(await ask(o, { prefix }));
        return res;
      });
      for (const [prefix, want] of FOUND)
        assert.deepEqual(out[prefix], want, JSON.stringify(prefix));
    });

    it(`${h.name}: a prefix no path is long enough for is an empty page and makes no store call`, async () => {
      const r = await mk(h, { maxPathBytes: MAX });
      for (const prefix of TOO_LONG)
        for (const extra of [{}, { orderBy: "n" }, { descending: true }]) {
          let page: Page | undefined;
          const calls = await storeCalls(r, async (o) => {
            page = await ask(o, { prefix, ...extra });
            return "ok";
          });
          assert.deepEqual(page, EMPTY, prefix.slice(0, 40));
          assert.deepEqual(calls, [], prefix.slice(0, 40));
        }
    });

    it(`${h.name}: the longest prefix a path can begin with reaches the store`, async () => {
      const r = await mk(h, { maxPathBytes: MAX });
      for (const prefix of READS) {
        const calls = await storeCalls(r, (o) => ask(o, { prefix }));
        assert.ok(
          calls.includes("scan"),
          `${JSON.stringify(prefix)} was scanned: ${calls.join(",")}`,
        );
      }
    });

    // An object path can begin with a braced segment, so it is a prefix like any other.
    it(`${h.name}: a prefix with a brace in a segment finds the objects under it`, async () => {
      const r = await mk(h, { maxPathBytes: MAX });
      for (const p of ["ws/{x}/a", "ws/x}/a", "ws/x/a"])
        await seed(r.inner, `/${p}`, { owner: "alice", policy: PUB, members: { n: 1 } });
      for (const [prefix, want] of [
        ["ws/{x}/", ["ws/{x}/a"]],
        ["ws/x}/", ["ws/x}/a"]],
        ["ws/", ["ws/x/a", "ws/x}/a", "ws/{x}/a"]],
      ] as const) {
        let page: Page | undefined;
        const calls = await storeCalls(r, async (o) => {
          page = await ask(o, { prefix });
          return "ok";
        });
        assert.deepEqual(page && paths(page), want, prefix);
        assert.ok(calls.includes("scan"), `${prefix} was scanned: ${calls.join(",")}`);
      }
    });

    it(`${h.name}: every malformed prefix fails the invocation with invalid-input, caught or not, and reads no store`, async () => {
      const r = await mk(h, { maxPathBytes: MAX });
      await seed(r.inner, "/ws/1/a", { owner: "alice", policy: PUB, members: { n: 1 } });
      const good = await as<Page>(r, "bob", (o) => ask(o, { prefix: "ws/1/" }));
      assert.deepEqual(paths(good), ["ws/1/a"], "premise: the well-formed prefix finds the object");
      r.use(() => "idle");
      r.spy.calls.length = 0;
      await answer(r, "bob", () => "idle");
      const idle = [...r.spy.calls];
      for (const prefix of MALFORMED) {
        for (const catches of [false, true]) {
          const why = `${JSON.stringify(prefix)}${catches ? ", caught" : ""}`;
          let seen: { code: string; message: string } | undefined;
          r.spy.calls.length = 0;
          const res = await answer(r, "bob", async (o) => {
            if (!catches) return ask(o, { prefix });
            seen = await refusal(() => ask(o, { prefix }));
            return "the verb's own answer";
          });
          assert.equal(res.status, 422, why);
          await refusedPrefix(res);
          if (catches) {
            assert.deepEqual(seen, { code: "invalid-input", message: PREFIX_REFUSAL }, why);
          }
          assert.deepEqual(r.spy.calls, idle, `${why} read the store`);
        }
      }
    });
  }
});

describe("the cursor (ADR 0031 section 5)", () => {
  async function ordered(h: (typeof HOSTS)[number]) {
    const r = await mk(h, { dataProperties: ORDER_DECLS });
    await seedOrder(r.inner);
    return r;
  }

  for (const h of HOSTS) {
    it(`${h.name}: order-value is a type tag and the value, and the path is the last row's, across every kind of value`, async () => {
      const r = await ordered(h);
      const out = await as<{ up: Page[]; down: Page[]; byPath: Page[] }>(r, "bob", async (o) => ({
        up: (await walk(o, { prefix: "o/", orderBy: "v", limit: 1 })).pages,
        down: (await walk(o, { prefix: "o/", orderBy: "v", limit: 1, descending: true })).pages,
        byPath: (await walk(o, { prefix: "o/", limit: 1 })).pages,
      }));
      const check = (pages: Page[], want: { path: string; key: string }[]) => {
        assert.deepEqual(
          paths(pages.flatMap((p) => p.objects)),
          want.map((w) => w.path),
          "each row once, in order",
        );
        for (const p of pages) {
          assert.ok(p.objects.length <= 1);
          const row = p.objects[0];
          if (!row || !p.cursor) continue;
          const w = want.find((x) => x.path === row.path) as { key: string };
          assert.deepEqual(p.cursor, { orderValue: w.key, path: row.path }, row.path);
        }
        assert.ok(
          pages.some((p) => p.cursor !== null),
          "a cursor was returned",
        );
      };
      check(
        out.up,
        ORDER.map((i) => ({ path: i.path, key: i.key })),
      );
      check(
        out.down,
        [...ORDER].reverse().map((i) => ({ path: i.path, key: i.key })),
      );
      check(
        out.byPath,
        SORTED_PATHS.map((p) => ({ path: p, key: `s:${p}` })),
      );
    });

    it(`${h.name}: a cursor the verb made up moves the start, and shows only rows after it`, async () => {
      const r = await ordered(h);
      const FORGED: [string, Cursor, string[], boolean][] = [
        [
          "a number between two values",
          { orderValue: "n:2", path: "o/zzz" },
          ORDER_PATHS.slice(idx("o/u8")),
          false,
        ],
        [
          "a stored position",
          { orderValue: "s:a", path: "o/t3" },
          ORDER_PATHS.slice(idx("o/t1")),
          false,
        ],
        [
          "the same value, an earlier path",
          { orderValue: "s:", path: "o/t5" },
          ORDER_PATHS.slice(idx("o/t6")),
          false,
        ],
        [
          "a boolean",
          { orderValue: "b:true", path: "o/v0" },
          ORDER_PATHS.slice(idx("o/w3")),
          false,
        ],
        [
          "the value of an object bob may not read",
          { orderValue: "s:~", path: "o/zz" },
          ORDER_PATHS.slice(idx("o/t9")),
          false,
        ],
        [
          "a number, descending",
          { orderValue: "n:2", path: "o/zzz" },
          ORDER_PATHS.slice(0, idx("o/u8")).reverse(),
          true,
        ],
      ];
      const out = await as<Record<string, string[]>>(r, "bob", async (o) => {
        const res: Record<string, string[]> = {};
        for (const [name, cursor, , descending] of FORGED) {
          res[name] = paths(
            (await walk(o, { prefix: "o/", orderBy: "v", cursor, descending })).rows,
          );
        }
        return res;
      });
      for (const [name, , want] of FORGED) assert.deepEqual(out[name], want, name);
    });

    it(`${h.name}: under path order a forged cursor moves the start, and one at an unreadable path shows nothing new`, async () => {
      const r = await ordered(h);
      const out = await as<Record<string, string[]>>(r, "bob", async (o) => ({
        mid: paths(
          (await walk(o, { prefix: "o/", cursor: { orderValue: "s:o/t5", path: "o/t5" } })).rows,
        ),
        beforeAll: paths(
          (await walk(o, { prefix: "o/", cursor: { orderValue: "s:o/00", path: "o/00" } })).rows,
        ),
        start: paths((await walk(o, { prefix: "o/" })).rows),
      }));
      assert.deepEqual(
        out.mid,
        SORTED_PATHS.filter((p) => p > "o/t5"),
      );
      assert.deepEqual(
        out.beforeAll,
        out.start,
        "a cursor at an unreadable object's path equals paging from the start",
      );
      assert.deepEqual(out.start, SORTED_PATHS);
    });

    for (const orderBy of [undefined, "v"]) {
      it(`${h.name}${orderBy ? ", order-by" : ", path order"}: an undecodable cursor is an empty page and reads nothing`, async () => {
        const r = await ordered(h);
        const BAD = ["", "x", "x:1", "n:abc", "n:", "b:yes", "a:{", "o:"];
        // premise: a decodable cursor reads the store
        const good = await storeCalls(r, (o) =>
          ask(o, {
            prefix: "o/",
            ...(orderBy ? { orderBy } : {}),
            cursor: { orderValue: "s:a", path: "o/t3" },
          }),
        );
        assert.ok(good.includes("scan"), "a decodable cursor scans");
        for (const orderValue of BAD) {
          let page: Page | undefined;
          const calls = await storeCalls(r, async (o) => {
            page = await ask(o, {
              prefix: "o/",
              ...(orderBy ? { orderBy } : {}),
              cursor: { orderValue, path: "o/t3" },
            });
            return "ok";
          });
          assert.deepEqual(page, EMPTY, JSON.stringify(orderValue));
          assert.deepEqual(calls, [], `${JSON.stringify(orderValue)} read the store`);
        }
      });
    }
  }
});

describe("the cursor never names an object the caller may not read (ADR 0031 section 5)", () => {
  for (const h of HOSTS) {
    it(`${h.name}: across a prefix of unreadable objects, every cursor is a row's path`, async () => {
      const r = await mk(h);
      await seed(r.inner, "/u/a", { owner: "alice", policy: PUB, members: { n: 1 } });
      await bulk(
        r.inner,
        300,
        (i) => `/u/b${num(i, 3)}`,
        () => ({ policy: OWN }),
      );
      await seed(r.inner, "/u/c", { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, "/u/d", { owner: "alice", policy: PUB, members: { n: 1 } });
      const out = await as<Record<string, Page[]>>(r, "bob", async (o) => ({
        path1: (await walk(o, { prefix: "u/", limit: 1 })).pages,
        path2: (await walk(o, { prefix: "u/", limit: 2 })).pages,
        byN: (await walk(o, { prefix: "u/", orderBy: "n", limit: 1 })).pages,
        down: (await walk(o, { prefix: "u/", orderBy: "n", limit: 1, descending: true })).pages,
        pred: (await walk(o, { prefix: "u/", predicate: ["n", "1"], limit: 1 })).pages,
      }));
      for (const [name, pages] of Object.entries(out)) {
        assert.deepEqual(
          paths(pages.flatMap((p) => p.objects)).sort(),
          ["u/a", "u/c", "u/d"],
          name,
        );
        for (const p of pages) {
          if (p.cursor)
            assert.ok(
              ["u/a", "u/c", "u/d"].includes(p.cursor.path),
              `${name}: cursor ${p.cursor.path}`,
            );
        }
      }
    });
  }
});

describe("paging over many objects shows each readable one once (ADR 0031 section 5)", () => {
  const N = 700;
  const readable = (i: number) => i % 2 === 0;
  const key = (i: number) => `pg/${num(i, 4)}`;
  const cmp = (down: boolean) => (a: number, b: number) => {
    const x = (a % 7) - (b % 7) || (key(a) < key(b) ? -1 : 1);
    return down ? -x : x;
  };
  const RIGHT = Array.from({ length: N }, (_, i) => i).filter(readable);

  for (const h of HOSTS) {
    it(`${h.name}: path order, order-by, descending and a predicate`, async () => {
      const r = await mk(h);
      await bulk(
        r.inner,
        N,
        (i) => `/${key(i)}`,
        (i) => ({ members: { n: i % 7 }, ...(readable(i) ? {} : { policy: OWN }) }),
      );
      const out = await as<Record<string, string[]>>(r, "bob", async (o) => ({
        path: paths((await walk(o, { prefix: "pg/", limit: 100 })).rows),
        up: paths((await walk(o, { prefix: "pg/", orderBy: "n", limit: 33 })).rows),
        down: paths(
          (await walk(o, { prefix: "pg/", orderBy: "n", limit: 40, descending: true })).rows,
        ),
        pred: paths((await walk(o, { prefix: "pg/", predicate: ["n", "3"], limit: 7 })).rows),
      }));
      assert.deepEqual(out.path, RIGHT.map(key));
      assert.deepEqual(out.up, [...RIGHT].sort(cmp(false)).map(key));
      assert.deepEqual(out.down, [...RIGHT].sort(cmp(true)).map(key));
      assert.deepEqual(out.pred, RIGHT.filter((i) => i % 7 === 3).map(key));
    });
  }
});

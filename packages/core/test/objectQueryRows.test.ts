// ADR 0031 section 4: the rows query gives, the gate each passes, reserved keys, the withheld grant, a function verb,
// and what a row shows while the frame has writes it has not committed. A stub runner over a real core, on the pool and
// in process, under full and read (the shipped runner's guest surface for query is not exercised here).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IN_PROCESS } from "./compose.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { put } from "./invoke.helpers.ts";
import { objectRig, seed } from "./object.helpers.ts";
import {
  as,
  ask,
  EMPTY,
  FULL,
  HOSTS,
  json,
  mk,
  OWN,
  type Page,
  PUB,
  paths,
  pv,
  storeCalls,
  text,
  walk,
} from "./objectQuery.helpers.ts";

const DECLS = [
  { pattern: "ws", name: "color", inherit: true },
  { pattern: "dflt", name: "mood", inherit: true, default: "calm" },
  { pattern: "sec", name: "secret", acl: { read: ["owner"] } },
];

async function tree(r: { inner: Parameters<typeof seed>[0] }) {
  const s = r.inner;
  await seed(s, "/ws", { owner: "carol", policy: PUB, members: { color: "red" } });
  await seed(s, "/ws/a", {
    owner: "carol",
    policy: PUB,
    members: { n: 1, s: "hi", o: { b: 1, a: 2 } },
  });
  // alice's own object: bob may not read it, and its colour is the one alice inherits below it
  await seed(s, "/ws/own", { owner: "alice", policy: OWN, members: { n: 2, color: "blue" } });
  await seed(s, "/ws/own/kid", { owner: "carol", policy: PUB, members: { n: 3 } });
  await seed(s, "/dflt/x", { owner: "carol", policy: PUB, members: { n: 1 } });
  await seed(s, "/dflt/y", { owner: "carol", policy: PUB, members: {} });
  await seed(s, "/sec/o", { owner: "alice", policy: PUB, members: { secret: 1 } });
  await seed(s, "/sec/p", { owner: "alice", policy: PUB, members: { secret: 1, open: 2 } });
  await seed(s, "/em/empty", { owner: "alice", policy: PUB, members: {} });
  await seed(s, "/em/hidden", { owner: "alice", policy: OWN, members: { n: 1 } });
  await seed(s, "/em/ok", { owner: "carol", policy: PUB, members: { n: 1 } });
}

type Rows = [string, [string, unknown][]][];
const A_PROPS: [string, unknown][] = [
  ["color", text("red")],
  ["n", json("1")],
  ["o", json('{"a":2,"b":1}')],
  ["s", text("hi")],
];
const WANT: Record<string, Record<string, Rows>> = {
  bob: {
    "ws/": [
      ["ws/a", A_PROPS],
      [
        "ws/own/kid",
        [
          ["color", text("red")],
          ["n", json("3")],
        ],
      ],
    ],
    "dflt/": [
      [
        "dflt/x",
        [
          ["mood", text("calm")],
          ["n", json("1")],
        ],
      ],
      ["dflt/y", [["mood", text("calm")]]],
    ],
    "sec/": [["sec/p", [["open", json("2")]]]],
    "em/": [["em/ok", [["n", json("1")]]]],
  },
  alice: {
    "ws/": [
      ["ws/a", A_PROPS],
      [
        "ws/own",
        [
          ["color", text("blue")],
          ["n", json("2")],
        ],
      ],
      [
        "ws/own/kid",
        [
          ["color", text("blue")],
          ["n", json("3")],
        ],
      ],
    ],
    "dflt/": [
      [
        "dflt/x",
        [
          ["mood", text("calm")],
          ["n", json("1")],
        ],
      ],
      ["dflt/y", [["mood", text("calm")]]],
    ],
    "sec/": [
      ["sec/o", [["secret", json("1")]]],
      [
        "sec/p",
        [
          ["open", json("2")],
          ["secret", json("1")],
        ],
      ],
    ],
    "em/": [
      ["em/hidden", [["n", json("1")]]],
      ["em/ok", [["n", json("1")]]],
    ],
  },
};

describe("rows equal get-at, name by name, for the caller (ADR 0031 section 4)", () => {
  for (const h of HOSTS) {
    for (const who of ["bob", "alice"] as const) {
      it(`${h.name}, ${who}: inherited values and defaults included, sorted by name, no row without a readable value`, async () => {
        const r = await mk(h, { dataProperties: DECLS });
        await tree(r);
        const out = await as<Record<string, { rows: Rows; cursor: unknown; bad: string[] }>>(
          r,
          who,
          async (o) => {
            const res: Record<string, unknown> = {};
            for (const prefix of Object.keys(WANT[who] ?? {})) {
              const p = await ask(o, { prefix });
              // each value is what get-at gives for the same name, and (full tier) the names are shape-at's
              const bad: string[] = [];
              for (const row of p.objects) {
                for (const [n, v] of row.properties) {
                  const g = await o.getAt?.(row.path, n);
                  if (JSON.stringify(g) !== JSON.stringify(v)) bad.push(`${row.path} ${n}`);
                }
                if (h.tier === "full") {
                  const shape = o.shapeAt as (p: string) => Promise<{ properties: string[] }>;
                  const names = (await shape(row.path)).properties;
                  if (
                    JSON.stringify([...names].sort()) !==
                    JSON.stringify(row.properties.map((x) => x[0]))
                  ) {
                    bad.push(`${row.path} names`);
                  }
                }
              }
              res[prefix] = {
                rows: p.objects.map((x) => [x.path, x.properties]),
                cursor: p.cursor,
                bad,
              };
            }
            return res;
          },
        );
        for (const [prefix, want] of Object.entries(WANT[who] ?? {})) {
          assert.deepEqual(out[prefix]?.rows, want, prefix);
          assert.equal(out[prefix]?.cursor, null, `${prefix}: no rows remain`);
          assert.deepEqual(out[prefix]?.bad, [], `${prefix}: get-at agrees`);
        }
      });
    }
  }
});

describe("a row's order-value is the value it was ordered on", () => {
  for (const h of HOSTS) {
    it(`${h.name}: the path as text under path order, the property's value under order-by`, async () => {
      const r = await mk(h, { dataProperties: DECLS });
      await tree(r);
      const out = await as<{ byPath: Page; byN: Page }>(r, "bob", async (o) => ({
        byPath: await ask(o, { prefix: "dflt/" }),
        byN: await ask(o, { prefix: "dflt/", orderBy: "n" }),
      }));
      assert.deepEqual(
        out.byPath.objects.map((x) => x.orderValue),
        ["dflt/x", "dflt/y"].map((p) => text(p)),
      );
      // dflt/y has no n: ordered as text("")
      assert.deepEqual(
        out.byN.objects.map((x) => [x.path, x.orderValue]),
        [
          ["dflt/y", text("")],
          ["dflt/x", pv(1)],
        ],
      );
    });
  }
});

describe("reserved keys (ADR 0031 section 4)", () => {
  for (const h of HOSTS) {
    it(`${h.name}: a key with a segment beginning with @ is never a row, ordered or not`, async () => {
      const r = await mk(h);
      await seed(r.inner, "/rs/a", { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, "/rs/@r", { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, "/rs/a/@deep", { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, "/rs/@r/x", { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, "/@shared/x", { owner: "alice", policy: PUB, members: { n: 1 } });
      const out = await as<Record<string, string[]>>(r, "alice", async (o) => ({
        path: paths(await ask(o, { prefix: "rs/" })),
        ordered: paths(await ask(o, { prefix: "rs/", orderBy: "n", descending: true })),
        root: paths(await ask(o, {})),
      }));
      assert.deepEqual(out.path, ["rs/a"]);
      assert.deepEqual(out.ordered, ["rs/a"]);
      assert.deepEqual(
        out.root,
        ["rs/a"],
        "the empty prefix finds client-addressable objects only",
      );
    });
  }
});

describe("a withheld object grant (ADR 0031 section 7)", () => {
  for (const h of HOSTS) {
    for (const [name, kind] of [
      ["an action", "action"],
      ["a function", "function"],
    ] as const) {
      it(`${h.name}, ${name}: a page with no rows and no cursor, and no store read`, async () => {
        const r = await mk(h);
        await seed(r.inner, "/g/a", { owner: "alice", policy: PUB, members: { n: 1 } });
        const d = await deploy(r, "g:d", { as: "alice", kind, query: "exec=public&object=deny" });
        assert.equal(d.status, 201, await d.clone().text());
        r.use(async (o) => ask(o, { prefix: "g/" }));
        r.spy.calls.length = 0;
        const res = await r.call(kind === "action" ? "POST" : "GET", "/g:d", {
          as: "bob",
          ...(kind === "action" ? { body: "x" } : {}),
        });
        assert.equal(res.status, 200, await res.clone().text());
        assert.deepEqual(await res.json(), EMPTY);
        assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
        assert.ok(!r.spy.calls.includes("scan"), "no scan");
        // premise: the same query without the withheld grant sees the object
        const ok = await deploy(r, "g:ok", { as: "alice", kind, query: "exec=public" });
        assert.equal(ok.status, 201, await ok.clone().text());
        const open = await r.call(kind === "action" ? "POST" : "GET", "/g:ok", {
          as: "bob",
          ...(kind === "action" ? { body: "x" } : {}),
        });
        assert.equal(open.status, 200, await open.clone().text());
        assert.deepEqual(paths((await open.json()) as Page), ["g/a"]);
      });
    }
  }
});

describe("a function verb may call query", () => {
  for (const h of HOSTS) {
    it(`${h.name}: the same rows as an action`, async () => {
      const r = await mk(h);
      await seed(r.inner, "/f/a", { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, "/f/b", { owner: "alice", policy: OWN, members: { n: 2 } });
      const page = (o: Parameters<typeof ask>[0]) => ask(o, { prefix: "f/" });
      const viaFn = await as<Page>(r, "bob", page, ":f", "GET");
      const viaAction = await as<Page>(r, "bob", page);
      assert.deepEqual(paths(viaFn), ["f/a"]);
      assert.deepEqual(viaFn, viaAction);
    });
  }
});

describe("an unbound verb and the store (ADR 0031 section 4)", () => {
  for (const h of HOSTS) {
    it(`${h.name}: a well-formed prefix reaches the store's scan`, async () => {
      const r = await mk(h);
      await seed(r.inner, "/f/a", { owner: "alice", policy: PUB, members: { n: 1 } });
      const calls = await storeCalls(r, (o) => ask(o, { prefix: "f/" }));
      assert.ok(calls.includes("scan"), `the scan was called: ${calls.join(",")}`);
    });
  }
});

// A row is the committed object (section 4): the frame's buffered and held writes show in get-at and not in query,
// and writes that commit at the call show in both.
type Got = { p: Page; got: unknown };
const NINE = json("9");
const rowsOf = (p: Page) => p.objects.map((x) => [x.path, x.properties]);
const B_STORED = [
  ["keep", text("k")],
  ["n", json("1")],
];
const C_STORED = [["n", json("5")]];

// An HTTP verb a/b:h, the only kind that holds writes to paths other than the bound one.
async function heldRig(
  h: (typeof FULL)[number],
  stored: Record<string, Record<string, unknown>>,
  opts: Parameters<typeof objectRig>[0] = {},
) {
  const r = objectRig({ ...(h.pool ? {} : { flags: IN_PROCESS }), ...opts, http: true });
  for (const [p, members] of Object.entries(stored))
    await seed(r.inner, `/${p}`, { owner: "alice", policy: PUB, members: members as never });
  const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
  assert.equal(d.status, 201, await d.clone().text());
  return async <T>(fn: Parameters<typeof r.use>[0]) => {
    r.use(fn);
    const before = r.imports().length;
    const res = await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.imports().length, before + 1, "the verb ran (the intercept fired)");
    return { out: (await res.json()) as T, r };
  };
}

describe("a row is the committed object, not the frame's view (ADR 0031 section 4)", () => {
  async function boundRig(h: (typeof FULL)[number]) {
    const r = await mk(h);
    await seed(r.inner, "/a/b", { owner: "alice", policy: PUB, members: { n: 1, keep: "k" } });
    await seed(r.inner, "/a/c", { owner: "alice", policy: PUB, members: { n: 5 } });
    await seed(r.inner, "/a/e", { owner: "alice", policy: PUB, members: {} });
    await put(r, "a/b:w");
    await put(r, "a/e:w");
    await put(r, "a/{id}:w");
    return r;
  }
  const writeThenQuery = async (o: Parameters<typeof ask>[0]) => {
    await o.set?.("n", NINE);
    await o.set?.("m", text("x"));
    await o.remove?.("keep");
    const p = await ask(o, { prefix: "a/" });
    return { p, got: await o.getAt?.(o.path?.() as string, "n") };
  };

  for (const h of FULL) {
    it(`${h.name}: a buffered set or removal on the bound object is in get-at and not in its row`, async () => {
      const r = await boundRig(h);
      const out = await as<Got>(r, "alice", writeThenQuery, "a/b:w");
      assert.deepEqual(out.got, NINE, "premise: get-at sees the buffered write");
      assert.deepEqual(rowsOf(out.p), [
        ["a/b", B_STORED],
        ["a/c", C_STORED],
      ]);
    });

    it(`${h.name}: a bound object not yet stored is not a row`, async () => {
      const r = await boundRig(h);
      const out = await as<Got>(r, "alice", writeThenQuery, "a/bb:w");
      assert.deepEqual(out.got, NINE, "premise: get-at sees the buffered write");
      assert.deepEqual(rowsOf(out.p), [
        ["a/b", B_STORED],
        ["a/c", C_STORED],
      ]);
      assert.equal(out.p.cursor, null);
    });

    it(`${h.name}: a stored object with no property is not made a row by a buffered set`, async () => {
      const r = await boundRig(h);
      const out = await as<Got>(r, "alice", writeThenQuery, "a/e:w");
      assert.deepEqual(out.got, NINE, "premise: get-at sees the buffered write");
      assert.deepEqual(paths(out.p), ["a/b", "a/c"]);
    });

    it(
      h.name +
        ": an HTTP verb's held writes show in get-at, not in rows, and commit when it answers",
      async () => {
        const call = await heldRig(h, { "a/b": { n: 1 }, "a/c": { n: 5, keep: "k" } });
        const { out, r } = await call<Got & { added: unknown }>(async (o) => {
          await o.setAt?.("a/c", "n", json("6"));
          await o.removeAt?.("a/c", "keep");
          await o.setAt?.("a/cc", "n", json("8"));
          const p = await ask(o, { prefix: "a/" });
          return { p, got: await o.getAt?.("a/c", "n"), added: await o.getAt?.("a/cc", "n") };
        });
        assert.deepEqual([out.got, out.added], [json("6"), json("8")], "premise: get-at");
        assert.deepEqual(rowsOf(out.p), [
          ["a/b", [["n", json("1")]]],
          [
            "a/c",
            [
              ["keep", text("k")],
              ["n", json("5")],
            ],
          ],
        ]);
        assert.deepEqual((await r.inner.getObject("/a/c"))?.members, { n: 6 });
        assert.deepEqual((await r.inner.getObject("/a/cc"))?.members, { n: 8 });
      },
    );

    // A held path with its own absent ancestor would cost a read if query looked at it.
    it(`${h.name}: held writes add no store call to a query`, async () => {
      const call = await heldRig(
        h,
        { "a/b": { n: 1 }, "pk/a": { n: 1 } },
        {
          dataProperties: [{ pattern: "pk", name: "color", inherit: true }],
        },
      );
      const { r } = await call<null>(() => null);
      const measure = (held: string[]) =>
        call<string[]>(async (o) => {
          for (const k of held) await o.setAt?.(k, "n", json("2"));
          r.spy.calls.length = 0;
          await ask(o, { prefix: "pk/" });
          return [...r.spy.calls];
        });
      const idle = (await measure([])).out;
      assert.ok(idle.includes("scan"), "premise: the query reached the store");
      assert.deepEqual((await measure(["pk/deep/er/new", "pk/other/new"])).out, idle);
    });

    for (const descending of [false, true]) {
      const dir = descending ? "descending" : "ascending";
      const want = (rows: [string, number][]) => (descending ? [...rows].reverse() : rows);

      it(
        h.name +
          ", " +
          dir +
          ": held writes neither move a row in the order nor change its order-value",
        async () => {
          const call = await heldRig(h, {
            "a/b": { n: 1 },
            "o/1": { n: 1 },
            "o/2": { n: 2 },
            "o/3": { n: 3 },
            "o/4": { n: 4 },
          });
          const { out } = await call<Page["objects"]>(async (o) => {
            await o.setAt?.("o/1", "n", NINE);
            await o.removeAt?.("o/2", "n");
            await o.setAt?.("o/4", "n", json("0"));
            await o.setAt?.("o/5", "n", json("0"));
            assert.deepEqual(await o.getAt?.("o/1", "n"), NINE, "premise: held");
            return (await walk(o, { prefix: "o/", orderBy: "n", descending, limit: 2 })).rows;
          });
          assert.deepEqual(
            out.map((x) => [x.path, x.orderValue]),
            want([
              ["o/1", 1],
              ["o/2", 2],
              ["o/3", 3],
              ["o/4", 4],
            ]).map(([p, n]) => [p, pv(n)]),
          );
        },
      );

      it(`${h.name}, ${dir}: a buffered write on the bound object does not move it`, async () => {
        const r = await mk(h);
        for (const n of [1, 2, 3])
          await seed(r.inner, `/o/${n}`, { owner: "alice", policy: PUB, members: { n } });
        await put(r, "o/1:w");
        const out = await as<{ rows: Page["objects"]; got: unknown }>(
          r,
          "alice",
          async (o) => {
            await o.set?.("n", NINE);
            const w = await walk(o, { prefix: "o/", orderBy: "n", descending, limit: 1 });
            return { rows: w.rows, got: await o.get?.("n") };
          },
          "o/1:w",
        );
        assert.deepEqual(out.got, NINE, "premise: get sees the buffered write");
        assert.deepEqual(
          out.rows.map((x) => [x.path, x.orderValue]),
          want([
            ["o/1", 1],
            ["o/2", 2],
            ["o/3", 3],
          ]).map(([p, n]) => [p, pv(n)]),
        );
      });
    }

    it(`${h.name}: a held write neither makes a predicate match nor stops one matching`, async () => {
      const call = await heldRig(h, { "a/b": { n: 1 }, "o/1": { n: 1 }, "o/2": { n: 2 } });
      const { out } = await call<{ one: string[]; nine: string[] }>(async (o) => {
        await o.setAt?.("o/1", "n", NINE);
        await o.setAt?.("o/3", "n", NINE);
        return {
          one: paths(await ask(o, { prefix: "o/", predicate: ["n", "1"] })),
          nine: paths(await ask(o, { prefix: "o/", predicate: ["n", "9"] })),
        };
      });
      assert.deepEqual(out, { one: ["o/1"], nine: [] });
    });

    for (const removes of [false, true]) {
      const what = removes ? "removal" : "set";
      it(`${h.name}: a buffered ${what} of a shared name is in get and not in the row`, async () => {
        const r = await mk(h, {
          dataProperties: [
            {
              pattern: "sh/{id}",
              name: "count",
              scope: "shared",
              acl: { read: ["public"], write: ["public"] },
            },
          ],
        });
        await seed(r.inner, "/sh/a", { owner: "alice", policy: PUB, members: { n: 1 } });
        await seed(r.inner, "/@shared/sh/{id}", { owner: null, members: { count: 7 } });
        await put(r, "sh/a:w");
        const out = await as<Got & { match: string[] }>(
          r,
          "alice",
          async (o) => {
            if (removes) await o.remove?.("count");
            else await o.set?.("count", json("8"));
            return {
              p: await ask(o, { prefix: "sh/" }),
              match: paths(await ask(o, { prefix: "sh/", predicate: ["count", "7"] })),
              got: await o.get?.("count"),
            };
          },
          "sh/a:w",
        );
        assert.deepEqual(out.got, removes ? "<none>" : json("8"), "premise: get sees the buffer");
        assert.deepEqual(rowsOf(out.p), [
          [
            "sh/a",
            [
              ["count", json("7")],
              ["n", json("1")],
            ],
          ],
        ]);
        assert.deepEqual(out.match, ["sh/a"]);
      });
    }

    it(
      h.name +
        ": writes that commit at the call show in a later query, the buffered one beside them does not",
      async () => {
        const r = await boundRig(h);
        const out = await as<Page>(
          r,
          "alice",
          async (o) => {
            await o.set?.("n", NINE);
            await o.setAt?.("a/c", "n", json("6"));
            await o.setAt?.("a/d", "n", json("7"));
            await o.setAtIf?.("a/b", "m", text("y"), undefined);
            await o.setAtIf?.("a/f", "n", json("2"), undefined);
            return ask(o, { prefix: "a/" });
          },
          "a/b:w",
        );
        assert.deepEqual(rowsOf(out), [
          [
            "a/b",
            [
              ["keep", text("k")],
              ["m", text("y")],
              ["n", json("1")],
            ],
          ],
          ["a/c", [["n", json("6")]]],
          ["a/d", [["n", json("7")]]],
          ["a/f", [["n", json("2")]]],
        ]);
      },
    );
  }
});

// ADR 0031 section 4: the rows query gives, the gate each passes, reserved keys, the withheld grant, a function verb,
// and the invocation's own pending writes. A stub runner over a real core, on the pool and in process, under full and
// read (the shipped runner's guest surface for query is not exercised here).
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
        const d = await deploy(r, "g:d", { as: "alice", kind, query: "object=deny" });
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
        const ok = await deploy(r, "g:ok", { as: "alice", kind, query: "" });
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

// Rows show the invocation's own view, as get-at does (section 4).
describe("pending writes show in rows (ADR 0031 section 4)", () => {
  async function pendingRig(h: (typeof FULL)[number]) {
    const r = await mk(h);
    await seed(r.inner, "/a/b", { owner: "alice", policy: PUB, members: { n: 1, keep: "k" } });
    await seed(r.inner, "/a/c", { owner: "alice", policy: PUB, members: { n: 5 } });
    await put(r, "a/b:w");
    await put(r, "a/{id}:w");
    return r;
  }
  const writeThenQuery = (removes: boolean) => async (o: Parameters<typeof ask>[0]) => {
    await o.set?.("n", json("9"));
    await o.set?.("m", text("x"));
    if (removes) await o.remove?.("keep");
    const p = await ask(o, { prefix: "a/" });
    return { p, got: await o.getAt?.(o.path?.() as string, "n") };
  };

  for (const h of FULL) {
    it(`${h.name}: the bound object's buffered writes are applied`, async () => {
      const r = await pendingRig(h);
      const out = await as<{ p: Page; got: unknown }>(r, "alice", writeThenQuery(true), "a/b:w");
      assert.deepEqual(
        out.p.objects.map((x) => [x.path, x.properties]),
        [
          [
            "a/b",
            [
              ["m", text("x")],
              ["n", json("9")],
            ],
          ],
          ["a/c", [["n", json("5")]]],
        ],
      );
      assert.deepEqual(out.got, json("9"), "premise: get-at sees the buffered write");
    });

    it(`${h.name}: a bound object not yet stored is merged in key order`, async () => {
      const r = await pendingRig(h);
      // /a/bb is not stored: the buffered write alone makes it a candidate, between a/b and a/c
      const out = await as<{ p: Page }>(r, "alice", writeThenQuery(false), "a/bb:w");
      assert.deepEqual(paths(out.p), ["a/b", "a/bb", "a/c"]);
      assert.deepEqual(out.p.objects[1]?.properties, [
        ["m", text("x")],
        ["n", json("9")],
      ]);
      assert.deepEqual(out.p.objects[0]?.properties, [
        ["keep", text("k")],
        ["n", json("1")],
      ]);
    });
  }

  for (const h of FULL) {
    it(`${h.name}: an HTTP verb's held writes to other objects are applied, and a held path not yet stored is merged in key order`, async () => {
      const r = objectRig({
        ...(h.pool ? {} : { flags: IN_PROCESS }),
        http: true,
      });
      await seed(r.inner, "/a/b", { owner: "alice", policy: PUB, members: { n: 1 } });
      await seed(r.inner, "/a/c", { owner: "alice", policy: PUB, members: { n: 5 } });
      const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
      assert.equal(d.status, 201, await d.clone().text());
      r.use(async (o) => {
        await o.setAt?.("a/c", "n", json("6"));
        await o.setAt?.("a/cc", "n", json("8"));
        return ask(o, { prefix: "a/" });
      });
      const res = await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
      assert.equal(res.status, 200, await res.clone().text());
      const page = (await res.json()) as Page;
      assert.deepEqual(
        page.objects.map((x) => [x.path, x.properties]),
        [
          ["a/b", [["n", json("1")]]],
          ["a/c", [["n", json("6")]]],
          ["a/cc", [["n", json("8")]]],
        ],
      );
    });
  }
});

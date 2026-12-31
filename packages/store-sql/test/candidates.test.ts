// verbs.candidates over SQLite (ADR 0021, #241): the headers that can match a path, in one statement, whatever
// else the table holds. The oracle is `matches` in helpers.ts, written from the contract and not from the store.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbHeader } from "@restact/core";
import { sqliteDialect, sqlStore } from "../src/index.ts";
import { sqliteStore } from "../src/sqlite.ts";
import {
  bulk,
  CATALOG,
  type Catalog,
  candidatesOf,
  driverFor,
  expectedFor,
  filler,
  freshDb,
  idsOf,
  install,
  PATHS,
  recorder,
  seed,
} from "./helpers.ts";

const NAMES = [undefined, "get", "put", "root", "none"];

// Every literal or {id} combination to depth 5, so a short path and a walked one have a row on each branch.
const LITERALS = ["a", "b", "c", "d", "e"];
const COMBOS: string[][] = [[]];
let level: string[][] = [[]];
for (const lit of LITERALS) {
  level = level.flatMap((p) => [
    [...p, lit],
    [...p, "{id}"],
  ]);
  COMBOS.push(...level);
}
const EVERY: Catalog = [
  ...COMBOS.map((p): [string, string] => [p.join("/"), "n"]),
  ...COMBOS.filter((p) => p.length % 2 === 1).map((p): [string, string] => [p.join("/"), "m"]),
  ...[
    "x",
    "A",
    "a/x",
    "x/b",
    "a/b/x",
    "a/b-x",
    "a/b0",
    "a/b/c0",
    "a/b/c/x",
    "a/b/c/d/x",
    "a/{id}x",
    "a/b/c/d/e/f",
  ].map((p): [string, string] => [p, "n"]),
];
const EVERY_PATHS = [
  ...LITERALS.map((_, len) => LITERALS.slice(0, len + 1)).flatMap((base) => [
    base.join("/"),
    ...base.flatMap((_, i) =>
      ["{id}", "b\u0000", "\ud800", "", "x"].map((s) => base.with(i, s).join("/")),
    ),
    `/${base.join("/")}`,
    `${base.join("/")}/`,
  ]),
  "",
  "/",
  "//",
  "///",
  "a//c",
  "a///d",
];

for (const kind of ["sync", "async"] as const) {
  const make = (db = freshDb(), opts: { namespace?: string; prefix?: string } = {}) =>
    sqlStore(driverFor(db, kind), sqliteDialect, opts).verbs;

  describe(`verbs.candidates over a ${kind} driver`, () => {
    it("returns exactly the matching headers, named and unnamed, for every path", async () => {
      const verbs = make();
      await seed(verbs, CATALOG);
      const cand = candidatesOf(verbs);
      for (const path of PATHS) {
        for (const name of NAMES) {
          assert.deepEqual(
            idsOf(await cand(path, name)),
            expectedFor(CATALOG, path, name),
            `${JSON.stringify(path)} ${String(name)}`,
          );
        }
      }
    });

    it("is exact either side of the short-path boundary, and returns no header twice", async () => {
      const db = freshDb();
      bulk(db, EVERY);
      const cand = candidatesOf(make(db));
      for (const path of EVERY_PATHS) {
        for (const name of ["n", "m", undefined]) {
          const got = idsOf(await cand(path, name));
          const at = `${JSON.stringify(path)} ${String(name)}`;
          assert.equal(new Set(got).size, got.length, `no header twice: ${at}`);
          assert.deepEqual(got, expectedFor(EVERY, path, name), at);
        }
      }
    });

    it("returns headers that carry no code and are copies", async () => {
      const verbs = make();
      await seed(verbs, [["a", "get"]]);
      const cand = candidatesOf(verbs);
      const [first] = await cand("a", "get");
      assert.ok(first, "one header");
      for (const k of ["pattern", "name", "declarations", "owner", "version"]) {
        assert.ok(k in first, k);
      }
      assert.equal("code" in first, false, "no code");
      (first as { owner: unknown }).owner = "mallory";
      assert.equal(((await cand("a", "get"))[0] as VerbHeader).owner, "alice");
    });

    it("keeps two namespaces and two prefixes apart", async () => {
      const db = freshDb();
      install(db, "p2_");
      const mine: Catalog = [
        ["a/b", "get"],
        ["a/{id}", "get"],
        ["", "get"],
      ];
      const theirs: Catalog = [
        ["a/b", "get"],
        ["a/{id}", "other"],
        ["a/b/c", "get"],
      ];
      const deep: Catalog = [["a/b/c/d", "get"]];
      const a = make(db);
      const b = make(db, { namespace: "other" });
      const c = make(db, { prefix: "p2_" });
      await seed(a, mine);
      await seed(b, theirs);
      await seed(c, deep);
      for (const [store, cat] of [
        [a, mine],
        [b, theirs],
        [c, deep],
      ] as const) {
        for (const name of [undefined, "get", "other"]) {
          assert.deepEqual(
            idsOf(await candidatesOf(store)("a/b/c/d", name)),
            expectedFor(cat, "a/b/c/d", name),
            String(name),
          );
        }
      }
    });

    it("does not return siblings that sort between a prefix and the prefix and a slash", async () => {
      const verbs = make();
      const cat: Catalog = [
        ["a/b-x", "n"],
        ["a/b.x", "n"],
        ["a/b0", "n"],
        ["a/b\u0001", "n"],
        ["a/b/c", "n"],
        ["a/b/c/d", "n"],
      ];
      await seed(verbs, cat);
      const cand = candidatesOf(verbs);
      assert.deepEqual(idsOf(await cand("a/b/c", "n")), ["n@a/b/c"]);
      assert.deepEqual(idsOf(await cand("a/b", "n")), []);
      assert.deepEqual(idsOf(await cand("a/b/c/d", "n")), ["n@a/b/c", "n@a/b/c/d"]);
      assert.deepEqual(idsOf(await cand("a/b/c/q", "n")), ["n@a/b/c"]);
      assert.deepEqual(idsOf(await cand("a/b/q/q", "n")), []);
    });

    it("a literal branch that dead-ends does not hide the {id} branch", async () => {
      const verbs = make();
      await seed(verbs, [
        ["a/lit/deep/x", "n"],
        ["a/{id}", "n"],
        ["{id}/lit/q", "n"],
      ]);
      const cand = candidatesOf(verbs);
      assert.deepEqual(idsOf(await cand("a/lit", "n")), ["n@a/{id}"]);
      assert.deepEqual(idsOf(await cand("a/lit/q", "n")), ["n@a/{id}", "n@{id}/lit/q"]);
      assert.deepEqual(idsOf(await cand("a/lit/q/r", "n")), ["n@a/{id}", "n@{id}/lit/q"]);
      assert.deepEqual(idsOf(await cand("a/lit/deep/x/y", "n")), ["n@a/lit/deep/x", "n@a/{id}"]);
    });

    it("a path segment that is the text {id} returns a {id} pattern once", async () => {
      const verbs = make();
      await seed(verbs, [
        ["a/{id}", "n"],
        ["a/{id}", "m"],
        ["{id}", "n"],
      ]);
      const cand = candidatesOf(verbs);
      const got = await cand("a/{id}", "n");
      assert.equal(got.length, 2, JSON.stringify(got));
      assert.deepEqual(idsOf(got), ["n@a/{id}", "n@{id}"]);
      assert.equal((await cand("a/{id}")).length, 3);
      assert.equal((await cand("{id}/{id}", "n")).length, 1);
      assert.deepEqual(idsOf(await cand("a/{id}/{id}/{id}", "n")), ["n@a/{id}", "n@{id}"]);
      assert.equal((await cand("a/{id}/{id}/{id}")).length, 3);
    });

    for (const bad of ["b\u0000c", "b\ud800c", "\udc00", "b\ud800", "\u0000"]) {
      it(`a path segment ${JSON.stringify(bad)} matches {id}, never a literal, and never reaches SQL`, async () => {
        const db = freshDb();
        const rec = recorder(db, kind);
        const verbs = sqlStore(rec.driver, sqliteDialect).verbs;
        await seed(verbs, [
          ["a/{id}", "n"],
          ["a/b", "n"],
          ["a/{id}/z", "n"],
          ["{id}", "m"],
        ]);
        const cand = candidatesOf(verbs);
        rec.reads.length = 0;
        const got = await cand(`a/${bad}`, "n");
        assert.deepEqual(idsOf(got), ["n@a/{id}"]);
        assert.deepEqual(idsOf(await cand(bad)), ["m@{id}"]);
        assert.deepEqual(idsOf(await cand(`a/${bad}/q/q`, "n")), ["n@a/{id}"]);
        assert.deepEqual(idsOf(await cand(`${bad}/q/q/q`)), ["m@{id}"]);
        assert.ok(rec.reads.length >= 4, "statements were recorded");
        for (const r of rec.reads) {
          for (const p of r.params) {
            if (typeof p === "string") {
              assert.doesNotMatch(p, /[\0\p{Surrogate}]/u, "no bad text is bound");
              assert.doesNotMatch(
                p,
                /u0000|u[dD][89a-fA-F][0-9a-fA-F]{2}/,
                "no escape of it either",
              );
            }
          }
        }
      });
    }

    for (const bad of ["a\u0000b", "a\ud800b", "\udfffa"]) {
      it(`a name ${JSON.stringify(bad)} throws as list(name) does, and sends nothing`, () => {
        const rec = recorder(freshDb(), kind);
        const verbs = sqlStore(rec.driver, sqliteDialect).verbs;
        const cand = candidatesOf(verbs);
        rec.reads.length = 0;
        assert.throws(() => verbs.list(bad), TypeError);
        assert.throws(() => cand("a/b", bad), TypeError);
        assert.throws(() => cand("a/b/c/d", bad), TypeError);
        assert.equal(rec.reads.length, 0);
      });
    }

    it("a quote, a percent, an underscore, a comma or a backslash in a segment is only that character", async () => {
      const verbs = make();
      const segs = [
        "it's",
        '"q"',
        "100%",
        "a_b",
        "a%b",
        'x","y',
        "\\",
        "[1]",
        "100x",
        "aXb",
        "a'; DROP TABLE t;--",
      ];
      const cat: Catalog = segs.map((s) => [`a/${s}`, "n"]);
      cat.push(["a/{id}/z", "n"], ["a/%", "n"], ["a/_", "n"]);
      await seed(verbs, cat);
      const cand = candidatesOf(verbs);
      for (const s of [...segs, "100", "a", "%", "_", "zz"]) {
        for (const path of [`a/${s}`, `a/${s}/q/q`]) {
          assert.deepEqual(
            idsOf(await cand(path, "n")),
            expectedFor(cat, path, "n"),
            JSON.stringify(path),
          );
        }
      }
      assert.deepEqual(idsOf(await cand("a/100%", "n")), ["n@a/100%"]);
    });

    it("a 512-segment path against a shallow catalog is answered correctly", async () => {
      const verbs = make();
      const cat: Catalog = [
        ["", "n"],
        ["a", "n"],
        ["a/s0", "n"],
        ["{id}/{id}", "n"],
        ["{id}/{id}/{id}/{id}", "n"],
        ["a/s0/s1/s2/s3/s4", "n"],
      ];
      await seed(verbs, cat);
      const path = ["a", ...Array.from({ length: 511 }, (_, i) => `s${i}`)].join("/");
      assert.equal(path.split("/").length, 512);
      const t = performance.now();
      const got = await candidatesOf(verbs)(path, "n");
      const ms = performance.now() - t;
      assert.deepEqual(idsOf(got), expectedFor(cat, path, "n"));
      // A coarse guard; the bound that matters is the scaling test in candidatesBound.test.ts.
      assert.ok(ms < 2000, `took ${ms.toFixed(0)} ms`);
    });

    it("a path deeper than every stored pattern still finds the shallow matches", async () => {
      const verbs = make();
      await seed(verbs, [["a/{id}", "n"]]);
      const path = Array.from({ length: 300 }, (_, i) => `s${i}`).join("/");
      assert.deepEqual(idsOf(await candidatesOf(verbs)(`a/${path}`, "n")), ["n@a/{id}"]);
    });
  });
}

it("a dialect whose segments name their columns otherwise answers short and walked paths", async () => {
  const db = freshDb();
  const cat: Catalog = [
    ["a/{id}", "n"],
    ["a/b/c/d", "n"],
  ];
  bulk(db, cat);
  const dialect = { ...sqliteDialect, segments: "SELECT key, value FROM json_each(?)" };
  const cand = candidatesOf(sqlStore(driverFor(db), dialect).verbs);
  for (const path of ["a/b", "a/b/c/d"]) {
    assert.deepEqual(idsOf(await cand(path, "n")), expectedFor(cat, path, "n"));
  }
});

describe("verbs.candidates and the sync flag", () => {
  it("a sync driver answers with an array, not a promise", () => {
    const { verbs } = sqliteStore(freshDb());
    for (const path of ["a/b", "a/b/c/d"]) {
      const r = candidatesOf(verbs)(path, "n");
      assert.ok(Array.isArray(r), "a value");
      assert.equal(typeof (r as { then?: unknown }).then, "undefined", "not thenable");
    }
  });

  it("an async driver answers with a promise", async () => {
    const verbs = sqlStore(driverFor(freshDb(), "async"), sqliteDialect).verbs;
    for (const path of ["a/b", "a/b/c/d"]) {
      const r = candidatesOf(verbs)(path, "n");
      assert.equal(typeof (r as { then?: unknown }).then, "function");
      assert.deepEqual(await r, []);
    }
  });
});

// One statement per call, whatever the table holds and however small a page is.
describe("verbs.candidates sends one statement per call", () => {
  const wanted: Catalog = [
    ["", "pick"],
    ["a", "pick"],
    ["a/b/c", "pick"],
    ["a/{id}/c", "pick"],
  ];
  for (const kind of ["sync", "async"] as const) {
    for (const size of [1, 10_000]) {
      for (const pageSize of [1, undefined]) {
        it(`${kind} driver, ${size} same-name definitions, pageSize ${String(pageSize)}`, async () => {
          const db = freshDb();
          const cat: Catalog =
            size === 1 ? [["a/b/c", "pick"]] : [...wanted, ...filler(size - 4, "pick")];
          bulk(db, cat);
          // The driver sees the row count each statement returns.
          const inner = driverFor(db, kind);
          const reads: string[] = [];
          const rows: number[] = [];
          const driver = {
            ...inner,
            all: (sql: string, params: readonly unknown[]) => {
              reads.push(sql);
              const r = inner.all(sql, params);
              if (Array.isArray(r)) {
                rows.push(r.length);
                return r;
              }
              return r.then((x) => {
                rows.push(x.length);
                return x;
              });
            },
          };
          const opts = pageSize === undefined ? {} : { pageSize };
          const cand = candidatesOf(sqlStore(driver, sqliteDialect, opts).verbs);
          await cand("a/b/c", "pick"); // the first call on an async driver also runs the memoised schema check
          for (const [path, name] of [
            ["a/b/c", "pick"],
            ["a/b/c", undefined],
            ["a/b/c/d", "pick"],
            ["a/b/c/d", undefined],
          ] as const) {
            reads.length = 0;
            rows.length = 0;
            const got = await cand(path, name);
            assert.equal(reads.length, 1, `one driver.all call: ${reads.join(" | ")}`);
            const want = expectedFor(cat, path, name);
            assert.deepEqual(idsOf(got), want);
            assert.deepEqual(
              rows,
              [want.length],
              "the statement returned the matches and nothing else",
            );
          }
        });
      }
    }
  }
});

// The SQL verbs.candidates sends must use an index on every access to the verbs table: a search that constrains
// `pattern`, never a scan, never a search on ns alone or on ns and name alone (#241). The statement is captured at
// the driver, so the plan is the one the store really asks for.
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { sqliteDialect, sqlStore } from "../src/index.ts";
import {
  bulk,
  CATALOG,
  type Catalog,
  candidatesOf,
  expectedFor,
  freshDb,
  idsOf,
  recorder,
} from "./helpers.ts";

const TABLE = "restact_verbs";
const KEYWORDS = new Set([
  "WHERE",
  "ON",
  "CROSS",
  "INNER",
  "LEFT",
  "JOIN",
  "UNION",
  "ORDER",
  "LIMIT",
  "SELECT",
  "AS",
  "USING",
  "GROUP",
]);

// Every name the statement gives the verbs table: the table itself and each alias after FROM or JOIN.
function subjects(sql: string): Set<string> {
  const out = new Set([TABLE]);
  for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+restact_verbs(?:\s+(?:AS\s+)?(\w+))?/gi)) {
    if (m[1] && !KEYWORDS.has(m[1].toUpperCase())) out.add(m[1]);
  }
  return out;
}

function plan(db: DatabaseSync, sql: string, params: readonly unknown[]): string[] {
  return (
    db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as { detail: string }[]
  ).map((r) => r.detail);
}

function assertIndexed(sql: string, details: string[]) {
  const names = [...subjects(sql)];
  const mine = details.filter((d) => new RegExp(`^(SCAN|SEARCH) (${names.join("|")})\\b`).test(d));
  assert.ok(mine.length >= 1, `the plan has an access to the verbs table: ${details.join(" | ")}`);
  for (const d of mine) {
    assert.ok(d.startsWith("SEARCH"), `no scan of the verbs table: ${d}`);
    assert.match(d, /\([^)]*\bpattern\s*[=<>]/, `the search constrains pattern: ${d}`);
  }
}

// About 2,000 rows no path asks for: half under the name asked for, half under other names.
const unrelated = (): Catalog => [
  ...Array.from({ length: 1000 }, (_, i): [string, string] => [`u/${i}/leaf`, "pick"]),
  ...Array.from({ length: 1000 }, (_, i): [string, string] => [
    `v/${i % 50}/${i}`,
    `other${i % 9}`,
  ]),
];

for (const analyze of [false, true]) {
  describe(`the candidates statement's plan, ${analyze ? "after" : "without"} ANALYZE, over about 2,000 unrelated rows`, () => {
    const cat: Catalog = [
      ...CATALOG,
      ["a/b/c", "pick"],
      ["a/{id}", "pick"],
      ["", "pick"],
      ...unrelated(),
    ];
    for (const name of ["pick", undefined]) {
      for (const path of ["a/b/c", "a/b/c/d/e/f", "u/7/leaf", "u/7/leaf/x", ""]) {
        it(`${name === undefined ? "unnamed" : "named"}, path ${JSON.stringify(path)}`, async () => {
          const db = freshDb();
          bulk(db, cat);
          if (analyze) db.exec("ANALYZE");
          const rec = recorder(db);
          const cand = candidatesOf(sqlStore(rec.driver, sqliteDialect).verbs);
          rec.reads.length = 0;
          const got = await cand(path, name);
          assert.deepEqual(idsOf(got), expectedFor(cat, path, name), "the answer is right");
          const reads = rec.reads;
          assert.equal(reads.length, 1, "one statement");
          const [{ sql, params }] = reads as [{ sql: string; params: readonly unknown[] }];
          assert.match(sql, /restact_verbs/, "the statement reads the verbs table");
          assertIndexed(sql, plan(db, sql, params));
        });
      }
    }
  });
}

// A path of up to three segments lists its patterns and probes each one, so the plan has no walk and no range.
for (const analyze of [false, true]) {
  describe(`the short path's plan, ${analyze ? "after" : "without"} ANALYZE`, () => {
    const cat: Catalog = [
      ...CATALOG,
      ["a/b/c", "pick"],
      ["a/{id}", "pick"],
      ["", "pick"],
      ...unrelated(),
    ];
    const paths = ["", "a", "a/b", "a/b/c", "{id}/b/{id}", "a/\u0000/{id}", "u/7/leaf"];
    for (const name of ["pick", undefined]) {
      for (const path of paths) {
        it(`${name === undefined ? "unnamed" : "named"}, path ${JSON.stringify(path)}`, async () => {
          const db = freshDb();
          bulk(db, cat);
          if (analyze) db.exec("ANALYZE");
          const rec = recorder(db);
          const cand = candidatesOf(sqlStore(rec.driver, sqliteDialect).verbs);
          rec.reads.length = 0;
          assert.deepEqual(idsOf(await cand(path, name)), expectedFor(cat, path, name));
          assert.equal(rec.reads.length, 1, "one statement");
          const [{ sql, params }] = rec.reads as [{ sql: string; params: readonly unknown[] }];
          assert.doesNotMatch(sql, /WITH\s+RECURSIVE/i, "no walk");
          const patterns = JSON.parse(params[0] as string) as string[];
          assert.ok(Array.isArray(patterns), "the first parameter lists the patterns");
          assert.ok(patterns.length >= 1 && patterns.length <= 15, `${patterns.length} patterns`);
          assert.equal(new Set(patterns).size, patterns.length, "no pattern twice");
          const names = [...subjects(sql)].join("|");
          const details = plan(db, sql, params);
          const mine = details.filter((d) => new RegExp(`^(SCAN|SEARCH) (${names})\\b`).test(d));
          assert.ok(mine.length >= 1, `the plan reads the verbs table: ${details.join(" | ")}`);
          const want = [...(name === undefined ? [] : ["name=?"]), "ns=?", "pattern=?"];
          for (const d of mine) {
            assert.ok(d.startsWith("SEARCH"), `no scan of the verbs table: ${d}`);
            const terms = /\(([^)]*)\)/.exec(d)?.[1]?.split(" AND ").sort();
            assert.deepEqual(terms, want, `a point probe: ${d}`);
          }
        });
      }
    }
  });
}

describe("the plan check itself", () => {
  // A statement that scans must fail the check, or a pass above proves nothing.
  it("rejects a scan and a search on ns and name alone", () => {
    const db = freshDb();
    bulk(db, [["a", "n"]]);
    const scan = "SELECT pattern FROM restact_verbs v WHERE v.declarations = ?";
    assert.throws(() => assertIndexed(scan, plan(db, scan, ["x"])));
    const nameOnly = "SELECT pattern FROM restact_verbs v WHERE v.ns = ? AND v.name = ?";
    assert.throws(() => assertIndexed(nameOnly, plan(db, nameOnly, ["", "n"])));
    const ok =
      "SELECT pattern FROM restact_verbs v WHERE v.ns = ? AND v.name = ? AND v.pattern = ?";
    assert.doesNotThrow(() => assertIndexed(ok, plan(db, ok, ["", "n", "a"])));
  });
});

// The statement's work must not grow with rows no path asks for. node:sqlite reports no page counts, so the work
// proxy is the time of a batch of lookups at 100,000 rows against 1,000 rows, interleaved and judged by each size's
// fastest batch, since load only adds time. A scan of the crowd costs far more than the factor and constant allow.
describe("the lookup's time does not grow with unrelated rows", () => {
  const SMALL = 1_000;
  const LARGE = 100_000;
  const BATCH = 20;
  const RUNS = 9;
  const BASE: Catalog = [
    ["", "pick"],
    ["a", "pick"],
    ["a/{id}", "pick"],
    ["a/b/{id}", "pick"],
  ];
  const CROWDS = ["same-name rows elsewhere", "other-name rows under the walked prefix"];
  // Four segments, so the walk is measured against each crowd too.
  const WALKED: Record<string, string> = {
    "same-name rows elsewhere": "other/x5/leaf/y",
    "other-name rows under the walked prefix": "a/b/c/d",
  };

  // The crowd is inserted with its pattern and name expressions side by side.
  function fill(db: ReturnType<typeof freshDb>, crowd: string, rows: number) {
    const [pattern, name] =
      crowd === "same-name rows elsewhere"
        ? ["'other/x' || n || '/leaf'", "'pick'"]
        : ["'a/b/x' || n", "'other' || (n % 9)"];
    db.exec(
      `WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < ${rows}) ` +
        "INSERT INTO restact_verbs (ns, name, pattern, owner, policy, declarations, lang, code, extra, version, " +
        `created_at, updated_at) SELECT '', ${name}, ${pattern}, 'alice', NULL, '{"kind":"action"}', 'javascript', ` +
        "x'00', '{}', 'v', 0, 0 FROM g",
    );
  }

  function setup(crowd: string, rows: number, analyze: boolean, path: string, name?: string) {
    const db = freshDb();
    bulk(db, BASE);
    fill(db, crowd, rows);
    if (analyze) db.exec("ANALYZE");
    const rec = recorder(db);
    const cand = candidatesOf(sqlStore(rec.driver, sqliteDialect).verbs);
    const cat: Catalog = [...BASE];
    if (path.startsWith("other/x5/leaf") && crowd === "same-name rows elsewhere") {
      cat.push(["other/x5/leaf", "pick"]);
    }
    assert.deepEqual(
      idsOf(cand(path, name) as never),
      expectedFor(cat, path, name),
      "the answer is exact",
    );
    rec.reads.length = 0;
    const batch = () => {
      const t0 = performance.now();
      for (let i = 0; i < BATCH; i++) cand(path, name);
      return performance.now() - t0;
    };
    const check = () => {
      assert.equal(rec.reads.length, RUNS * BATCH, "every lookup sent one statement");
      const [{ sql, params }] = rec.reads as [{ sql: string; params: readonly unknown[] }];
      assertIndexed(sql, plan(db, sql, params));
    };
    return { batch, check };
  }

  for (const crowd of CROWDS) {
    for (const analyze of [false, true]) {
      for (const name of ["pick", undefined]) {
        for (const path of ["a/b/c", "other/x5/leaf", "zzz/b/c", WALKED[crowd] as string]) {
          it(`${crowd}, ${analyze ? "after" : "without"} ANALYZE, ${name === undefined ? "unnamed" : "named"}, path ${JSON.stringify(path)}`, () => {
            const s = setup(crowd, SMALL, analyze, path, name);
            const l = setup(crowd, LARGE, analyze, path, name);
            let small = Infinity;
            let large = Infinity;
            for (let r = 0; r < RUNS; r++) {
              small = Math.min(small, s.batch());
              large = Math.min(large, l.batch());
            }
            s.check();
            l.check();
            assert.ok(
              large <= 10 * small + 5,
              `${large.toFixed(1)} ms for ${BATCH} lookups at ${LARGE} rows, ${small.toFixed(1)} ms at ${SMALL}`,
            );
          });
        }
      }
    }
  }
});

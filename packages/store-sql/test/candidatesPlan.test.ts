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
      for (const path of ["a/b/c", "a/b/c/d/e/f", "u/7/leaf", ""]) {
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

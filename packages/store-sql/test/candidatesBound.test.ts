// The cost of verbs.candidates is bounded by the walk and the rows under the kept prefixes, whatever a deployer
// stores (ADR 0021, #241). The adversary is a catalog of same-name patterns near the key size that mix a and {id},
// looked up with a path that matches every one of them as far as it goes. The oracle is `matches` in helpers.ts.
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { postgresDialect, sqliteDialect, sqlStore } from "../src/index.ts";
import { postgresStore } from "../src/postgres.ts";
import {
  aPath,
  bulk,
  type Catalog,
  candidatesOf,
  depthCase,
  driverFor,
  expectedFor,
  filler,
  freshDb,
  idsOf,
  matches,
  mixedCatalog,
  rawRow,
  recorder,
  singleIdCatalog,
} from "./helpers.ts";

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;
const bad = "not json{";

// The naive lookup: read every row of the name (or namespace), match each with the oracle and parse the matches.
// Its per-row work is JS like the store's, so coverage and load slow both alike; a bare SELECT stays native (#453).
function fullScan(db: DatabaseSync, path: string, name?: string): { ms: number; ids: string[] } {
  const sql =
    "SELECT pattern, name, declarations, owner, policy, version FROM restact_verbs WHERE ns = ?" +
    (name === undefined ? "" : " AND name = ?");
  const t = performance.now();
  const rows = db.prepare(sql).all(...(name === undefined ? [""] : ["", name])) as {
    pattern: string;
    name: string;
    declarations: string;
  }[];
  const ids: string[] = [];
  for (const r of rows) {
    if (!matches(r.pattern, path)) continue;
    JSON.parse(r.declarations);
    ids.push(`${r.name}@${r.pattern}`);
  }
  return { ms: performance.now() - t, ids: ids.sort() };
}

const CASES: { label: string; cat: Catalog }[] = [
  { label: "100 mixed patterns", cat: mixedCatalog(100) },
  { label: "500 mixed patterns", cat: mixedCatalog(500) },
  { label: "1,000 mixed patterns", cat: mixedCatalog(1000) },
  { label: "500 patterns with one {id} each", cat: singleIdCatalog(500) },
];

for (const kind of ["sync", "async"] as const) {
  describe(`the lookup is bounded by the rows of the name, over a ${kind} driver`, () => {
    for (const { label, cat } of CASES) {
      for (const name of ["n", undefined]) {
        it(`${label}, ${name === undefined ? "unnamed" : "named"}, a 512-segment path`, {
          timeout: 120_000,
        }, async () => {
          const db = freshDb();
          bulk(db, cat);
          const rec = recorder(db, kind);
          const cand = candidatesOf(sqlStore(rec.driver, sqliteDialect).verbs);
          const path = aPath(512);
          await cand("a", name); // the first call on an async driver also runs the memoised schema check
          const want = expectedFor(cat, path, name);
          assert.deepEqual(
            fullScan(db, path, name).ids,
            want,
            "the reference gives the same answer",
          );
          rec.reads.length = 0;
          // Each lookup is paired with a scan, so both medians sample the same load.
          const runs: number[] = [];
          const scans: number[] = [];
          let got: Awaited<ReturnType<typeof cand>> = [];
          for (let i = 0; i < 7; i++) {
            const t = performance.now();
            got = await cand(path, name);
            runs.push(performance.now() - t);
            scans.push(fullScan(db, path, name).ms);
          }
          assert.deepEqual(idsOf(got), want, "the answer is exact");
          assert.equal(rec.reads.length, 7, "one statement per call");
          const scan = median(scans);
          const lookup = median(runs);
          // The lookup runs at about the scan's cost (0.5 to 1.5 times, with or without coverage); a superlinear one is
          // orders past the factor. The floor covers the walk's fixed cost and timer noise on the smallest catalog.
          assert.ok(
            lookup <= 10 * scan + 50,
            `lookup ${lookup.toFixed(1)} ms against ${scan.toFixed(1)} ms to scan every row of the name`,
          );
        });
      }
    }
  });
}

describe("patterns either side of the eight-segment walk", () => {
  const { cat, paths } = depthCase();
  for (const kind of ["sync", "async"] as const) {
    it(`every path and name is exact over a ${kind} driver`, async () => {
      const db = freshDb();
      bulk(db, cat);
      const cand = candidatesOf(sqlStore(driverFor(db, kind), sqliteDialect).verbs);
      for (const path of paths) {
        for (const name of ["n", "m", undefined]) {
          assert.deepEqual(
            idsOf(await cand(path, name)),
            expectedFor(cat, path, name),
            `${path.split("/").length} segments, ${String(name)}`,
          );
        }
      }
    });
  }

  it("a single literal pattern of 1,024 bytes is found by a path that spells it", async () => {
    const lit = Array.from({ length: 256 }, (_, i) => `k${i % 10}`).join("/");
    const pattern = `${lit}/${"x".repeat(1024 - lit.length - 1)}`;
    assert.equal(Buffer.byteLength(pattern), 1024);
    const cat: Catalog = [
      [pattern, "n"],
      [lit, "n"],
    ];
    const db = freshDb();
    bulk(db, cat);
    const cand = candidatesOf(sqlStore(driverFor(db, "async"), sqliteDialect).verbs);
    for (const path of [pattern, `${pattern}/more`, lit, `${lit}/y`]) {
      assert.deepEqual(idsOf(await cand(path, "n")), expectedFor(cat, path, "n"));
    }
  });
});

describe("rows under the kept prefix are filtered before any JSON is parsed", () => {
  const seg = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
  const path = seg(10).join("/");
  for (const kind of ["sync", "async"] as const) {
    it(`a row that does not match and holds invalid JSON is skipped, over a ${kind} driver`, async () => {
      const db = freshDb();
      const good: [string, string] = [path, "n"];
      bulk(db, [good, [seg(8).join("/"), "n"]]);
      const under = seg(8).join("/");
      rawRow(db, `${under}/zz/q`, "n", bad); // leaves the path at the ninth segment
      rawRow(db, `${under}/s8/zz`, "n", bad); // leaves it at the tenth
      rawRow(db, `${under}/s8/s9/s10/s11`, "n", bad); // deeper than the path
      rawRow(db, `${under}/{id}/s9/s10`, "n", bad); // deeper, through a wildcard
      rawRow(db, `${under}/zz`, "m", bad); // another name, under the same prefix
      const cand = candidatesOf(sqlStore(driverFor(db, kind), sqliteDialect).verbs);
      const want = [`n@${path}`, `n@${under}`].sort();
      assert.deepEqual(idsOf(await cand(path, "n")), want);
      // An unnamed lookup also reads the other name's row, and still never parses it.
      assert.deepEqual(idsOf(await cand(path)), want);
    });

    it(`a row that matches and holds invalid JSON still throws, over a ${kind} driver`, async () => {
      for (const pattern of [path, `${seg(8).join("/")}/{id}`, seg(3).join("/")]) {
        const db = freshDb();
        rawRow(db, pattern, "n", bad);
        const cand = candidatesOf(sqlStore(driverFor(db, kind), sqliteDialect).verbs);
        await assert.rejects(async () => cand(path, "n"), pattern);
      }
    });
  }
});

describe("rows read beyond the matches are the rows that share the kept prefix", () => {
  const seg = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
  const path = seg(12).join("/");
  const under = seg(8).join("/");
  const matching: Catalog = [
    [seg(12).join("/"), "pick"],
    [seg(10).join("/"), "pick"],
    [`${under}/{id}`, "pick"],
    [under, "pick"],
    ["", "pick"],
  ];
  // They share the first eight segments and leave the path, or run past it.
  const siblings: Catalog = [
    ...Array.from({ length: 30 }, (_, i): [string, string] => [`${under}/x${i}/y`, "pick"]),
    [`${seg(13).join("/")}`, "pick"],
    [`${under}/s8/s9/s10/zz`, "pick"],
  ];
  for (const kind of ["sync", "async"] as const) {
    it(`a 12-segment path reads the siblings and returns only the matches, over a ${kind} driver`, async () => {
      const db = freshDb();
      const cat = [...matching, ...siblings, ...filler(5000, "pick")];
      bulk(db, cat);
      const inner = driverFor(db, kind);
      const rows: number[] = [];
      const driver = {
        ...inner,
        all: (sql: string, params: readonly unknown[]) => {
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
      const cand = candidatesOf(sqlStore(driver, sqliteDialect).verbs);
      await cand(path, "pick");
      rows.length = 0;
      const got = await cand(path, "pick");
      const want = expectedFor(cat, path, "pick");
      assert.deepEqual(idsOf(got), want);
      assert.equal(rows.length, 1, "one statement");
      const read = rows[0] as number;
      assert.ok(read >= want.length, "every match is read");
      assert.ok(
        read <= want.length + siblings.length,
        `${read} rows read for ${want.length} matches and ${siblings.length} siblings: nothing outside the kept prefix is read`,
      );
    });
  }
});

describe("the statement for Postgres casts the segments through text", () => {
  // postgres.js asks the server for a parameter's type and then sends a json parameter as JSON.stringify of the
  // value, which would turn the segments' JSON text into a JSON string.
  const text = /\?::text\)\s*::json\b/;
  it("the dialect fragment casts through text and never types the placeholder as json", () => {
    assert.match(postgresDialect.segments, text);
    assert.doesNotMatch(postgresDialect.segments, /\?\s*::json/);
  });

  it("the statement a postgres store sends holds no placeholder typed json", async () => {
    const seen: string[] = [];
    const store = postgresStore((sql) => {
      seen.push(sql);
      return Promise.resolve({
        rows: sql.includes("FROM restact_meta")
          ? [
              { key: "schema", value: 3 },
              { key: "compat", value: 1 },
            ]
          : [],
        rowCount: 0,
      });
    }, {});
    await candidatesOf(store.verbs)("a/b/c", "get");
    await candidatesOf(store.verbs)("a/b/c/d", "get");
    const sent = seen.filter((s) => s.includes("json_array_elements_text"));
    assert.equal(sent.length, 2, "a short and a walked candidates statement were sent");
    for (const s of sent) {
      assert.match(s, /\$\d+::text\)\s*::json\b/);
      assert.doesNotMatch(s, /\$\d+\s*::json/);
    }
  });
});

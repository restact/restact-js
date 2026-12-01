import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { VerbHeader, VerbStore } from "@restact/core";
import { type Driver, schema, sqliteDialect } from "../src/index.ts";

export type Call = { sql: string; params: readonly unknown[] };

// What the store's driver sees, so a test can pin the statements a store sends and the ones it must not send.
export type Recorder = { driver: Driver; calls: Call[]; reads: Call[]; writes: Call[] };

type Kind = "sync" | "async";

// A Driver over node:sqlite. `async` drops the `sync` flag and answers with promises, so one database serves both
// paths of the shared code.
export function driverFor(db: DatabaseSync, kind: Kind = "sync", log?: Call[]): Driver {
  const all = (sql: string, params: readonly unknown[]) => {
    log?.push({ sql, params });
    return db.prepare(sql).all(...(params as never[])) as Record<string, unknown>[];
  };
  const run = (sql: string, params: readonly unknown[]) => {
    log?.push({ sql, params });
    return Number(db.prepare(sql).run(...(params as never[])).changes);
  };
  const batch: NonNullable<Driver["batch"]> = (stmts) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = stmts.map((s) => run(s.sql, s.params));
      db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The statement's error is the one a test must see.
      }
      throw e;
    }
  };
  if (kind === "sync") return { sync: true, all, run, batch };
  return {
    all: (s, p) => Promise.resolve().then(() => all(s, p)),
    run: (s, p) => Promise.resolve().then(() => run(s, p)),
    batch: (st) => Promise.resolve().then(() => batch(st)),
  };
}

export function recorder(db: DatabaseSync, kind: Kind = "sync"): Recorder {
  const calls: Call[] = [];
  const reads: Call[] = [];
  const writes: Call[] = [];
  const inner = driverFor(db, kind, calls);
  const driver: Driver = {
    ...(inner.sync ? { sync: true as const } : {}),
    all: (s, p) => {
      reads.push({ sql: s, params: p });
      return inner.all(s, p);
    },
    run: (s, p) => {
      writes.push({ sql: s, params: p });
      return inner.run(s, p);
    },
    // The statements of a batch are recorded as writes, like any other.
    batch: (stmts) => {
      for (const s of stmts) writes.push({ sql: s.sql, params: s.params });
      return (inner.batch as NonNullable<Driver["batch"]>)(stmts);
    },
  };
  return { driver, calls, reads, writes };
}

// The exported schema, installed the way a host's migration would install it.
export function install(db: DatabaseSync, prefix?: string) {
  for (const stmt of schema(sqliteDialect, prefix === undefined ? {} : { prefix })) db.exec(stmt);
}

export function freshDb(opts: { prefix?: string; schema?: boolean } = {}): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  if (opts.schema !== false) install(db, opts.prefix);
  return db;
}

export const enc = (s: string) => new TextEncoder().encode(s);

export const obj = (over: Record<string, unknown> = {}) => ({
  owner: "alice",
  members: {},
  ...over,
});
export const verb = (over: Record<string, unknown> = {}) =>
  ({
    pattern: "/animals/dogs",
    name: "noise",
    declarations: { kind: "function" },
    owner: "alice",
    lang: "javascript",
    code: enc("export default () => 'woof'"),
    ...over,
  }) as never;
// The two schema refusals every backend reports.
export const MSG = (prefix = "restact_") =>
  `@restact/store-sql: schema 3 is not installed under prefix ${prefix}; run the exported schema`;
// The artifact store needs only schema 1, so a table set it refuses is one that was never created.
export const NOT_INSTALLED = (prefix = "restact_") =>
  new RegExp(`schema \\d is not installed under prefix ${prefix}; run the exported schema`);
export const NEWER = (compat: number, prefix = "restact_") =>
  `@restact/store-sql: the tables under prefix ${prefix} need schema ${compat} ` +
  `or newer and this build is schema 3; upgrade @restact/store-sql`;

// A driver over node:sqlite whose statements matching `fails` throw (or reject) `error`, for pinning which
// statements consult `lostRace`. `seen` holds every error `lostRace` was asked about; `calls` every statement tried.
export function faulty(
  db: DatabaseSync,
  kind: Kind,
  fails: (sql: string) => boolean,
  error: unknown,
  lostRace?: (e: unknown) => boolean,
) {
  const inner = driverFor(db, kind);
  const calls: string[] = [];
  const seen: unknown[] = [];
  const state = { fired: 0 };
  const boom = (): never => {
    state.fired++;
    if (kind === "sync") throw error;
    return Promise.reject(error) as never;
  };
  const driver: Driver = {
    ...inner,
    all: (sql, params) => {
      calls.push(sql);
      return fails(sql) ? boom() : inner.all(sql, params);
    },
    run: (sql, params) => {
      calls.push(sql);
      return fails(sql) ? boom() : inner.run(sql, params);
    },
    ...(lostRace
      ? {
          lostRace: (e: unknown) => {
            seen.push(e);
            return lostRace(e);
          },
        }
      : {}),
  };
  return { driver, calls, seen, state };
}

// Byte equality that prints nothing large on failure.
export const same = (a: Uint8Array | undefined, b: Uint8Array) =>
  a !== undefined && Buffer.from(a).equals(Buffer.from(b));

// The route lookup (ADR 0021, #241). A store without it fails with this message, not a TypeError from a call site.
export type Candidates = (path: string, name?: string) => VerbHeader[] | Promise<VerbHeader[]>;
export function candidatesOf(verbs: VerbStore): Candidates {
  const c = (verbs as unknown as { candidates?: unknown }).candidates;
  if (typeof c !== "function")
    assert.fail("verbs.candidates is not a function: the route lookup is missing");
  return (path, name) => (c as Candidates).call(verbs, path, name);
}

// The text a key cannot hold. A path segment made of it can equal no stored literal, so only {id} matches it.
const UNKEYABLE = /[\0\p{Surrogate}]/u;

// The oracle: pattern depth <= path depth, each segment equal byte for byte or exactly {id}; the root pattern
// matches every path.
export function matches(pattern: string, path: string): boolean {
  if (pattern === "") return true;
  const ps = pattern.split("/");
  const xs = path === "" ? [] : path.split("/");
  return (
    ps.length <= xs.length &&
    ps.every((p, i) => p === "{id}" || (!UNKEYABLE.test(xs[i] as string) && p === xs[i]))
  );
}

export type Catalog = [pattern: string, name: string][];
const id = (pattern: string, name: string) => `${name}@${pattern}`;
export const idsOf = (hs: VerbHeader[]) => hs.map((x) => id(x.pattern, x.name)).sort();
export const expectedFor = (cat: Catalog, path: string, name?: string) =>
  cat
    .filter(([p, n]) => (name === undefined || n === name) && matches(p, path))
    .map(([p, n]) => id(p, n))
    .sort();

export async function seed(verbs: VerbStore, cat: Catalog) {
  for (const [pattern, name] of cat) {
    const v = await verbs.put?.(verb({ pattern, name }), null);
    assert.equal(typeof v, "string", `seeded ${name}@${pattern}`);
  }
}

// Rows written straight to the table, for the sizes a put per row would make slow. Not through the store, so the
// store's own code is not what builds the catalog under test.
export function bulk(db: DatabaseSync, rows: Catalog, o: { prefix?: string; ns?: string } = {}) {
  const ins = db.prepare(
    `INSERT INTO ${o.prefix ?? "restact_"}verbs (ns, name, pattern, owner, policy, declarations, lang, code, ` +
      "extra, version, created_at, updated_at) VALUES (?, ?, ?, 'alice', NULL, '{\"kind\":\"action\"}', " +
      "'javascript', ?, '{}', 'v', 0, 0)",
  );
  db.exec("BEGIN");
  for (const [pattern, name] of rows) ins.run(o.ns ?? "", name, pattern, new Uint8Array(1));
  db.exec("COMMIT");
}

// Definitions that match no path the tests ask about.
export const filler = (n: number, name: string, tag = "z"): Catalog =>
  Array.from({ length: n }, (_, i) => [`${tag}/${i}/${i % 7}`, name]);

// One catalog every backend answers the same way. a/b-x and a/b0 sort on either side of "a/b/" in byte order.
export const CATALOG: Catalog = [
  ["", "get"],
  ["a", "get"],
  ["a/b", "get"],
  ["a/b/c", "get"],
  ["a/{id}", "get"],
  ["a/{id}/c", "get"],
  ["a/b/{id}", "get"],
  ["a/b-x", "get"],
  ["a/b0", "get"],
  ["x/y", "get"],
  ["{id}", "get"],
  ["{id}/b", "get"],
  ["a/b", "put"],
  ["a/{id}", "put"],
  ["q", "put"],
  ["", "root"],
];
export const PATHS = [
  "",
  "a",
  "a/b",
  "a/b/c",
  "a/b/c/d/e",
  "a/{id}",
  "a/q/c",
  "x/y",
  "x",
  "{id}",
  "z/z/z",
  "a/b0",
  "a/b-x",
  "q",
];

// ---- Lookup cost bound (#241, review round) ----

// A deterministic generator, so a failing catalog can be rebuilt.
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const MAX_PATTERN_BYTES = 1024;

// n distinct patterns of nearly 1,024 bytes that mix a and {id}. About one in twenty holds a b past the eighth
// segment, so it matches no path of a's and the answer is not simply every row.
export function mixedCatalog(n: number, name = "n", seed = 7): Catalog {
  const rnd = prng(seed);
  const seen = new Set<string>();
  while (seen.size < n) {
    const stray = rnd() < 0.05 ? 9 + Math.floor(rnd() * 200) : -1;
    const segs: string[] = [];
    let bytes = 0;
    for (;;) {
      const s = segs.length === stray ? "b" : rnd() < 0.1 ? "{id}" : "a";
      const next = bytes + Buffer.byteLength(s) + (segs.length === 0 ? 0 : 1);
      if (next > MAX_PATTERN_BYTES) break;
      segs.push(s);
      bytes = next;
    }
    seen.add(segs.join("/"));
  }
  return [...seen].map((p) => [p, name]);
}

// n patterns of 511 segments (1,024 bytes), each with one {id} at a different position and a everywhere else.
export function singleIdCatalog(n: number, name = "n"): Catalog {
  return Array.from({ length: n }, (_, i) => {
    const segs = Array.from({ length: 511 }, () => "a");
    segs[i] = "{id}";
    return [segs.join("/"), name];
  });
}

export const aPath = (n: number) => Array.from({ length: n }, () => "a").join("/");

// Patterns at depths either side of the eight-segment walk, and paths of every length around each. Each depth has a
// literal, one ending in {id}, one with {id} in the middle, one that shares all but its last segment with the
// literal, one that is one deeper, and one that shares the first eight segments and then leaves the path.
export function depthCase(): { cat: Catalog; paths: string[] } {
  const seg = (i: number) => `s${i}`;
  const lit = (d: number) => Array.from({ length: d }, (_, i) => seg(i));
  const cat: Catalog = [];
  for (const d of [7, 8, 9, 12, 300]) {
    const base = lit(d);
    cat.push([base.join("/"), "n"]);
    cat.push([[...base.slice(0, d - 1), "{id}"].join("/"), "n"]);
    cat.push([[...base.slice(0, 3), "{id}", ...base.slice(4)].join("/"), "n"]);
    cat.push([[...base.slice(0, d - 1), "zz"].join("/"), "n"]);
    cat.push([[...base, "tail"].join("/"), "n"]);
    if (d > 8) cat.push([[...base.slice(0, 8), "other", ...base.slice(9)].join("/"), "n"]);
    cat.push([base.join("/"), "m"]);
  }
  const paths = [6, 7, 8, 9, 10, 12, 13, 299, 300, 301, 302].map((n) => lit(n).join("/"));
  return { cat, paths };
}

// One row written with a chosen declarations column, for the rows the lookup must not parse.
export function rawRow(
  db: DatabaseSync,
  pattern: string,
  name: string,
  declarations: string,
  o: { prefix?: string } = {},
) {
  db.prepare(
    `INSERT INTO ${o.prefix ?? "restact_"}verbs (ns, name, pattern, owner, policy, declarations, lang, code, ` +
      "extra, version, created_at, updated_at) VALUES ('', ?, ?, 'alice', NULL, ?, 'javascript', ?, '{}', 'v', 0, 0)",
  ).run(name, pattern, declarations, new Uint8Array(1));
}

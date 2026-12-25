import type { Dialect } from "./dialect.ts";
import { prefixOf } from "./text.ts";

// One statement per entry, every one safe to run again, though not concurrently on Postgres. `meta` holds the
// schema installed (3: the owner indexes) and the lowest code schema (`compat`) that may still use the tables.
export function schema(dialect: Dialect, opts: { prefix?: string } = {}): string[] {
  const p = prefixOf(opts.prefix);
  const { keyText: k, blob: b } = dialect;
  return [
    `CREATE TABLE IF NOT EXISTS ${p}meta (key ${k} PRIMARY KEY, value INTEGER NOT NULL)`,
    `INSERT INTO ${p}meta (key, value) VALUES ('schema', 1) ON CONFLICT DO NOTHING`,
    `INSERT INTO ${p}meta (key, value) VALUES ('compat', 1) ON CONFLICT DO NOTHING`,
    `CREATE TABLE IF NOT EXISTS ${p}objects (ns ${k} NOT NULL, path ${k} NOT NULL, parent ${k} NOT NULL, ` +
      `leaf ${k} NOT NULL, owner ${k}, policy TEXT, members TEXT NOT NULL, version TEXT NOT NULL, ` +
      `created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, PRIMARY KEY (ns, path))`,
    `CREATE INDEX IF NOT EXISTS ${p}objects_children ON ${p}objects (ns, parent, leaf)`,
    // The per-owner caps read an aggregate through these (ADR 0033).
    `CREATE INDEX IF NOT EXISTS ${p}objects_owner ON ${p}objects (ns, owner)`,
    `CREATE TABLE IF NOT EXISTS ${p}verbs (ns ${k} NOT NULL, name ${k} NOT NULL, pattern ${k} NOT NULL, ` +
      `owner ${k}, policy TEXT, declarations TEXT NOT NULL, lang TEXT NOT NULL, code ${b} NOT NULL, ` +
      `extra TEXT NOT NULL, version TEXT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, ` +
      `PRIMARY KEY (ns, name, pattern))`,
    `CREATE INDEX IF NOT EXISTS ${p}verbs_pattern ON ${p}verbs (ns, pattern, name)`,
    `CREATE INDEX IF NOT EXISTS ${p}verbs_owner ON ${p}verbs (ns, owner)`,
    `CREATE TABLE IF NOT EXISTS ${p}artifacts (ns ${k} NOT NULL, key ${k} NOT NULL, gen TEXT NOT NULL, ` +
      `chunks INTEGER NOT NULL, bytes_len BIGINT NOT NULL, put_at BIGINT NOT NULL, PRIMARY KEY (ns, key))`,
    `CREATE TABLE IF NOT EXISTS ${p}artifact_chunks (ns ${k} NOT NULL, key ${k} NOT NULL, gen TEXT NOT NULL, ` +
      `i INTEGER NOT NULL, bytes ${b} NOT NULL, put_at BIGINT NOT NULL, PRIMARY KEY (ns, key, gen, i))`,
    // The request ledger (ADR 0029). `win` is the charge window; WINDOW is a reserved word on Postgres.
    `CREATE TABLE IF NOT EXISTS ${p}ledger (ns ${k} NOT NULL, kind ${k} NOT NULL, scope ${k} NOT NULL, ` +
      `owner ${k} NOT NULL, holder ${k} NOT NULL, state TEXT NOT NULL, fingerprint TEXT, ` +
      `lease_until BIGINT NOT NULL, retain_until BIGINT NOT NULL, bytes BIGINT NOT NULL, status INTEGER, ` +
      `headers TEXT, body ${b}, PRIMARY KEY (ns, kind, scope))`,
    `CREATE INDEX IF NOT EXISTS ${p}ledger_owner ON ${p}ledger (ns, owner, retain_until)`,
    // Lets the total caps skip expired rows and the other kind's (ADR 0032). Additive, so it takes no schema step:
    // tables without it answer the same, only slower.
    `CREATE INDEX IF NOT EXISTS ${p}ledger_retain ON ${p}ledger (ns, kind, retain_until)`,
    `CREATE TABLE IF NOT EXISTS ${p}ledger_charge (ns ${k} NOT NULL, owner ${k} NOT NULL, win BIGINT NOT NULL, ` +
      `n INTEGER NOT NULL, PRIMARY KEY (ns, owner, win))`,
    // The ledger tables stand, so the ledger may run. An UPDATE because the insert above keeps an existing row, and
    // it never lowers a number a newer build set.
    `UPDATE ${p}meta SET value = 2 WHERE key = 'schema' AND value < 2`,
    // Last, after both owner indexes, so a step that stops early leaves the lower number and the object and verb stores
    // refuse the table set. `compat` stays 1: the tables and indexes are additive, and an older build runs on them.
    `UPDATE ${p}meta SET value = 3 WHERE key = 'schema' AND value < 3`,
  ];
}

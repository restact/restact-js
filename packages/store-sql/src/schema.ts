import type { Dialect } from "./dialect.ts";
import { prefixOf } from "./text.ts";

// One statement per entry, every one safe to run again, though not concurrently on Postgres. `meta` holds the
// schema installed (2: the ledger tables) and the lowest code schema (`compat`) that may still use the tables.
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
    `CREATE TABLE IF NOT EXISTS ${p}verbs (ns ${k} NOT NULL, name ${k} NOT NULL, pattern ${k} NOT NULL, ` +
      `owner ${k}, policy TEXT, declarations TEXT NOT NULL, lang TEXT NOT NULL, code ${b} NOT NULL, ` +
      `extra TEXT NOT NULL, version TEXT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, ` +
      `PRIMARY KEY (ns, name, pattern))`,
    `CREATE INDEX IF NOT EXISTS ${p}verbs_pattern ON ${p}verbs (ns, pattern, name)`,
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
    `CREATE TABLE IF NOT EXISTS ${p}ledger_charge (ns ${k} NOT NULL, owner ${k} NOT NULL, win BIGINT NOT NULL, ` +
      `n INTEGER NOT NULL, PRIMARY KEY (ns, owner, win))`,
    // Last, so a step that stops early leaves schema 1. An UPDATE because the insert above keeps an existing row, and
    // never lowers a number a newer build set. `compat` stays 1: the new tables are additive.
    `UPDATE ${p}meta SET value = 2 WHERE key = 'schema' AND value < 2`,
  ];
}

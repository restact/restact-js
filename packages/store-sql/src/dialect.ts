export type Dialect = {
  param(i: number): string; // 1-based placeholder: "?" or "$1"
  blob: string; // "BLOB" | "BYTEA"
  keyText: string; // "TEXT" | 'TEXT COLLATE "C"'
  // One "?" bound to a JSON array of strings (on Postgres cast through text, so a driver that asks the server for the
  // parameter type never sends it as a JSON string); yields the rows (i, s): the 0-based index and the segment, in keyText's
  // collation, so the prefixes built from them compare byte for byte against the stored patterns.
  segments: string;
  // The empty prefix, typed like the rows of `segments` so the recursive column has one collation.
  empty: string;
  // The join from the walk's kept prefixes (alias u, column p) to the stored rows, as one fragment that yields
  // HEADER_COLS. The planner must look each prefix up by index and never hash, merge or scan the table: SQLite needs
  // CROSS JOIN for that, and Postgres a LATERAL subquery that OFFSET 0 keeps from being pulled up.
  // `on` refers to the stored row as x and to the kept prefix as u.p; HEADER_COLS (exported) names the columns to select.
  fetch(table: string, on: string): string;
  // A test that a column equals a value. On Postgres it is the equality plus a degenerate range, so that fresh
  // statistics do not make the planner multiply the selectivities of ns, name and pattern and scan the table when
  // namespaces share it. It does not prevent a Seq Scan on a table of a few pages. SQLite keeps plain equality.
  point(col: string, value: string): string;
  // How putBound and deleteBound tie the verb write to the anchor's row: "with" is one statement (a data-modifying WITH),
  // "batch" is two statements the driver runs atomically.
  boundWrite: "with" | "batch";
};

// The columns of a verb header, which a lookup reads. They include extra, which carries the codeBy and declBy writers
// and the full-authority mark; the definition's code is not part of them.
export const HEADER_COLS =
  "x.pattern, x.name, x.declarations, x.owner, x.policy, x.version, x.extra";

// shortcut: Dialect has no insert-if-absent or upsert hook because SQLite and Postgres share ON CONFLICT; add an
// optional hook with this default when #159 needs one.
export const sqliteDialect: Dialect = {
  param: () => "?",
  blob: "BLOB",
  keyText: "TEXT",
  segments: "SELECT key AS i, value AS s FROM json_each(?)",
  empty: "''",
  fetch: (table, on) => `CROSS JOIN ${table} x ON ${on}`,
  point: (col, value) => `${col} = ${value}`,
  boundWrite: "batch",
};
export const postgresDialect: Dialect = {
  param: (i) => `$${i}`,
  blob: "BYTEA",
  keyText: 'TEXT COLLATE "C"',
  segments:
    'SELECT (t.o - 1)::int AS i, t.s COLLATE "C" AS s FROM json_array_elements_text((?::text)::json) WITH ORDINALITY AS t(s, o)',
  empty: "'' COLLATE \"C\"",
  fetch: (table, on) =>
    `CROSS JOIN LATERAL (SELECT ${HEADER_COLS} FROM ${table} x WHERE ${on} OFFSET 0) x`,
  point: (col, value) => `${col} = ${value} AND ${col} >= ${value} AND ${col} <= ${value}`,
  boundWrite: "with",
};

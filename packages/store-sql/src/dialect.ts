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
  fetch(table: string, on: string): string;
  // Whether a named range reads as a row comparison on (name, pattern). Postgres then picks the primary key, which
  // the name bounds; with a plain range it picks the pattern index and visits the rows of other names. SQLite
  // searches the pattern range by index only when the range is written plain.
  rowRange: boolean;
};

// The columns of a verb header, which a lookup reads and a definition's code and extra are not part of.
export const HEADER_COLS = "x.pattern, x.name, x.declarations, x.owner, x.policy, x.version";

// shortcut: Dialect has no insert-if-absent or upsert hook because SQLite and Postgres share ON CONFLICT; add an
// optional hook with this default when #159 needs one.
export const sqliteDialect: Dialect = {
  param: () => "?",
  blob: "BLOB",
  keyText: "TEXT",
  segments: "SELECT key AS i, value AS s FROM json_each(?)",
  empty: "''",
  rowRange: false,
  fetch: (table, on) => `CROSS JOIN ${table} x ON ${on}`,
};
export const postgresDialect: Dialect = {
  param: (i) => `$${i}`,
  blob: "BYTEA",
  keyText: 'TEXT COLLATE "C"',
  segments:
    'SELECT (t.o - 1)::int AS i, t.s COLLATE "C" AS s FROM json_array_elements_text((?::text)::json) WITH ORDINALITY AS t(s, o)',
  empty: "'' COLLATE \"C\"",
  rowRange: true,
  fetch: (table, on) =>
    `CROSS JOIN LATERAL (SELECT ${HEADER_COLS} FROM ${table} x WHERE ${on} OFFSET 0) x`,
};

export type Dialect = {
  param(i: number): string; // 1-based placeholder: "?" or "$1"
  blob: string; // "BLOB" | "BYTEA"
  keyText: string; // "TEXT" | 'TEXT COLLATE "C"'
  // One "?" bound to a JSON array of strings; yields the rows (i, s): the 0-based index and the segment, in keyText's
  // collation, so the prefixes built from them compare byte for byte against the stored patterns.
  segments: string;
  // The empty prefix, typed like the rows of `segments` so the recursive column has one collation.
  empty: string;
  // How the walk joins the verbs table. SQLite needs CROSS JOIN to keep the walk as the outer loop; without it
  // the planner scans the table.
  pin: string;
};

// shortcut: Dialect has no insert-if-absent or upsert hook because SQLite and Postgres share ON CONFLICT; add an
// optional hook with this default when #159 needs one.
export const sqliteDialect: Dialect = {
  param: () => "?",
  blob: "BLOB",
  keyText: "TEXT",
  segments: "SELECT key AS i, value AS s FROM json_each(?)",
  empty: "''",
  pin: "CROSS JOIN",
};
export const postgresDialect: Dialect = {
  param: (i) => `$${i}`,
  blob: "BYTEA",
  keyText: 'TEXT COLLATE "C"',
  segments:
    'SELECT (t.o - 1)::int AS i, t.s COLLATE "C" AS s FROM json_array_elements_text(?::json) WITH ORDINALITY AS t(s, o)',
  empty: "'' COLLATE \"C\"",
  pin: "JOIN",
};

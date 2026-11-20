export type Dialect = {
  param(i: number): string; // 1-based placeholder: "?" or "$1"
  blob: string; // "BLOB" | "BYTEA"
  keyText: string; // "TEXT" | 'TEXT COLLATE "C"'
};

// shortcut: Dialect has no insert-if-absent or upsert hook because SQLite and Postgres share ON CONFLICT; add an
// optional hook with this default when #159 needs one.
export const sqliteDialect: Dialect = { param: () => "?", blob: "BLOB", keyText: "TEXT" };
export const postgresDialect: Dialect = {
  param: (i) => `$${i}`,
  blob: "BYTEA",
  keyText: 'TEXT COLLATE "C"',
};

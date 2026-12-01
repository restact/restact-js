import { type Driver, type StoreOptions, schema, sqliteDialect, sqlStore } from "./index.ts";

// The shape of node:sqlite's DatabaseSync, better-sqlite3 and bun:sqlite; nothing is imported from any of them.
export type SqliteLike = {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number | bigint };
  };
};

// shortcut: every statement is prepared on each call, with no statement cache; add one when profiling shows it.
export function sqliteStore(db: SqliteLike, opts: StoreOptions = {}): ReturnType<typeof sqlStore> {
  const driver: Driver = {
    sync: true,
    all: (sql, params) => db.prepare(sql).all(...params) as Record<string, unknown>[],
    // A bigint count (a database opened with readBigInts) is a count.
    run: (sql, params) => Number(db.prepare(sql).run(...params).changes),
    // BEGIN IMMEDIATE takes the write lock before the first statement, so nothing slips between the two.
    batch: (stmts) => {
      db.prepare("BEGIN IMMEDIATE").run();
      try {
        const out = stmts.map((s) => Number(db.prepare(s.sql).run(...s.params).changes));
        db.prepare("COMMIT").run();
        return out;
      } catch (e) {
        try {
          db.prepare("ROLLBACK").run();
        } catch {
          // The original error is the one to report.
        }
        throw e;
      }
    },
  };
  for (const stmt of schema(sqliteDialect, opts)) driver.run(stmt, []);
  return sqlStore(driver, sqliteDialect, opts);
}

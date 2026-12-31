import { type Driver, type StoreOptions, schema, sqliteDialect, sqlStore } from "./index.ts";
import { statementCache } from "./statements.ts";

// The shape of node:sqlite's DatabaseSync, better-sqlite3 and bun:sqlite; nothing is imported from any of them.
export type SqliteLike = {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number | bigint };
  };
};

export function sqliteStore(db: SqliteLike, opts: StoreOptions = {}): ReturnType<typeof sqlStore> {
  const cached = statementCache(db);
  // A bigint count (a database opened with readBigInts) is a count.
  const run = (sql: string, params: readonly unknown[]) =>
    cached(sql, params, (st) => Number(st.run(...params).changes));
  const driver: Driver = {
    sync: true,
    all: (sql, params) =>
      cached(sql, params, (st) => st.all(...params) as Record<string, unknown>[]),
    run,
    // BEGIN IMMEDIATE takes the write lock before the first statement, so nothing slips between the two.
    batch: (stmts) => {
      run("BEGIN IMMEDIATE", []);
      try {
        const out = stmts.map((s) => run(s.sql, s.params));
        run("COMMIT", []);
        return out;
      } catch (e) {
        try {
          run("ROLLBACK", []);
        } catch {
          // The original error is the one to report.
        }
        throw e;
      }
    },
  };
  for (const stmt of schema(sqliteDialect, opts)) db.prepare(stmt).run();
  return sqlStore(driver, sqliteDialect, opts);
}

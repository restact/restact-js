import { type Driver, type StoreOptions, schema, sqliteDialect, sqlStore } from "./index.ts";

// The shape of a D1 binding; nothing is imported from Cloudflare.
export type D1Like = {
  prepare(sql: string): {
    bind(...params: unknown[]): {
      all(): Promise<{ results: Record<string, unknown>[] }>;
      run(): Promise<{ meta: { changes: number } }>;
    };
  };
};

export function d1Store(db: D1Like, opts: StoreOptions = {}): ReturnType<typeof sqlStore> {
  const driver: Driver = {
    // D1 returns a BLOB as an array of numbers; the store converts and checks it.
    all: async (sql, params) =>
      (
        await db
          .prepare(sql)
          .bind(...params)
          .all()
      ).results,
    // A count that is not a number is NaN, which loses a conditional write.
    run: async (sql, params) => {
      const c = (
        await db
          .prepare(sql)
          .bind(...params)
          .run()
      ).meta.changes;
      return typeof c === "number" ? c : Number.NaN;
    },
    // One chunk per query: through miniflare, one SELECT of 32 chunks of 1 MiB kills the runtime (a few work), and
    // reads cost about the same per MiB whatever the group size.
    chunksPerRead: 1,
  };
  return sqlStore(driver, sqliteDialect, opts);
}

export function d1Schema(opts: StoreOptions = {}): string[] {
  return schema(sqliteDialect, opts);
}

import { type Driver, type StoreOptions, schema, sqliteDialect, sqlStore } from "./index.ts";

// The shape of a D1 binding; nothing is imported from Cloudflare.
type D1Bound = {
  all(): Promise<{ results: Record<string, unknown>[] }>;
  run(): Promise<{ meta: { changes: number } }>;
};
export type D1Like = {
  prepare(sql: string): { bind(...params: unknown[]): D1Bound };
  // The batch must run as one transaction, atomic and isolated (D1's does). A binding that cannot promise that must
  // not provide batch; without it the store has no putBound or deleteBound.
  batch?(statements: D1Bound[]): Promise<{ meta: { changes: number } }[]>;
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
    ...(db.batch
      ? {
          batch: async (stmts) =>
            (
              await (db.batch as NonNullable<D1Like["batch"]>)(
                stmts.map((s) => db.prepare(s.sql).bind(...s.params)),
              )
            ).map((r) => (typeof r.meta.changes === "number" ? r.meta.changes : Number.NaN)),
        }
      : {}),
    // One chunk per query: through miniflare, one SELECT of 32 chunks of 1 MiB kills the runtime (a few work), and
    // reads cost about the same per MiB whatever the group size.
    chunksPerRead: 1,
    // D1 documents a limit of 2,000,000 bytes on a row.
    maxRowBytes: 2_000_000,
  };
  return sqlStore(driver, sqliteDialect, opts);
}

export function d1Schema(opts: StoreOptions = {}): string[] {
  return schema(sqliteDialect, opts);
}

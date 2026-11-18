import { type Driver, postgresDialect, type StoreOptions, schema, sqlStore } from "./index.ts";

// The shape of pg's Pool.query and a postgres.js wrapper; nothing is imported from either.
export type PgQuery = (
  sql: string,
  params: unknown[],
) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;

export function postgresStore(
  query: PgQuery,
  opts: StoreOptions = {},
): ReturnType<typeof sqlStore> {
  const driver: Driver = {
    all: async (sql, params) => (await query(sql, [...params])).rows,
    // 40001 (serialization failure) is a lost race. The glue cannot tell a conditional write from another statement,
    // so it reports 0 rows for all of them; the store reads 0 as a lost race, a failed chunk insert or nothing to
    // delete.
    run: async (sql, params) => {
      try {
        return (await query(sql, [...params])).rowCount ?? 0;
      } catch (e) {
        if ((e as { code?: unknown } | null)?.code === "40001") return 0;
        throw e;
      }
    },
  };
  return sqlStore(driver, postgresDialect, opts);
}

export function postgresSchema(opts: StoreOptions = {}): string[] {
  return schema(postgresDialect, opts);
}

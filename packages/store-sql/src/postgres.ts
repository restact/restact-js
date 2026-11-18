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
    run: async (sql, params) => (await query(sql, [...params])).rowCount ?? 0,
    // A 40001 (serialization failure) aborts a conditional write, which the store counts as a lost race. Under
    // SERIALIZABLE it does not always mean a competing writer. The store asks only after a conditional write fails.
    lostRace: (e) => (e as { code?: unknown } | null)?.code === "40001",
  };
  return sqlStore(driver, postgresDialect, opts);
}

export function postgresSchema(opts: StoreOptions = {}): string[] {
  return schema(postgresDialect, opts);
}

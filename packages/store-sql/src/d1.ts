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

// D1 returns a BLOB as an array of numbers; the store is handed a plain Uint8Array.
const plain = (v: unknown): unknown => {
  if (Array.isArray(v)) return Uint8Array.from(v as number[]);
  if (ArrayBuffer.isView(v))
    return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  if (Object.prototype.toString.call(v) === "[object ArrayBuffer]")
    return new Uint8Array(v as ArrayBuffer);
  return v;
};

export function d1Store(db: D1Like, opts: StoreOptions = {}): ReturnType<typeof sqlStore> {
  const driver: Driver = {
    all: async (sql, params) =>
      (
        await db
          .prepare(sql)
          .bind(...params)
          .all()
      ).results.map((row) =>
        Object.fromEntries(Object.entries(row).map(([c, v]) => [c, plain(v)])),
      ),
    run: async (sql, params) =>
      (
        await db
          .prepare(sql)
          .bind(...params)
          .run()
      ).meta.changes,
    // One chunk per query: a group of 1 MiB chunks kills miniflare's runtime, and reads cost about the same per
    // MiB whatever the group size.
    chunksPerRead: 1,
  };
  return sqlStore(driver, sqliteDialect, opts);
}

export function d1Schema(opts: StoreOptions = {}): string[] {
  return schema(sqliteDialect, opts);
}

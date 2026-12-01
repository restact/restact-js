// The artifact sweep (stackumi/restact-js#173) over a real D1 binding served by miniflare, a statement of which may
// bind at most 100 parameters.
import { type Driver, sqliteDialect } from "../src/index.ts";
import { dbP, freshPrefix, install } from "./d1.helpers.ts";
import { sweepCases } from "./sweepCases.ts";

// The driver d1Store builds, so the store and the sweep run the statements a D1 host runs.
const d1Driver = (db: Awaited<typeof dbP>): Driver => ({
  all: async (sql, params) =>
    (
      await db
        .prepare(sql)
        .bind(...params)
        .all()
    ).results,
  run: async (sql, params) =>
    (
      await db
        .prepare(sql)
        .bind(...params)
        .run()
    ).meta.changes,
  chunksPerRead: 1,
});

sweepCases({
  name: "d1",
  make: async () => {
    const prefix = freshPrefix();
    await install(prefix);
    return { driver: d1Driver(await dbP), dialect: sqliteDialect, prefix };
  },
});

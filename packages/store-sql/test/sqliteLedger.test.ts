import { DatabaseSync } from "node:sqlite";
import { sqliteDialect, sqlStore } from "../src/index.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { type Call, driverFor } from "./helpers.ts";
import { sqlLedgerSuite } from "./ledger.helpers.ts";

// One in-memory database per prefix; sqliteStore runs the exported schema on open, as a host's start-up does.
const dbs = new Map<string, DatabaseSync>();
let seq = 0;
sqlLedgerSuite({
  label: "sqliteStore",
  fresh: () => {
    const p = `sl_${(seq++).toString(36)}_`;
    dbs.set(p, new DatabaseSync(":memory:"));
    return p;
  },
  migrate: async (p) => {
    const { schema, sqliteDialect } = await import("../src/index.ts");
    for (const s of schema(sqliteDialect, { prefix: p })) (dbs.get(p) as DatabaseSync).exec(s);
  },
  exec: async (sql) => {
    const p = [...dbs.keys()].find((k) => sql.includes(k)) as string;
    (dbs.get(p) as DatabaseSync).exec(sql);
  },
  rows: async (sql) => {
    const p = [...dbs.keys()].find((k) => sql.includes(k)) as string;
    return (dbs.get(p) as DatabaseSync).prepare(sql).all() as Record<string, unknown>[];
  },
  open: async (p, opts) => sqliteStore(dbs.get(p) as DatabaseSync, { prefix: p, ...opts }),
  // sqliteStore runs the schema on construction, so this builds the store over the driver alone; async, because a sync driver checks the schema at construction.
  openRecorded: async (p, sql) => {
    const { schema, sqliteDialect } = await import("../src/index.ts");
    for (const s of schema(sqliteDialect, { prefix: p })) (dbs.get(p) as DatabaseSync).exec(s);
    const log: Call[] = [];
    // `log` fills as the driver runs; the statements are copied out after each call.
    const inner = driverFor(dbs.get(p) as DatabaseSync, "async", log);
    const driver = {
      ...inner,
      all: (s: string, q: readonly unknown[]) => {
        sql.push(s);
        return inner.all(s, q);
      },
      run: (s: string, q: readonly unknown[]) => {
        sql.push(s);
        return inner.run(s, q);
      },
    };
    return sqlStore(driver, sqliteDialect, { prefix: p });
  },
  openInstalled: async (p) =>
    sqlStore(driverFor(dbs.get(p) as DatabaseSync, "async"), sqliteDialect, { prefix: p }),
});

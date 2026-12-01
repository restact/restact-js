// The schema 2 cells on SQLite (#166, ADR 0033); the Postgres and D1 files run the same cells on their servers.

import type { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { sqliteDialect, sqlStore } from "../src/index.ts";
import { driverFor, freshDb } from "./helpers.ts";
import { type SchemaEnv, schemaTwoCases } from "./schemaTwo.cases.ts";

let db: DatabaseSync;
const env: SchemaEnv = {
  dialect: sqliteDialect,
  fresh: async () => {
    db = freshDb({ schema: false });
    return "restact_";
  },
  exec: async (sql) => {
    db.exec(sql);
  },
  rows: async (sql) => db.prepare(sql).all() as Record<string, unknown>[],
  indexes: async (table) =>
    (db.prepare(`SELECT name FROM pragma_index_list('${table}')`).all() as { name: string }[]).map(
      (i) =>
        (
          db.prepare(`SELECT name FROM pragma_index_info('${i.name}') ORDER BY seqno`).all() as {
            name: string;
          }[]
        ).map((c) => c.name),
    ),
  store: (prefix) => sqlStore(driverFor(db, "async"), sqliteDialect, { prefix }) as never,
};

describe("sqlite schema 2", () => {
  schemaTwoCases(it, env);
});

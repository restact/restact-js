// Create-only uploads over the SQLite and D1 stores: of two concurrent ones exactly one creates the verb. Postgres runs
// the same cases in postgres.test.ts, on its connection pool.
import { DatabaseSync } from "node:sqlite";
import { createOnlyUploads } from "../../core/test/createOnly.cases.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { make } from "./d1.helpers.ts";

createOnlyUploads("sqliteStore", () => sqliteStore(new DatabaseSync(":memory:")));
createOnlyUploads("d1Store", () => make());

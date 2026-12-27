// A verb's delete over the SQLite and D1 stores. Postgres runs the same cases in postgres.test.ts, on its connection
// pool.
import { DatabaseSync } from "node:sqlite";
import { sqliteStore } from "../src/sqlite.ts";
import { make } from "./d1.helpers.ts";
import { verbDeleteCases } from "./verbDelete.cases.ts";

verbDeleteCases("sqliteStore", () => sqliteStore(new DatabaseSync(":memory:")));
verbDeleteCases("d1Store", () => make());

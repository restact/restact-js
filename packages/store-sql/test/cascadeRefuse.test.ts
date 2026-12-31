// DELETE ?_cascade=refuse over the SQLite and D1 stores. Postgres runs the same cases in postgres.test.ts, on its
// connection pool.
import { DatabaseSync } from "node:sqlite";
import { cascadeRefuseCases } from "../../core/test/cascadeRefuse.cases.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { make } from "./d1.helpers.ts";

cascadeRefuseCases("sqliteStore", () => sqliteStore(new DatabaseSync(":memory:")));
cascadeRefuseCases("d1Store", () => make());

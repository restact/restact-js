import { DatabaseSync } from "node:sqlite";
import { newPathCases } from "../../core/test/newPath.cases.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { make } from "./d1.helpers.ts";

newPathCases("sqliteStore", () => sqliteStore(new DatabaseSync(":memory:")));
newPathCases("d1Store", () => make());

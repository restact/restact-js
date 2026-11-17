// The contract suites exactly as a host runs them (the core README's "Stores"), over node:sqlite.

import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { objectStoreContract, verbStoreContract } from "@restact/core/contract";
import { sqliteStore } from "../src/sqlite.ts";

// The object suite's `children` cases walk as few as 2 rows, so only a page size of 1 makes every paging case
// send a cursor.
for (const [label, opts] of [
  ["default page size", {}],
  ["pageSize 1", { pageSize: 1 }],
] as const) {
  objectStoreContract({ describe, it }, `sqliteStore, ${label}`, () => {
    return sqliteStore(new DatabaseSync(":memory:"), opts).objects;
  });
  verbStoreContract({ describe, it }, `sqliteStore, ${label}`, () => {
    return sqliteStore(new DatabaseSync(":memory:"), opts).verbs;
  });
}

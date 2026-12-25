// The contract suites exactly as a host runs them (the core README's "Stores"), over node:sqlite.

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  artifactStoreContract,
  objectStoreContract,
  verbStoreContract,
} from "@restact/core/contract";
import { sqliteStore } from "../src/sqlite.ts";

artifactStoreContract({ describe, it }, "sqliteStore", () => {
  return sqliteStore(new DatabaseSync(":memory:")).artifacts;
});

// The object suite's `children` cases walk as few as 2 rows, so only a page size of 1 makes every paging case
// send a cursor.
for (const [label, opts] of [
  ["default page size", {}],
  ["pageSize 1", { pageSize: 1 }],
] as const) {
  objectStoreContract(
    { describe, it },
    `sqliteStore, ${label}`,
    () => {
      return sqliteStore(new DatabaseSync(":memory:"), opts).objects;
    },
    { scan: true, scanDescending: true },
  );
  objectStoreContract(
    { describe, it },
    `sqliteStore, ${label}, guard`,
    () => sqliteStore(new DatabaseSync(":memory:"), opts).objects,
    { guard: true },
  );
  verbStoreContract(
    { describe, it },
    `sqliteStore, ${label}`,
    () => {
      return sqliteStore(new DatabaseSync(":memory:"), opts).verbs;
    },
    () => sqliteStore(new DatabaseSync(":memory:"), opts),
  );
}

describe("sqliteStore scan", () => {
  it("defines scan, so the core can serve verb-object-query on it (ADR 0031)", () => {
    const { objects } = sqliteStore(new DatabaseSync(":memory:"));
    assert.equal(typeof (objects as { scan?: unknown }).scan, "function");
  });
});

// The deleteBound contract cases return early on a store without it, so each shipped store must have it.
it("sqlite: verbs has deleteBound", () => {
  assert.equal(typeof sqliteStore(new DatabaseSync(":memory:")).verbs.deleteBound, "function");
});

// #166: the contract cases for `usage` return early on a store without it, so each shipped store must have it.
describe("sqliteStore usage", () => {
  it("objects and verbs each have a usage method", () => {
    const { objects, verbs } = sqliteStore(new DatabaseSync(":memory:"));
    assert.equal(typeof (objects as { usage?: unknown }).usage, "function");
    assert.equal(typeof (verbs as { usage?: unknown }).usage, "function");
  });
});

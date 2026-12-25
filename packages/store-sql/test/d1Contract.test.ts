// The store contracts over a real D1 binding served by miniflare (ADR 0016), the default page size. The pageSize 1 walk
// is d1ContractPaged.test.ts: its own file so the two run in separate processes, as the slowest part of store-sql.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  artifactStoreContract,
  objectStoreContract,
  verbStoreContract,
} from "@restact/core/contract";
import { make } from "./d1.helpers.ts";

// Page size never reaches the artifact store, so that suite runs once.
artifactStoreContract({ describe, it }, "d1Store", async () => (await make()).artifacts);
objectStoreContract(
  { describe, it },
  "d1Store, default page size",
  async () => (await make()).objects,
  { scan: true, scanDescending: true },
);
verbStoreContract(
  { describe, it },
  "d1Store, default page size",
  async () => (await make()).verbs,
  async () => make(),
);
objectStoreContract(
  { describe, it },
  "d1Store, default page size, guard",
  async () => (await make()).objects,
  { guard: true },
);

describe("d1Store scan", () => {
  it("defines scan, so the core can serve verb-object-query on it (ADR 0031)", async () => {
    const { objects } = await make();
    assert.equal(typeof (objects as { scan?: unknown }).scan, "function");
  });
});

// The deleteBound contract cases return early on a store without it, so each shipped store must have it.
it("d1: verbs has deleteBound", async () => {
  assert.equal(typeof (await make()).verbs.deleteBound, "function");
});

// #166: the contract cases for `usage` return early on a store without it, so each shipped store must have it.
describe("d1Store usage", () => {
  it("objects and verbs each have a usage method", async () => {
    const { objects, verbs } = await make();
    assert.equal(typeof (objects as { usage?: unknown }).usage, "function");
    assert.equal(typeof (verbs as { usage?: unknown }).usage, "function");
  });
});

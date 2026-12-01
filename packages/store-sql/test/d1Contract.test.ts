// The store contracts over a real D1 binding served by miniflare (ADR 0016), the default page size. The pageSize 1 walk
// is d1ContractPaged.test.ts: its own file so the two run in separate processes, as the slowest part of store-sql.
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

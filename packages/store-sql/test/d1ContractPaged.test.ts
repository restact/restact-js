// The object and verb store contracts over a real D1 binding served by miniflare (ADR 0016) with pageSize 1, which
// sends a cursor on every page of the suites' small walks. The default page size is d1Contract.test.ts.
import { describe, it } from "node:test";
import { objectStoreContract, verbStoreContract } from "@restact/core/contract";
import { make } from "./d1.helpers.ts";

const opts = { pageSize: 1 };
objectStoreContract(
  { describe, it },
  "d1Store, pageSize 1",
  async () => (await make(opts)).objects,
  { scan: true, scanDescending: true },
);
verbStoreContract(
  { describe, it },
  "d1Store, pageSize 1",
  async () => (await make(opts)).verbs,
  async () => make(opts),
);
objectStoreContract(
  { describe, it },
  "d1Store, pageSize 1, guard",
  async () => (await make(opts)).objects,
  { guard: true },
);

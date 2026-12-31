// The store contract suites, for a host to run against its own store with its own test runner.
// The paging cases walk as few as 2 rows: build a store that pages with a page size of 1 in `make`, or a case whose
// rows fit in one page passes without sending a cursor. A store without `children` passes the `children` cases
// without running them, because TestApi has no skip.
export { artifactStoreContract } from "./artifactStore.ts";
export { requestLedgerContract } from "./ledger.ts";
export { objectStoreContract } from "./objectStore.ts";
export { secretsBackendContract } from "./secretsBackend.ts";
export { verbStoreContract } from "./verbStore.ts";

// The two functions of a runner such as node:test, which this repository tests with.
// vitest has the same `describe` and `it` shape.
export type TestApi = {
  describe(name: string, fn: () => void): unknown;
  it(name: string, fn: () => Promise<void>): unknown;
};

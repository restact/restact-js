// The store contract suites, for a host to run against its own store with its own test runner.
export { artifactStoreContract } from "./artifactStore.ts";
export { objectStoreContract } from "./objectStore.ts";
export { verbStoreContract } from "./verbStore.ts";

// The two functions of a runner such as node:test, which this repository tests with.
// vitest has the same `describe` and `it` shape.
export type TestApi = {
  describe(name: string, fn: () => void): unknown;
  it(name: string, fn: () => Promise<void>): unknown;
};

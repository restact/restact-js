// What each smoke runtime's in-process runner reports for asyncImports. One table for the runner and core smokes, so a
// runtime that gains or loses JSPI is a single edit. Node 22 has no smoke; its rows are in the test suite.
export const ASYNC_IMPORTS = { deno: true, bun: true, workerd: true } as const;

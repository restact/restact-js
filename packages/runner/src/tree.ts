// The tree a call belongs to (ADR 0026 sections 8 and 9; ADR 0023 amendment 2026-12-04), for the pool, the scheduler and
// the in-process runner. The definition stays in workerd/slots.ts, which the workerd front's closure already holds.

import { failed } from "./call.ts";
import { parseTree } from "./workerd/slots.ts";

export { ANON, isId, parseTree, readOptions, type Tree } from "./workerd/slots.ts";

// A malformed tree is the caller's bug: host-error before anything runs, on every driver.
export const badTree = () =>
  failed(
    "host-error",
    "tree must be { token, tenant?, nested? }: a printable ASCII token, a tenant of anon or lowercase hex, a boolean nested",
  );
export const checkTree = (tree: unknown) => (parseTree(tree) === null ? badTree() : null);

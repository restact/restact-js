// The pool's wasm component cap is internal: no option or export lets an embedder lift the in-process 1 MiB cap.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as root from "../src/index.ts";
import * as node from "../src/node/index.ts";

const MiB = 1024 * 1024;

for (const [label, entry] of [
  ["root", root],
  ["node", node],
] as const) {
  test(`${label}: __wasmCaps is ignored and the cap stays 1 MiB`, () => {
    for (const component of [1e9, Number.NaN]) {
      const r = entry.createRunner({ __wasmCaps: { component, memory: 1e12 } } as never);
      assert.equal(r.wasmVerbs.maxComponentBytes, 1 * MiB);
      assert.equal(r.wasmVerbs.maxMemoryBytes, 16 * MiB);
    }
  });

  test(`${label}: no symbol is exported`, () => {
    assert.ok(Object.values(entry).every((v) => typeof v !== "symbol"));
  });
}

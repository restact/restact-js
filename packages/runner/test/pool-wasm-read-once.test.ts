// createPool reads each option once, so a getter cannot answer differently to the check and to the use.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPool } from "../src/node/pool.ts";

test("createPool reads opts.wasm once, at construction and across a call", async () => {
  let reads = 0;
  const opts = {
    size: 1,
    get wasm() {
      reads++;
      // A source whose bytes fail, so the call below ends quickly without compiling the runner.
      return {
        bytes: async (): Promise<Uint8Array> => {
          throw new Error("no bytes in this test");
        },
      };
    },
  };
  const pool = createPool(opts);
  try {
    assert.equal(reads, 1, "construction read wasm more than once");
    await pool.validate("function invoke() { return 1; }");
    assert.equal(reads, 1, "a call read wasm again");
  } finally {
    await pool.close();
  }
});

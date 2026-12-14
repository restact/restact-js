// ADR 0010 section 7: the core advertises composition only for a driver that ends a running invocation at the deadline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPool } from "../src/node/index.ts";
import { jspiAvailable } from "../src/suspend.ts";
import { ensureGen } from "./helpers.ts";
import { makeRunner } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const source = () => {
  const gen = ensureGen();
  return { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };
};

test("the Node pool composes", async () => {
  const threads = createPool({ wasm: source() });
  try {
    assert.equal((threads as unknown as { composes?: boolean }).composes, true);
  } finally {
    await threads.close();
  }
});

// The seam needs JSPI (#599), so Node 22 skips it.
test("the pool over child processes does not compose (the Deno and Bun case, through the seam)", {
  skip: !jspiAvailable() && "child slots need JSPI (#599)",
}, async () => {
  const children = createPool({ wasm: source(), __childSlots: true } as never);
  try {
    assert.equal((children as unknown as { composes?: boolean }).composes, false);
  } finally {
    await children.close();
  }
});

test("createPool().preempts is true and createRunner().preempts is false", async () => {
  const pool = await makePool();
  const runner = await makeRunner();
  try {
    assert.equal((pool as unknown as { preempts?: boolean }).preempts, true);
    assert.equal((runner as unknown as { preempts?: boolean }).preempts, false);
  } finally {
    await pool.close();
    await runner.close();
  }
});

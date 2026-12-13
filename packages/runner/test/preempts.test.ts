// ADR 0010 section 7: the core advertises composition only for a driver that ends a running invocation at the deadline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPool } from "../src/node/index.ts";
import { ensureGen } from "./helpers.ts";
import { makeRunner } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

test("the Node pool composes; the pool over child processes does not (the Deno and Bun case, through the seam)", async () => {
  const gen = ensureGen();
  const source = { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };
  const threads = createPool({ wasm: source });
  const children = createPool({ wasm: source, __childSlots: true } as never);
  try {
    assert.equal((threads as unknown as { composes?: boolean }).composes, true);
    assert.equal((children as unknown as { composes?: boolean }).composes, false);
  } finally {
    await threads.close();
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

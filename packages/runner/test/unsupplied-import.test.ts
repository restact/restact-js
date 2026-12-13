// #594: an unsupplied host import is named and minted on every Node driver; the child slots are the red ones.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createRunner } from "../src/index.ts";
import { createPool } from "../src/node/index.ts";
import { ensureGen } from "./helpers.ts";
import { type Case, unsuppliedCases } from "./unsupplied-import.ts";

const wasm = () => {
  const gen = ensureGen();
  return { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };
};

const expectAll = (cases: Case[]) => {
  assert.ok(cases.length >= 4, "the cases ran");
  for (const c of cases) assert.ok(c.pass, `${c.name}: ${JSON.stringify(c.detail)}`);
};

test("the in-process runner names an unsupplied import", async () => {
  const r = createRunner({ wasm: wasm() } as never);
  try {
    expectAll(await unsuppliedCases(r as never));
  } finally {
    r.close();
  }
});

test("the Node thread pool names an unsupplied import", async () => {
  const pool = createPool({ size: 1, maxWorkers: 2, wasm: wasm() } as never);
  try {
    expectAll(await unsuppliedCases(pool as never));
  } finally {
    await pool.close();
  }
});

// The child-process pool is held to the same cases by the Deno and Bun smokes (test/smoke/pool.ts), the runtimes it ships on.
// Node's __childSlots seam is not used here: a publish with no import hangs to its deadline there, which is not this bug.

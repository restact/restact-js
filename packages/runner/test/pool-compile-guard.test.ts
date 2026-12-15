// What the compile limit measures (restact-js #619, ADR 0023 section 1): the compile's own run on a ready executor, not
// the cold load of the compiler or the executor's start. The pool's `__validateMs` is the limit, kept short.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { wasmCompiler } from "../gen/integrity.js";
import { compileModules } from "../src/load.ts";
import type { Pool } from "../src/node/pool.ts";
import { ensureGen } from "./helpers.ts";
import { makePool } from "./pool-helpers.ts";
import { fixture, type wasmVerbsOf } from "./wasm-contract.ts";

type Wasm = ReturnType<typeof wasmVerbsOf>;
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LIMIT_MS = 1_500;
const LOAD_DELAY_MS = 3_000; // past the limit, and the compile itself is a small fraction of it

// A source whose compiler modules arrive late: the cold load alone outlasts the limit. The runner modules are not delayed.
function slowCompilerLoad() {
  const gen = ensureGen();
  const seen = { delayed: 0 };
  return {
    seen,
    source: {
      bytes: async (n: string) => {
        if (n in wasmCompiler) {
          seen.delayed++;
          await nap(LOAD_DELAY_MS);
        }
        return new Uint8Array(readFileSync(join(gen, n)));
      },
    },
  };
}

test("pool compile guard: a cold compiler load that outlasts the limit does not end a fast compile timeout", async () => {
  const slow = slowCompilerLoad();
  const p = await makePool({ size: 1, wasm: slow.source, __validateMs: LIMIT_MS });
  try {
    const t0 = Date.now();
    const o = await (p as unknown as Pool & { wasmVerbs: Wasm }).wasmVerbs.compile(
      fixture("probe"),
      { recompile: false },
    );
    assert.ok(slow.seen.delayed > 0, "the compiler load was not delayed: the test proved nothing");
    assert.ok(
      o.ok,
      "the compile ended " +
        (o.ok ? "" : o.error.code) +
        " after " +
        (Date.now() - t0) +
        " ms though its own run was fast: the cold load was charged to it",
    );
    assert.ok(Date.now() - t0 >= LOAD_DELAY_MS, "the compile did not wait for the delayed load");
  } finally {
    await p.close();
  }
});

// Guard: the limit still ends a compile that runs past it on a ready executor (a 5 ms limit, as the pool's existing
// timeout test), even when the compiler's cold load was slow and is no longer counted.
test("pool compile guard: a compile that runs past the limit on a ready executor still ends timeout", async () => {
  const gen = ensureGen();
  const bytes = async (n: string) => new Uint8Array(readFileSync(join(gen, n)));
  const modules = {
    ...(await compileModules({ bytes })),
    ...(await compileModules({ bytes }, wasmCompiler)),
  };
  const p = await makePool({ size: 1, wasm: { modules }, __validateMs: 5 });
  try {
    assert.ok((await p.validate("1")).ok); // the worker is up
    const o = await (p as unknown as Pool & { wasmVerbs: Wasm }).wasmVerbs.compile(
      fixture("probe"),
      { recompile: false },
    );
    assert.ok(!o.ok, "a compile past its limit succeeded");
    assert.equal(o.error.code, "timeout");
    assert.ok((await p.validate("1")).ok, "the killed worker is replaced");
  } finally {
    await p.close();
  }
});

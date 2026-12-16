// restactd#1238: the shipped runner declares a maximum for its linear memory, so memory outside the QuickJS heap is
// bounded by the module, not only by the size caps (ADR 0003, Memory). The modules checked are the transpiled core
// modules of vendor/js_runner.wasm, whose hashes scripts/transpile.ts pins to js_runner.json.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import integrity from "../gen/integrity.js";
import { createRunner } from "../src/index.ts";
import { ensureGen } from "./helpers.ts";
import { bytes, fail, ok, text, verb } from "./invoke-helpers.ts";
import { makePool } from "./pool-helpers.ts";

const PAGE = 65536;

type Limits = { min: number; max?: number; shared: boolean };
// The memories a core module imports or defines, from its import (2) and memory (5) sections.
function memories(wasm: Uint8Array): { imported: Limits[]; defined: Limits[] } {
  let at = 8; // magic and version
  const u = (): number => {
    let r = 0;
    let shift = 0;
    for (;;) {
      const b = wasm[at++] as number;
      r += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return r;
      shift += 7;
    }
  };
  const name = () => {
    const n = u();
    at += n;
  };
  const limits = (): Limits => {
    const flag = u();
    const min = u();
    return { min, max: flag & 1 ? u() : undefined, shared: (flag & 2) !== 0 };
  };
  const out = { imported: [] as Limits[], defined: [] as Limits[] };
  while (at < wasm.length) {
    const id = wasm[at++] as number;
    const size = u();
    const end = at + size;
    if (id === 5) for (let n = u(); n > 0; n--) out.defined.push(limits());
    if (id === 2) {
      for (let n = u(); n > 0; n--) {
        name();
        name();
        const kind = wasm[at++] as number;
        if (kind === 0)
          u(); // func: type index
        else if (kind === 1) {
          at++; // table: reftype
          const flag = u();
          u();
          if (flag & 1) u();
        } else if (kind === 2) out.imported.push(limits());
        else if (kind === 3)
          at += 2; // global: type, mutability
        else u(); // tag
      }
    }
    at = end;
  }
  return out;
}

test("every memory the shipped js runner uses declares a maximum", () => {
  const gen = ensureGen();
  const found: string[] = [];
  let total = 0;
  for (const name of Object.keys(integrity)) {
    const m = memories(new Uint8Array(readFileSync(join(gen, name))));
    for (const l of [...m.imported, ...m.defined]) {
      total++;
      assert.notEqual(l.max, undefined, `${name} declares a memory with no maximum`);
      // Measured at nightly-20261215 (the same on nightly-20261123): js_runner.core.wasm, min 19 pages, max 2560 pages (160 MiB).
      assert.ok(
        (l.max as number) <= 2560,
        `${name} max ${l.max} pages is above the recorded 160 MiB`,
      );
      found.push(
        `${name} min ${l.min} max ${l.max} pages (${((l.max as number) * PAGE) / 1048576} MiB)`,
      );
    }
  }
  assert.ok(total >= 1, "no memory found in the runner's core modules");
  console.log(found.join("\n"));
});

// The runner's own heap guard is what answers a script that outgrows the 24 MiB heap; this is what the embedder
// sees, on both drivers, and the host stays usable after.
for (const [name, make] of [
  ["in process", async () => createRunnerFor()],
  ["pool", async () => makePool()],
] as const) {
  test(`${name}: a script that grows past the 24 MiB heap is memory-limit, minted, and the host stays usable`, async () => {
    const d = (await make()) as unknown as ReturnType<typeof createRunner>;
    try {
      const body = "var k = []; for (;;) k.push(new Uint8Array(1 << 20));";
      const e = fail(await d.invoke(verb(body), bytes(""), { deadlineMs: 30_000 }));
      assert.deepEqual([e.code, e.minted], ["memory-limit", true]);
      assert.equal(
        text(ok(await d.invoke(verb("return 'up'"), bytes(""), { deadlineMs: 30_000 }))),
        "up",
      );
    } finally {
      await d.close();
    }
  });
}

function createRunnerFor() {
  const gen = ensureGen();
  return createRunner({ wasm: { bytes: async (n) => new Uint8Array(readFileSync(join(gen, n))) } });
}

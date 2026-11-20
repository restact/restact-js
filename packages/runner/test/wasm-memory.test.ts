// #44's Node half: the runner's linear-memory peak at the 16 MiB in-process ceiling (ADR 0015 section 5, ruling K).
// The 84 MiB bound is derived from restactd's figures, not measured here: the isolate's 122.1 MiB, less the host's
// 13 MiB baseline, less a 12 MiB input and its output copy held outside the runner.
// Declared first so the stand-in wraps WebAssembly.instantiate before jco's default instantiateCore calls it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ensureGen } from "./helpers.ts";
import { fixture, type WasmRunner, wasmVerbsOf } from "./wasm-contract.ts";

const MiB = 1024 * 1024;
const instances: WebAssembly.Instance[] = [];
let wrapped = 0;
const realInstantiate = WebAssembly.instantiate;
// biome-ignore lint/suspicious/noExplicitAny: the overloads differ by argument; the wrapper only records the result.
(WebAssembly as any).instantiate = async (...args: any[]) => {
  wrapped++;
  const out = await (realInstantiate as any).apply(WebAssembly, args);
  instances.push("instance" in out ? out.instance : out);
  return out;
};

const gen = ensureGen();
const wasm = { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };

// Sum of buffer sizes over the distinct memories the instances created since `from` export.
function peak(from: number): { total: number; memories: number } {
  const seen = new Set<WebAssembly.Memory>();
  for (const i of instances.slice(from)) {
    for (const v of Object.values(i.exports)) if (v instanceof WebAssembly.Memory) seen.add(v);
  }
  let total = 0;
  for (const m of seen) total += m.buffer.byteLength;
  return { total, memories: seen.size };
}

async function growAt(memoryBytes: number) {
  const { createRunner } = await import("../src/index.ts");
  const r = createRunner({ wasm: wasm as never }) as unknown as WasmRunner;
  const v = wasmVerbsOf(r);
  const c = await v.compile(fixture("probe"), { recompile: false });
  assert.ok(c.ok);
  const from = instances.length; // the compile's instances are not the RUN's
  const o = await v.invoke(c.value.artifact, Uint8Array.of(9), {
    expectedSha256: c.value.artifactSha256,
    fuel: 1e10,
    memoryBytes,
    deadlineMs: 60_000,
  });
  await r.close();
  assert.ok(
    wrapped > 0,
    "the WebAssembly.instantiate wrapper must have fired, or this proves nothing",
  );
  assert.ok(o.ok, JSON.stringify(o));
  assert.equal(o.value.length, 0);
  const p = peak(from);
  assert.ok(p.memories > 0, "at least one instance memory must be recorded");
  return p.total;
}

test("the worst growth at the 16 MiB ceiling keeps the runner's linear memory under 84 MiB", async () => {
  const { createRunner } = await import("../src/index.ts");
  const r = createRunner({ wasm: wasm as never }) as unknown as WasmRunner;
  assert.equal(wasmVerbsOf(r).maxMemoryBytes, 16 * MiB);
  await r.close();
  const total = await growAt(16 * MiB);
  console.log(`runner linear-memory peak at 16 MiB: ${(total / MiB).toFixed(1)} MiB`);
  assert.ok(total <= 84 * MiB, `peak ${(total / MiB).toFixed(1)} MiB exceeds 84 MiB`);
});

// Measured on the pinned pair, the summed linear memory tracks the ceiling at about 1.5 x (25.6 MiB at 16, 49.6 at 32);
// restactd's 127.2 MiB at 32 MiB counts more than the runner's own memory, so only the tracking is asserted here.
test("the measurement tracks the ceiling: growth at 32 MiB peaks at least 16 MiB above 16 MiB", async () => {
  const small = await growAt(16 * MiB);
  const big = await growAt(32 * MiB);
  console.log(`runner linear-memory peak at 32 MiB: ${(big / MiB).toFixed(1)} MiB`);
  assert.ok(big - small >= 16 * MiB, `32 MiB peak ${big / MiB} less 16 MiB peak ${small / MiB}`);
});

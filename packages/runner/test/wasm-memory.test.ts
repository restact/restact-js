// #44's Node half: the runner's linear-memory peak at the 16 MiB in-process ceiling (ADR 0015 section 5, ruling K).
// The 84 MiB bound is derived from restactd's figures, not measured here: the isolate's 122.1 MiB, less the host's
// 13 MiB baseline, less a 12 MiB input and its output copy held outside the runner.
// The wrapper is installed at import time; jco's default instantiateCore reads WebAssembly.instantiate at call time.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { poolCap } from "../src/runner.ts";
import { ensureGen } from "./helpers.ts";
import { fixture, type WasmRunner, wasmVerbsOf } from "./wasm-contract.ts";

const MiB = 1024 * 1024;
const PAGES_AT_16_MIB = 256;
// The pool worker's seam: its component cap and its memory ceiling, passed explicitly.
const POOL_WORKER = { component: 2 * MiB, memory: 512 * MiB };
type Instantiate = (
  ...args: unknown[]
) => Promise<WebAssembly.Instance | { instance: WebAssembly.Instance }>;
const instances: WebAssembly.Instance[] = [];
const realInstantiate = WebAssembly.instantiate as unknown as Instantiate;
(WebAssembly as unknown as { instantiate: Instantiate }).instantiate = async (...args) => {
  const out = await realInstantiate.apply(WebAssembly, args);
  instances.push("instance" in out ? out.instance : out);
  return out;
};

const gen = ensureGen();
const wasm = { bytes: async (n: string) => new Uint8Array(readFileSync(join(gen, n))) };

// Sum of buffer sizes over the distinct memories the RUN's instances (those after `from`) export.
function peak(from: number): number {
  const seen = new Set<WebAssembly.Memory>();
  for (const i of instances.slice(from)) {
    for (const v of Object.values(i.exports)) if (v instanceof WebAssembly.Memory) seen.add(v);
  }
  assert.ok(seen.size > 0, "no instance memory was recorded, so the wrapper did not fire");
  let total = 0;
  for (const m of seen) total += m.buffer.byteLength;
  return total;
}

// Runs one probe growth mode at `memoryBytes`; returns the runner's peak and the guest's final page count.
// `poolWorker` builds the runner the way the pool's worker does (the poolCap seam), which is not clamped to 16 MiB.
async function growAt(mode: number, atBytes?: number, poolWorker = false) {
  const { createRunner } = await import("../src/index.ts");
  const opts = poolWorker ? { wasm, [poolCap]: POOL_WORKER } : { wasm };
  const r = createRunner(opts as never) as unknown as WasmRunner;
  const v = wasmVerbsOf(r);
  const memoryBytes = atBytes ?? v.maxMemoryBytes; // the driver's own ceiling unless a test pins one
  const c = await v.compile(fixture("probe"), { recompile: false });
  assert.ok(c.ok);
  const from = instances.length; // the compile's instances are not the RUN's
  const o = await v.invoke(c.value.artifact, Uint8Array.of(mode), {
    expectedSha256: c.value.artifactSha256,
    fuel: 1e10,
    memoryBytes,
    deadlineMs: 60_000,
  });
  await r.close();
  assert.ok(o.ok, JSON.stringify(o));
  const pages = new DataView(o.value.buffer, o.value.byteOffset, 4).getUint32(0, true);
  const total = peak(from);
  instances.length = 0; // drop every instance so their memories can be collected
  console.log(
    `mode ${mode} at ${memoryBytes / MiB} MiB: ${(total / MiB).toFixed(1)} MiB, ${pages} pages`,
  );
  return { total, pages };
}

test("the in-process ceiling is 16 MiB", async () => {
  const { createRunner } = await import("../src/index.ts");
  const r = createRunner({ wasm: wasm as never }) as unknown as WasmRunner;
  assert.equal(wasmVerbsOf(r).maxMemoryBytes, 16 * MiB);
  await r.close();
});

// restactd's worst case (D12): its final one-page grow doubles the backing Vec. Expect about 65.4 MiB.
test("D12 growth at the 16 MiB ceiling keeps the runner's linear memory under 84 MiB", async () => {
  const { total, pages } = await growAt(9);
  assert.equal(
    pages,
    PAGES_AT_16_MIB,
    "the growth must reach the ceiling, or the peak is not the worst case",
  );
  assert.ok(total <= 84 * MiB, `peak ${(total / MiB).toFixed(1)} MiB exceeds 84 MiB`);
});

// #44's calibration: a page at a time from a non-trivial start (127 pages). Expect about 57.9 MiB.
test("page-at-a-time growth from 127 pages at the ceiling stays under 84 MiB", async () => {
  const { total, pages } = await growAt(10);
  assert.equal(pages, PAGES_AT_16_MIB);
  assert.ok(total <= 84 * MiB, `peak ${(total / MiB).toFixed(1)} MiB exceeds 84 MiB`);
});

// An embedder calling wasmVerbs.invoke directly cannot run above the driver's own ceiling.
test("in process, a run asking for 32 MiB runs with the 16 MiB cap", async () => {
  const { total, pages } = await growAt(9, 32 * MiB);
  assert.equal(pages, PAGES_AT_16_MIB, "memoryBytes above the ceiling must be clamped to it");
  assert.ok(total <= 84 * MiB, `peak ${(total / MiB).toFixed(1)} MiB exceeds 84 MiB`);
});

// This runs on the pool worker's runner, whose ceiling is 512 MiB, so 32 MiB is not clamped. D12 growth at
// 32 MiB peaks near 129.3 MiB, past 84 MiB, which is why the in-process ceiling is 16 MiB.
test("the same D12 growth at 32 MiB exceeds 84 MiB and needs at least 48 MiB more", async () => {
  const { createRunner } = await import("../src/index.ts");
  const w = createRunner({ wasm, [poolCap]: POOL_WORKER } as never) as unknown as WasmRunner;
  assert.equal(
    wasmVerbsOf(w).maxMemoryBytes,
    512 * MiB,
    "the pool worker's ceiling is not clamped to 16 MiB",
  );
  await w.close();
  const ip = createRunner({ wasm } as never) as unknown as WasmRunner;
  const inProcess = wasmVerbsOf(ip);
  assert.equal(inProcess.maxMemoryBytes, 16 * MiB);
  await ip.close();
  const at16 = (await growAt(9)).total;
  const at32 = await growAt(9, 32 * MiB, true);
  console.log(`pool-seam D12 peak at 32 MiB: ${(at32.total / MiB).toFixed(1)} MiB`); // about 129.3
  assert.equal(at32.pages, 2 * PAGES_AT_16_MIB);
  assert.ok(at32.total > 84 * MiB, `32 MiB peak ${(at32.total / MiB).toFixed(1)} MiB would fit`);
  assert.ok(
    at32.total - at16 >= 48 * MiB,
    `${(at32.total / MiB).toFixed(1)} less ${(at16 / MiB).toFixed(1)}`,
  );
});

// The ceiling is the driver's, not inferred from the component cap: an in-process runner stays at 16 MiB.
test("a component cap alone does not raise the in-process memory ceiling", async () => {
  const { createRunner } = await import("../src/index.ts");
  const r = createRunner({
    wasm,
    [poolCap]: { component: 2 * MiB },
  } as never) as unknown as WasmRunner;
  assert.equal(wasmVerbsOf(r).maxMemoryBytes, 16 * MiB);
  await r.close();
});

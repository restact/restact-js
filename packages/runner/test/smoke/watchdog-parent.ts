// Run by pool-child.ts as a separate process: starts a pool, leaves a wasm loop spinning in its child, prints the
// children's pids, and waits to be killed. The smoke then SIGKILLs this process and checks that no child outlives it.
import { readFile } from "node:fs/promises";
import { createPool } from "../../src/node/index.ts";
import { busyChildren, childrenOf, sleep } from "./child-proc.ts";

const pool = createPool({ size: 1, maxWorkers: 1 });
const probe = new Uint8Array(
  await readFile(new URL("../fixtures/wasm/probe.wasm", import.meta.url)),
);
const compiled = await pool.wasmVerbs.compile(probe, { recompile: false });
if (!compiled.ok) {
  console.log(`NOCOMPILE ${JSON.stringify(compiled)}`);
  process.exit(3);
}
void pool.wasmVerbs
  .invoke(compiled.value.artifact, Uint8Array.of(1), {
    expectedSha256: compiled.value.artifactSha256,
    fuel: 10_000_000_000,
    memoryBytes: 4 << 20,
    deadlineMs: 120_000,
  })
  .catch(() => {});
const busy = await busyChildren(20_000);
if (busy.length === 0) {
  console.log("NOSPIN");
  process.exit(4);
}
console.log(`PIDS ${childrenOf().join(",")}`);
await sleep(300_000);

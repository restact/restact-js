// Started with an --import that changes the worker's realm. Compiles two modules and runs one twice on one worker, and prints
// each outcome and the count the preload had kept in the environment data by then.
import { setEnvironmentData } from "node:worker_threads";
import type { Pool } from "../../src/node/pool.ts";
import { makePool } from "../pool-helpers.ts";
import { fixture } from "../wasm-contract.ts";

const count = new Int32Array(new SharedArrayBuffer(4));
setEnvironmentData("count", count);
const p = (await makePool({ size: 1 })) as unknown as Pool;
const codes: string[] = [];
const counts: number[] = [];
const note = <T extends { ok: true } | { ok: false; error: { code: string } }>(o: T): T => {
  codes.push(o.ok ? "ok" : o.error.code);
  counts.push(Atomics.load(count, 0));
  return o;
};
const built = note(await p.wasmVerbs.compile(fixture("probe"), { recompile: false }));
note(await p.wasmVerbs.compile(fixture("identity"), { recompile: false }));
if (built.ok)
  for (let i = 0; i < 2; i++)
    note(
      await p.wasmVerbs.invoke(built.value.artifact, new Uint8Array([0]), {
        expectedSha256: built.value.artifactSha256,
        fuel: 100_000_000,
        memoryBytes: 32 * 1024 * 1024,
        deadlineMs: 20_000,
      }),
    );
console.log(JSON.stringify({ codes, counts }));
await p.close();

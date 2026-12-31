// Started with an --import that puts a throwing `mods` getter on every worker's Object.prototype. Prints the outcome of
// two compiles and a run on one worker: the second compile's job carries no modules.
import type { Pool } from "../../src/node/pool.ts";
import { makePool } from "../pool-helpers.ts";
import { fixture } from "../wasm-contract.ts";

const p = (await makePool({ size: 1 })) as unknown as Pool;
const code = (o: { ok: true } | { ok: false; error: { code: string } }) =>
  o.ok ? "ok" : o.error.code;
const first = await p.wasmVerbs.compile(fixture("probe"), { recompile: false });
const second = await p.wasmVerbs.compile(fixture("identity"), { recompile: false });
const codes = [code(first), code(second)];
if (first.ok)
  for (let i = 0; i < 2; i++)
    codes.push(
      code(
        await p.wasmVerbs.invoke(first.value.artifact, new Uint8Array([0]), {
          expectedSha256: first.value.artifactSha256,
          fuel: 100_000_000,
          memoryBytes: 32 * 1024 * 1024,
          deadlineMs: 20_000,
        }),
      ),
    );
console.log(JSON.stringify(codes));
await p.close();

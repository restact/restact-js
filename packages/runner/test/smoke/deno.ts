// deno run --no-prompt --allow-read=gen,src,../core/src,test/fixtures/wasm --allow-env
//   --allow-run=<the deno binary>,ps test/smoke/deno.ts
// --allow-run is for the pool's child processes (the Deno binary); ps is how the smoke counts them, and starting
// either reads the environment. pool-child.ts checks that the pool itself needs no --allow-env.
// Default source: fetch of gen/ next to the module. This is the in-process path, not @restact/runner/node.
import { readFileSync } from "node:fs";
import { createRunner } from "../../src/index.ts";
import { smoke } from "./checks.ts";
import { ASYNC_IMPORTS } from "./expect.ts";
import { closePools, poolSmoke } from "./pool.ts";
import { processEntrySmoke } from "./process-entry.ts";

const artifacts = JSON.parse(
  readFileSync(new URL("../fixtures/wasm/artifacts.json", import.meta.url), "utf8"),
);
const log: string[] = [];
const r = createRunner();
log.push(
  ...(await smoke(
    r,
    new Uint8Array(readFileSync(new URL("../fixtures/wasm/probe.wasm", import.meta.url))),
    artifacts.probe,
    new Uint8Array(readFileSync(new URL("../fixtures/wasm/http-handler.wasm", import.meta.url))),
    artifacts["http-handler"],
    ASYNC_IMPORTS.deno,
  )),
);
r.close();
log.push(...(await processEntrySmoke()));
try {
  log.push(...(await poolSmoke()));
} catch (e) {
  log.push(`FAIL pool smoke threw ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  await closePools();
}
console.log(log.join("\n"));
// Unconditional: an exit that waits on a handle a failed check left open would hide the failure.
process.exit(log.some((l) => l.startsWith("FAIL")) ? 1 : 0);

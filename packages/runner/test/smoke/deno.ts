// deno run --allow-read=gen,src,test/fixtures/wasm --allow-env=JCO_DEBUG test/smoke/deno.ts [proto-chain | wasm-loop]
// src is read by the pool's worker threads. With a case name only that pool case runs, in a process with no earlier
// leak (see pool.ts); package.json runs the three invocations in turn.
// Default source: fetch of gen/ next to the module. This is the in-process path, not @restact/runner/node.
import { readFileSync } from "node:fs";
import { createRunner } from "../../src/index.ts";
import { smoke } from "./checks.ts";
import { ASYNC_IMPORTS } from "./expect.ts";
import { closePools, poolSmoke } from "./pool.ts";

const artifacts = JSON.parse(
  readFileSync(new URL("../fixtures/wasm/artifacts.json", import.meta.url), "utf8"),
);
// One pool case alone, or the whole smoke.
const only = process.argv[2];
const log: string[] = [];
if (only === undefined) {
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
}
try {
  log.push(...(await poolSmoke(only)));
} catch (e) {
  log.push(`FAIL pool smoke threw ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  await closePools();
}
console.log(log.join("\n"));
// Unconditional: a leaked wasm thread keeps some runtimes (Bun) from exiting after close().
process.exit(log.some((l) => l.startsWith("FAIL")) ? 1 : 0);

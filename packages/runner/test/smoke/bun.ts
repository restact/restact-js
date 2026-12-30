// bun test/smoke/bun.ts
// Every check must pass, as on every other engine: a guest stack overflow is memory-limit, not a wasm trap.
import { readFileSync } from "node:fs";
import { createRunner } from "../../src/index.ts";
import { smoke } from "./checks.ts";
import { ASYNC_IMPORTS } from "./expect.ts";
import { closePools, poolSmoke } from "./pool.ts";
import { processEntrySmoke } from "./process-entry.ts";

const artifacts = JSON.parse(
  readFileSync(new URL("../fixtures/wasm/artifacts.json", import.meta.url), "utf8"),
);
const r = createRunner();
const log = await smoke(
  r,
  new Uint8Array(readFileSync(new URL("../fixtures/wasm/probe.wasm", import.meta.url))),
  artifacts.probe,
  new Uint8Array(readFileSync(new URL("../fixtures/wasm/http-handler.wasm", import.meta.url))),
  artifacts["http-handler"],
  ASYNC_IMPORTS.bun,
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
const failed = log.some((l) => l.startsWith("FAIL"));
// Unconditional: an exit that waits on a handle a failed check left open would hide the failure.
process.exit(failed ? 1 : 0);

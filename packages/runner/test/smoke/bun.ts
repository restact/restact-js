// bun test/smoke/bun.ts
// JavaScriptCore reports a guest stack overflow as a wasm trap, not memory-limit (#80). That one failure is
// expected: exit 0 only when it is the sole failure, so CI also goes red when it starts passing. Drop the
// exemption with the #80 fix.
import { readFileSync } from "node:fs";
import { createRunner } from "../../src/index.ts";
import { smoke } from "./checks.ts";
import { ASYNC_IMPORTS } from "./expect.ts";
import { closePools, poolSmoke } from "./pool.ts";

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
try {
  log.push(...(await poolSmoke()));
} catch (e) {
  log.push(`FAIL pool smoke threw ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  await closePools();
}
console.log(log.join("\n"));
const fails = log.filter((l) => l.startsWith("FAIL"));
const known =
  fails.length === 1 &&
  fails[0]?.startsWith("FAIL stack overflow") &&
  fails[0].includes('"code":"trap"');
if (!known)
  console.error("expected exactly one failure: the stack overflow check resolving trap (#80)");
// Unconditional: an exit that waits on a handle a failed check left open would hide the failure.
process.exit(known ? 0 : 1);

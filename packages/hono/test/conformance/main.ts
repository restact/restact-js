// `pnpm conformance`: runs restact-conformance --profile core against this repository's core and exits 0 only when the
// run is exactly the expected one (ADR 0008).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  binaryEnv,
  checkInputs,
  deployPorts,
  type Exit,
  judge,
  parseOutput,
  startServer,
  writePlaceholders,
} from "./harness.ts";

const dir = process.env.RESTACTD_DIR;
if (!dir) {
  console.error(
    "RESTACTD_DIR: set it to the absolute path of a restactd checkout with the debug binary built",
  );
  process.exit(2);
}
const { bin, counter } = checkInputs(dir);
const server = await startServer();
// The binary gets five minutes: a hung check must fail the run, not the CI job's own timeout.
const LIMIT_MS = 5 * 60_000;
const fixtureDir = mkdtempSync(join(tmpdir(), "restact-fixtures-"));
let code = 1;
try {
  await deployPorts(server.baseUrl, server.tokens.RESTACT_CONFORMANCE_TOKEN);
  const fixtures = {
    ...(await writePlaceholders(fixtureDir)),
    counter,
  };
  // Async: the server shares this process, and a synchronous spawn would starve it.
  const child = spawn(bin, ["--profile", "core"], {
    env: binaryEnv({
      parent: process.env,
      baseUrl: server.baseUrl,
      tokens: server.tokens,
      fixtures,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Only stdout is the table; stderr is for the user.
  let text = "";
  child.stdout.on("data", (b: Buffer) => {
    text += b.toString();
    process.stdout.write(b);
  });
  child.stderr.on("data", (b: Buffer) => process.stderr.write(b));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, LIMIT_MS);
  const exit = await new Promise<Exit>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (c, signal) => resolve({ code: c, signal }));
  }).finally(() => clearTimeout(timer));
  const problems = judge(parseOutput(text), exit);
  if (timedOut) problems.push(`the binary ran past ${LIMIT_MS / 1000} s and was killed`);
  for (const p of problems) console.error(`conformance: ${p}`);
  console.log(
    problems.length ? `\nconformance: ${problems.length} problem(s)` : "\nconformance: as expected",
  );
  code = problems.length ? 1 : 0;
} catch (e) {
  console.error(e);
  code = 2;
} finally {
  rmSync(fixtureDir, { recursive: true, force: true });
  await server.close();
}
process.exit(code);

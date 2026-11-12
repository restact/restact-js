// `pnpm conformance`: runs restact-conformance --profile core against this repository's core and exits 0 only when the
// run is exactly the expected one (ADR 0008).
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  binaryEnv,
  checkInputs,
  deployPorts,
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
let code = 1;
try {
  await deployPorts(server.baseUrl, server.tokens.RESTACT_CONFORMANCE_TOKEN);
  const fixtures = {
    ...(await writePlaceholders(mkdtempSync(join(tmpdir(), "restact-fixtures-")))),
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
  let text = "";
  for (const s of [child.stdout, child.stderr]) {
    s.on("data", (b: Buffer) => {
      text += b.toString();
      process.stdout.write(b);
    });
  }
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.on("error", reject);
      child.on("close", (c, signal) => resolve({ code: c, signal }));
    },
  );
  const problems = judge(parseOutput(text), exit);
  for (const p of problems) console.error(`conformance: ${p}`);
  console.log(
    problems.length ? `\nconformance: ${problems.length} problem(s)` : "\nconformance: as expected",
  );
  code = problems.length ? 1 : 0;
} catch (e) {
  console.error(e);
  code = 2;
} finally {
  await server.close();
}
process.exit(code);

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
  type Server,
  startServer,
  writePlaceholders,
} from "./harness.ts";

// The binary gets five minutes: a hung check must fail the run, not the CI job's own timeout.
const LIMIT_MS = 5 * 60_000;

const main = async (): Promise<number> => {
  const dir = process.env.RESTACTD_DIR;
  if (!dir) {
    console.error(
      "RESTACTD_DIR: set it to the absolute path of a restactd checkout with the debug binary built",
    );
    return 2;
  }
  let server: Server | undefined;
  let fixtureDir: string | undefined;
  try {
    const { bin, counter } = checkInputs(dir);
    server = await startServer();
    fixtureDir = mkdtempSync(join(tmpdir(), "restact-fixtures-"));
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
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // Only stdout is the table; stderr is for the user.
    let text = "";
    child.stdout.on("data", (s: string) => {
      text += s;
      process.stdout.write(s);
    });
    child.stderr.on("data", (s: string) => process.stderr.write(s));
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
      problems.length
        ? `\nconformance: ${problems.length} problem(s)`
        : "\nconformance: as expected",
    );
    return problems.length ? 1 : 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    return 2;
  } finally {
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
    await server?.close();
  }
};

// exitCode rather than process.exit, so piped output drains.
process.exitCode = await main();

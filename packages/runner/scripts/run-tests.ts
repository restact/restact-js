// The test entry of package.json: builds the pristine gen/ the build tests copy once, then runs node --test on every
// test file with the given flags. Each test file is its own process, so the path travels in an environment variable.
import { spawn } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPristine } from "./pristine.ts";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = readdirSync(join(pkg, "test"))
  .filter((f) => f.endsWith(".test.ts"))
  .sort()
  .map((f) => join("test", f));

const root = buildPristine();
const child = spawn(process.execPath, ["--test", ...process.argv.slice(2), ...files], {
  cwd: pkg,
  stdio: "inherit",
  env: { ...process.env, RESTACT_PRISTINE_ROOT: root },
});
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => child.kill(sig));
child.on("exit", (code, signal) => {
  rmSync(root, { recursive: true, force: true });
  process.exitCode = code ?? (signal ? 128 : 1);
});

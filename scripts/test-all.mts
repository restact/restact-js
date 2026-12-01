// Runs every package's test script (argv[2]: `test` or `test:coverage`). The runner's suite is CPU-bound and
// store-sql's waits on Postgres for much of its time, so those two run side by side and the other packages follow
// one at a time. The store-sql lane's output is held and printed in one block when it ends, so neither lane's lines
// interleave with the other's. A failure in any lane fails the run, after every lane has finished.
import { spawn } from "node:child_process";

const script = process.argv[2];
if (script !== "test" && script !== "test:coverage") {
  console.error("usage: node scripts/test-all.mts test|test:coverage");
  process.exit(2);
}

function pnpm(filters: string[], hold: boolean): Promise<{ code: number; held: string }> {
  const args = [
    "-r",
    "--workspace-concurrency=1",
    ...filters.flatMap((f) => ["--filter", f]),
    "run",
    script as string,
  ];
  return new Promise((resolve) => {
    const child = spawn("pnpm", args, {
      stdio: ["ignore", hold ? "pipe" : "inherit", hold ? "pipe" : "inherit"],
    });
    let held = "";
    if (hold) {
      child.stdout?.on("data", (d) => {
        held += d;
      });
      child.stderr?.on("data", (d) => {
        held += d;
      });
    }
    child.on("error", (e) => {
      console.error(String(e));
      resolve({ code: 1, held });
    });
    child.on("close", (code) => resolve({ code: code ?? 1, held }));
  });
}

const [runner, sql] = await Promise.all([
  pnpm(["@restact/runner"], false),
  pnpm(["@restact/store-sql"], true),
]);
console.log(`::group::@restact/store-sql ${script} (exit ${sql.code})`);
process.stdout.write(sql.held);
console.log("::endgroup::");
const rest = await pnpm(["!@restact/runner", "!@restact/store-sql"], false);
const failed = [
  runner.code && "@restact/runner",
  sql.code && "@restact/store-sql",
  rest.code && "the other packages",
].filter(Boolean);
if (failed.length) {
  console.error(`test failures in: ${failed.join(", ")}`);
  process.exit(1);
}

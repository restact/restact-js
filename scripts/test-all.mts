// Runs every package's test script (argv[2]: `test` or `test:coverage`). The runner's suite is CPU-bound and
// store-sql's waits on Postgres for much of its time, so those two run side by side and the other packages follow
// one at a time. The runner's output streams live. store-sql's is held until the runner lane ends, then printed in one
// `::group::` block (what it held so far, then the rest live), so the two lanes' lines never interleave and a store-sql
// hang still shows its last lines. A failure in any lane fails the run, after every lane has finished.
import { type ChildProcess, spawn } from "node:child_process";

const script = process.argv[2];
if (script !== "test" && script !== "test:coverage") {
  console.error("usage: node scripts/test-all.mts test|test:coverage");
  process.exit(2);
}

const children = new Set<ChildProcess>();
// Held store-sql text, and whether it now goes straight to stdout (the runner lane has ended).
let held = "";
let live = false;
let lastChunk = "\n";
const write = (s: string) => {
  if (!s) return;
  process.stdout.write(s);
  lastChunk = s;
};
const openGroup = () => {
  if (live) return;
  live = true;
  write(`::group::@restact/store-sql ${script}\n`);
  write(held);
  held = "";
};
const closeGroup = (code: number) => {
  openGroup();
  // The workflow command only counts at the start of a line.
  if (!lastChunk.endsWith("\n")) write("\n");
  write(`::endgroup::\n@restact/store-sql exit ${code}\n`);
};

function pnpm(filters: string[], isSql = false): Promise<number> {
  const args = [
    "-r",
    "--workspace-concurrency=1",
    ...filters.flatMap((f) => ["--filter", f]),
    "run",
    script as string,
  ];
  return new Promise((resolve) => {
    const child = spawn("pnpm", args, {
      stdio: ["ignore", isSql ? "pipe" : "inherit", isSql ? "pipe" : "inherit"],
    });
    children.add(child);
    if (isSql) {
      for (const stream of [child.stdout, child.stderr]) {
        stream?.setEncoding("utf8"); // a multi-byte character split across chunks stays whole
        stream?.on("data", (d: string) => {
          if (live) write(d);
          else held += d;
        });
      }
    }
    child.on("error", (e) => {
      console.error(String(e));
      children.delete(child);
      resolve(1);
    });
    child.on("close", (code) => {
      children.delete(child);
      resolve(code ?? 1);
    });
  });
}

// A cancelled run shows what store-sql printed, and the lanes get the signal.
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    openGroup();
    for (const c of children) c.kill(sig);
  });
}

const sqlLane = pnpm(["@restact/store-sql"], true);
const runnerCode = await pnpm(["@restact/runner"]);
openGroup();
const sqlCode = await sqlLane;
closeGroup(sqlCode);
const restCode = await pnpm(["!@restact/runner", "!@restact/store-sql"]);
const failed = [
  runnerCode && "@restact/runner",
  sqlCode && "@restact/store-sql",
  restCode && "the other packages",
].filter(Boolean);
if (failed.length) {
  console.error(`test failures in: ${failed.join(", ")}`);
  process.exit(1);
}

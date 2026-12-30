// Runs node --test with the given flags on a package's test files in lanes, one lane after another: first every file
// that is not named here, all together, then each named file by itself. A named file starts a live process pool, whose
// startup proof needs each canary gone within 1 s of its kill (ADR 0024 section 6); beside other files a busy machine
// can take longer to free a canary's memory (https://github.com/restact/restact-js/issues/1013). A lane that fails
// fails the run, and the later lanes still run. With coverage flags each lane prints its own table.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";

export function runLanes(pkg: string, alone: string[]): never {
  const files = readdirSync(join(pkg, "test"))
    .filter((f) => f.endsWith(".test.ts"))
    .sort();
  for (const name of alone) {
    if (!files.includes(name))
      throw new Error(`test/${name} is not there: name the live file here`);
  }

  let failed = false;
  for (const lane of [files.filter((f) => !alone.includes(f)), ...alone.map((f) => [f])]) {
    const r = spawnSync(
      process.execPath,
      ["--test", ...process.argv.slice(2), ...lane.map((f) => join("test", f))],
      { cwd: pkg, stdio: "inherit" },
    );
    if (r.error) throw r.error;
    // An interrupted lane starts no other.
    if (r.signal) process.exit(128 + constants.signals[r.signal]);
    failed ||= r.status !== 0;
  }
  process.exit(failed ? 1 : 0);
}

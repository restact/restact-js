// The test entry of package.json: node --test with the given flags on every test file but the live one, then on that one
// alone. The live file starts the process pool's startup proof, which needs each canary gone within 1 s of its kill (ADR
// 0024 section 6); beside the other files a busy machine can take longer to free a canary's memory.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ALONE = "external-live.test.ts";
const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = readdirSync(join(pkg, "test"))
  .filter((f) => f.endsWith(".test.ts"))
  .sort();
if (!files.includes(ALONE)) throw new Error(`test/${ALONE} is not there: name the live file here`);

let failed = false;
for (const lane of [files.filter((f) => f !== ALONE), [ALONE]]) {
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

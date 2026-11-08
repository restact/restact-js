// Pre-step for typecheck and test: build gen/ when it is missing or was built from other bytes than
// vendor/js_runner.json pins.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const pin = (
  JSON.parse(readFileSync(join(pkg, "vendor", "js_runner.json"), "utf8")) as { sha256: string }
).sha256;
let built = "";
try {
  built =
    /component = "([0-9a-f]+)"/.exec(readFileSync(join(pkg, "gen", "integrity.js"), "utf8"))?.[1] ??
    "";
} catch {}
if (built !== pin) {
  const r = spawnSync(process.execPath, [join(pkg, "scripts", "transpile.ts")], {
    stdio: "inherit",
  });
  process.exit(r.status ?? 1);
}

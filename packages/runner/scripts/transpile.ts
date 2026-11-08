// Turns the pinned js_runner.wasm into gen/ (jco output + per-core-module hashes). The pin check runs
// first and writes nothing on a mismatch: the runner is vendored bytes, never rebuilt or patched here.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { vendor: { type: "string" }, out: { type: "string" } } });
const vendor = resolve(values.vendor ?? join(pkg, "vendor"));
const out = resolve(values.out ?? join(pkg, "gen"));
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const wasmPath = join(vendor, "js_runner.wasm");
const pin = JSON.parse(readFileSync(join(vendor, "js_runner.json"), "utf8")) as { sha256: string };
const actual = sha256(readFileSync(wasmPath));
if (actual !== pin.sha256) {
  console.error(`js_runner.wasm sha256 ${actual} does not match the pinned ${pin.sha256}`);
  process.exit(1);
}

const jco = join(pkg, "node_modules", ".bin", "jco");
const r = spawnSync(
  jco,
  [
    "transpile",
    wasmPath,
    "-o",
    out,
    "--instantiation",
    "async",
    "--no-nodejs-compat",
    "--name",
    "js_runner",
  ],
  { stdio: ["ignore", "inherit", "inherit"] },
);
if (r.status !== 0) process.exit(r.status ?? 1);

const integrity: Record<string, string> = {};
for (const f of readdirSync(out)
  .filter((n) => n.endsWith(".wasm"))
  .sort()) {
  integrity[f] = sha256(readFileSync(join(out, f)));
}
writeFileSync(join(out, "integrity.json"), `${JSON.stringify(integrity, null, 2)}\n`);

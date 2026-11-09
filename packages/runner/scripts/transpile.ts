// Turns the pinned js_runner.wasm into gen/ (jco output + per-core-module hashes). The pin check runs
// first and writes nothing on a mismatch: the runner is vendored bytes, never rebuilt or patched here.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
  options: { vendor: { type: "string" }, out: { type: "string" }, jco: { type: "string" } },
});
const vendor = resolve(values.vendor ?? join(pkg, "vendor"));
const out = resolve(values.out ?? join(pkg, "gen"));
// out is deleted below, so it must not be the cwd, the package, the vendor dir or anything containing them.
for (const keep of [process.cwd(), pkg, vendor]) {
  // Real paths: cwd() is resolved, so a symlinked --out (macOS /var) would otherwise slip past.
  let real = out;
  try {
    real = realpathSync(out);
  } catch {} // not created yet, so nothing there to delete
  const rel = relative(real, realpathSync(keep));
  if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    console.error(`refusing --out ${out}: it contains ${keep}`);
    process.exit(1);
  }
}
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const wasmPath = join(vendor, "js_runner.wasm");
const pin = JSON.parse(readFileSync(join(vendor, "js_runner.json"), "utf8")) as { sha256: string };
const actual = sha256(readFileSync(wasmPath));
if (actual !== pin.sha256) {
  console.error(`js_runner.wasm sha256 ${actual} does not match the pinned ${pin.sha256}`);
  process.exit(1);
}

// Cleared only after the pin check, so refused bytes leave the out dir alone; stale modules
// from an earlier build must not survive into the integrity map.
rmSync(out, { recursive: true, force: true });

// --jco exists to test the spawn-failure report; the recorded version is always the installed jco's.
const jco = resolve(values.jco ?? join(pkg, "node_modules", ".bin", "jco"));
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
if (r.error) {
  const code = (r.error as NodeJS.ErrnoException).code ?? r.error.message;
  console.error(`cannot run jco at ${jco}: ${code}`);
  process.exit(1);
}
if (r.status !== 0) process.exit(r.status ?? 1);

const integrity: Record<string, string> = {};
for (const f of readdirSync(out)
  .filter((n) => n.endsWith(".wasm"))
  .sort()) {
  integrity[f] = sha256(readFileSync(join(out, f)));
}
// Shipped as JS, imported by the loader, so the expected hashes travel with the glue and never through
// the byte source. `component` and `jco` let the pre-build step spot a gen/ built from other bytes or another jco.
const jcoVersion = (
  JSON.parse(
    readFileSync(join(pkg, "node_modules", "@bytecodealliance", "jco", "package.json"), "utf8"),
  ) as { version: string }
).version;
writeFileSync(
  join(out, "integrity.js"),
  `export const component = ${JSON.stringify(actual)};\nexport const glue = ${JSON.stringify(sha256(readFileSync(join(out, "js_runner.js"))))};\nexport const jco = ${JSON.stringify(jcoVersion)};\nexport default ${JSON.stringify(integrity, null, 2)};\n`,
);
writeFileSync(
  join(out, "integrity.d.ts"),
  "export const component: string;\nexport const glue: string;\nexport const jco: string;\ndeclare const integrity: Record<string, string>;\nexport default integrity;\n",
);

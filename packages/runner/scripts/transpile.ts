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

// The wasm-runner pair: SHA256SUMS must hash to the pin file's sha256SUMS and every listed file to its line.
// Same rule as above: nothing reaches jco, and nothing in out is touched, unless every byte matches.
const pairDir = join(vendor, "wasm-runner");
const pairPin = JSON.parse(readFileSync(join(vendor, "wasm-runner.pin.json"), "utf8")) as {
  sha256SUMS: string;
};
const sums = readFileSync(join(pairDir, "SHA256SUMS"));
if (sha256(sums) !== pairPin.sha256SUMS) {
  console.error(
    `wasm-runner/SHA256SUMS sha256 ${sha256(sums)} does not match the pinned ${pairPin.sha256SUMS}`,
  );
  process.exit(1);
}
for (const line of sums.toString("utf8").split("\n").filter(Boolean)) {
  const [want, name] = line.split("  ") as [string, string];
  const got = sha256(readFileSync(join(pairDir, name)));
  if (got !== want) {
    console.error(`wasm-runner/${name} sha256 ${got} does not match SHA256SUMS ${want}`);
    process.exit(1);
  }
}

// Cleared only after the pin check, so refused bytes leave the out dir alone; stale modules
// from an earlier build must not survive into the integrity map.
rmSync(out, { recursive: true, force: true });

// --jco exists to test the spawn-failure report; the recorded version is always the installed jco's.
const jco = resolve(values.jco ?? join(pkg, "node_modules", ".bin", "jco"));
const transpile = (wasm: string, name: string) => {
  const r = spawnSync(
    jco,
    [
      "transpile",
      wasm,
      "-o",
      out,
      "--instantiation",
      "async",
      "--no-nodejs-compat",
      "--name",
      name,
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code ?? r.error.message;
    console.error(`cannot run jco at ${jco}: ${code}`);
    process.exit(1);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
};
transpile(wasmPath, "js_runner");
transpile(join(pairDir, "wasm_compiler.wasm"), "wasm_compiler");
transpile(join(pairDir, "wasm_runner.wasm"), "wasm_runner");

const cores = (prefix: string) => {
  const map: Record<string, string> = {};
  for (const f of readdirSync(out)
    .filter((n) => n.startsWith(prefix) && n.endsWith(".wasm"))
    .sort()) {
    map[f] = sha256(readFileSync(join(out, f)));
  }
  return map;
};
// Shipped as JS, imported by the loader, so the expected hashes travel with the glue and never through
// the byte source. `component` and `jco` let the pre-build step spot a gen/ built from other bytes or another jco.
const jcoVersion = (
  JSON.parse(
    readFileSync(join(pkg, "node_modules", "@bytecodealliance", "jco", "package.json"), "utf8"),
  ) as { version: string }
).version;
writeFileSync(
  join(out, "integrity.js"),
  `export const component = ${JSON.stringify(actual)};\nexport const glue = ${JSON.stringify(sha256(readFileSync(join(out, "js_runner.js"))))};\nexport const jco = ${JSON.stringify(jcoVersion)};\nexport default ${JSON.stringify(cores("js_runner"), null, 2)};\nexport const wasmCompiler = ${JSON.stringify(cores("wasm_compiler"), null, 2)};\nexport const wasmRunner = ${JSON.stringify(cores("wasm_runner"), null, 2)};\nexport const pin = ${JSON.stringify(pairPin.sha256SUMS)};\n`,
);
writeFileSync(
  join(out, "integrity.d.ts"),
  "export const component: string;\nexport const glue: string;\nexport const jco: string;\ndeclare const integrity: Record<string, string>;\nexport default integrity;\nexport const wasmCompiler: Record<string, string>;\nexport const wasmRunner: Record<string, string>;\nexport const pin: string;\n",
);

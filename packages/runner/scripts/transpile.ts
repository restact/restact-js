// Turns the pinned js_runner.wasm and the wasm-runner pair into gen/ (jco output, the pair's halves in
// gen/wasm_compiler/ and gen/wasm_runner/, the JSPI builds in gen/js_runner_jspi/ and gen/wasm_runner_jspi/ without the core
// modules they share with the sync builds, plus per-core-module and glue hashes). The pin checks run first
// and write nothing on a mismatch: the runners are vendored bytes, never rebuilt or patched here.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type JspiBuild, jspiCoreFile } from "../src/coreNames.ts";
import { writeChildren } from "./child-bundle.ts";
import { generatorDigest, installedJco, jcoPartFresh } from "./fresh.ts";
import { checkRead, leanGlue } from "./glue.ts";
import { checkPair } from "./pair.ts";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
  options: {
    vendor: { type: "string" },
    out: { type: "string" },
    jco: { type: "string" },
    // Rewrites only the child bundle and its integrity entries, on a gen/ whose jco part is whole.
    child: { type: "boolean" },
  },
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
const pair = checkPair(vendor);
if (pair.error) {
  console.error(pair.error);
  process.exit(1);
}

if (values.child) {
  if (!jcoPartFresh(pkg, out)) {
    console.error(
      "--child needs a gen/ built from the pinned bytes by this jco; run transpile.ts without it",
    );
    process.exit(1);
  }
  try {
    await writeChildren(pkg, out);
  } catch (e) {
    console.error(`child bundle not written: ${e instanceof Error ? e.message : "failed"}`);
    process.exit(1);
  }
  process.exit(0);
}

// Cleared only after the pin check, so refused bytes leave the out dir alone; stale modules
// from an earlier build must not survive into the integrity map.
rmSync(out, { recursive: true, force: true });

// --jco lets tests substitute a script or a missing executable. Always record the installed version.
const { cli, version: jcoVersion } = installedJco(pkg);
const jco = values.jco === undefined ? cli : resolve(values.jco);
const viaNode = values.jco === undefined || jco.endsWith(".mjs");
// Each pair half gets its own subdirectory: jco writes ./interfaces/ relative to -o, and a shared one would
// let the last build's typings overwrite the earlier ones'.
const transpile = (wasm: string, name: string, dir = out, extra: string[] = []) => {
  const r = spawnSync(
    viaNode ? process.execPath : jco,
    [
      ...(viaNode ? [jco] : []),
      "transpile",
      wasm,
      "-o",
      dir,
      "--instantiation",
      "async",
      "--no-nodejs-compat",
      "--name",
      name,
      ...extra,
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
// jco matches --async-imports on the WIT name (kebab-case); the glue's own fnName is camelCase, so a multi-word function
// such as isAnonymous or setAt would otherwise be left synchronous. jco also renames for JavaScript: a reserved word gets
// a leading "_" (_delete) and a name two interfaces share a "$1" (query$1). No WIT name holds either character.
const localName = (n: string) => n.replace(/#_/, "#").replace(/\$\d+$/, "");
const witName = (n: string) =>
  n.replace(/#(.+)$/, (_, f: string) => `#${f.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
// Every listed import must come out suspending; a name that matches nothing is silently left synchronous.
const requireSuspending = (glue: string, listed: readonly string[]) => {
  const got = (readFileSync(glue, "utf8").match(/\.manuallyAsync = true;/g) ?? []).length;
  if (got !== listed.length) {
    console.error(`${glue}: ${listed.length} async imports listed but ${got} are suspending`);
    process.exit(1);
  }
};
// jco writes a JSPI build's own copy of each core module. The loader reads the sync build's file for it, so the two must be
// the same modules with the same bytes; the build stops when they are not, and only then is the copy dropped.
const isCore = (f: string) => /\.core\d*\.wasm$/.test(f);
const shareCores = (build: JspiBuild, syncDir: string) => {
  const own = readdirSync(join(out, build)).filter(isCore);
  const shared = own.map((f) => jspiCoreFile(build, f));
  const sync = readdirSync(join(out, syncDir))
    .filter(isCore)
    .map((f) => (syncDir === "." ? f : `${syncDir}/${f}`));
  const odd = [
    ...sync.filter((f) => !shared.includes(f)),
    ...shared.filter((f) => !sync.includes(f)),
  ];
  if (own.length === 0 || odd.length > 0) {
    console.error(`${build} and its sync build have different core modules: ${odd.join(", ")}`);
    process.exit(1);
  }
  for (const f of own) {
    const file = jspiCoreFile(build, f);
    if (!readFileSync(join(out, build, f)).equals(readFileSync(join(out, file)))) {
      console.error(`${build}/${f} differs from ${file}, so the two builds cannot share it`);
      process.exit(1);
    }
  }
  for (const f of own) rmSync(join(out, build, f));
};
// The JSPI build is a second transpile of the same pinned bytes. Its async imports are every rest-act:plugin
// function the component imports (read from the sync glue just built, so a new import cannot be missed) and the
// monotonic clock's now; invoke is async so a suspended import has a promising export to return through.
const syncGlue = readFileSync(join(out, "js_runner.js"), "utf8");
const asyncImports = [
  ...new Set(
    [...syncGlue.matchAll(/fnName = ["']([^"']+)["']/g)]
      .map((m) => localName(m[1] as string))
      .filter(
        (n) => n.startsWith("rest-act:plugin/") || n === "wasi:clocks/monotonic-clock@0.2.12#now",
      )
      .map(witName),
  ),
].sort();
if (
  !asyncImports.some((n) => n.startsWith("rest-act:plugin/")) ||
  !asyncImports.some((n) => n.includes("#now"))
) {
  console.error("found no rest-act:plugin or monotonic-clock imports in the transpiled glue");
  process.exit(1);
}
transpile(wasmPath, "js_runner_jspi", join(out, "js_runner_jspi"), [
  "--async-mode",
  "jspi",
  "--async-imports",
  ...asyncImports,
  "--async-exports",
  "invoke",
]);
requireSuspending(join(out, "js_runner_jspi", "js_runner_jspi.js"), asyncImports);
shareCores("js_runner_jspi", ".");
for (const name of ["wasm_compiler", "wasm_runner"]) {
  transpile(join(pairDir, `${name}.wasm`), name, join(out, name));
}
// The wasm runner's JSPI build, from the pinned pair bytes. Its async imports are every rest-act:plugin function the
// sync glue names plus the fuel import's two compose functions, which reach the front; settle stays sync. The runner glue does import
// monotonic-clock#now, but it stays sync because nothing polls in the wr child. invoke is the async export.
const wrGlue = readFileSync(join(out, "wasm_runner", "wasm_runner.js"), "utf8");
const FUEL_COMPOSE = ["compose", "composeLimited"].map(
  (f) => `restactd:wasm-runner/fuel@0.1.0#${f}`,
);
const wrNamed = [
  ...new Set(
    [...wrGlue.matchAll(/fnName = ["']([^"']+)["']/g)].map((m) => localName(m[1] as string)),
  ),
];
const wrAsync = [...wrNamed.filter((n) => n.startsWith("rest-act:plugin/")), ...FUEL_COMPOSE]
  .map(witName)
  .sort();
if (wrAsync.length <= FUEL_COMPOSE.length || !FUEL_COMPOSE.every((f) => wrNamed.includes(f))) {
  console.error("found no rest-act:plugin or fuel imports in the wasm runner glue");
  process.exit(1);
}
transpile(join(pairDir, "wasm_runner.wasm"), "wasm_runner_jspi", join(out, "wasm_runner_jspi"), [
  "--async-mode",
  "jspi",
  "--async-imports",
  ...wrAsync,
  "--async-exports",
  "invoke",
]);
requireSuspending(join(out, "wasm_runner_jspi", "wasm_runner_jspi.js"), wrAsync);
shareCores("wasm_runner_jspi", "wasm_runner");

// Before the hashes and the child bundles, which are of the rewritten glue. A JSPI build reads the sync build's cores.
for (const [dir, name, cores, jspi] of [
  [".", "js_runner", "js_runner", false],
  ["js_runner_jspi", "js_runner_jspi", "js_runner", true],
  ["wasm_runner", "wasm_runner", "wasm_runner/wasm_runner", false],
  ["wasm_runner_jspi", "wasm_runner_jspi", "wasm_runner/wasm_runner", true],
] as const) {
  const file = join(out, dir, `${name}.js`);
  const shim = readFileSync(join(out, `${cores}.core2.wasm`));
  const fixup = readFileSync(join(out, `${cores}.core3.wasm`));
  try {
    const glue = readFileSync(file, "utf8");
    checkRead(name, glue, shim, fixup);
    writeFileSync(file, leanGlue(glue, { name, jspi, shim, fixup }));
  } catch (e) {
    console.error(e instanceof Error ? e.message : "the glue was not rewritten");
    process.exit(1);
  }
}

// Keys are URL paths under gen/ (always "/", never the OS separator), so the loader can fetch them as is.
const cores = (dir: string, prefix: string) =>
  Object.fromEntries(
    readdirSync(join(out, dir))
      .filter((n) => n.startsWith(prefix) && n.endsWith(".wasm"))
      .sort()
      .map((f) => [dir === "." ? f : `${dir}/${f}`, sha256(readFileSync(join(out, dir, f)))]),
  );
// A JSPI build needs the shared core modules and its own conditional-host-import ones, so its map lists both.
const jspiRunner = { ...cores(".", "js_runner"), ...cores("js_runner_jspi", "js_runner_jspi") };
const wasmRunnerJspi = {
  ...cores("wasm_runner", "wasm_runner"),
  ...cores("wasm_runner_jspi", "wasm_runner_jspi"),
};
// Shipped as JS, imported by the loader, so the expected hashes travel with the glue and never through
// the byte source. `component` and `jco` let the pre-build step spot a gen/ built from other bytes or another jco.
writeFileSync(
  join(out, "integrity.js"),
  `export const component = ${JSON.stringify(actual)};\nexport const glue = ${JSON.stringify(sha256(readFileSync(join(out, "js_runner.js"))))};\nexport const jco = ${JSON.stringify(jcoVersion)};\nexport default ${JSON.stringify(cores(".", "js_runner"), null, 2)};\nexport const wasmCompiler = ${JSON.stringify(cores("wasm_compiler", "wasm_compiler"), null, 2)};\nexport const wasmRunner = ${JSON.stringify(cores("wasm_runner", "wasm_runner"), null, 2)};\nexport const wasmCompilerGlue = ${JSON.stringify(sha256(readFileSync(join(out, "wasm_compiler", "wasm_compiler.js"))))};\nexport const wasmRunnerGlue = ${JSON.stringify(sha256(readFileSync(join(out, "wasm_runner", "wasm_runner.js"))))};\nexport const jspiRunner = ${JSON.stringify(jspiRunner, null, 2)};\nexport const jspiRunnerGlue = ${JSON.stringify(sha256(readFileSync(join(out, "js_runner_jspi", "js_runner_jspi.js"))))};\nexport const wasmRunnerJspi = ${JSON.stringify(wasmRunnerJspi, null, 2)};\nexport const wasmRunnerJspiGlue = ${JSON.stringify(sha256(readFileSync(join(out, "wasm_runner_jspi", "wasm_runner_jspi.js"))))};\nexport const pin = ${JSON.stringify(pair.pin)};\nexport const generator = ${JSON.stringify(generatorDigest(pkg))};\n`,
);
writeFileSync(
  join(out, "integrity.d.ts"),
  "export const component: string;\nexport const glue: string;\nexport const jco: string;\ndeclare const integrity: Record<string, string>;\nexport default integrity;\nexport const wasmCompiler: Record<string, string>;\nexport const wasmRunner: Record<string, string>;\nexport const wasmCompilerGlue: string;\nexport const wasmRunnerGlue: string;\nexport const jspiRunner: Record<string, string>;\nexport const jspiRunnerGlue: string;\nexport const wasmRunnerJspi: Record<string, string>;\nexport const wasmRunnerJspiGlue: string;\nexport const pin: string;\nexport const generator: string;\nexport const jsChild: string;\nexport const wrChild: string;\nexport const ccChild: string;\nexport const childBuild: string;\nexport const integrityDigest: string;\n",
);
// The child bundles read the integrity maps just written, so they follow the jco part and their digests join the file.
await writeChildren(pkg, out);

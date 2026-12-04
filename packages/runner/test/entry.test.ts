// The default entry must load on runtimes without node: modules (workerd, browsers). Statically walking
// its module graph is less brittle than a loader hook: it needs no register() timing and sees files
// that are imported but not executed. shortcut: a computed dynamic import() is invisible to the scan.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { scan } from "../scripts/scan.ts";
import { ensureGen, PKG } from "./helpers.ts";

const GLOBAL_READ =
  /(?<![\w$.])(?:(?:globalThis|global|self)\??\.)?(?:process|Buffer|require|__dirname|__filename)\b(?:\??\.[\w$]+)*/g;
const globalReads = (code: string) => [...code.matchAll(GLOBAL_READ)].map((m) => m[0]);
const specifiers = (src: string) => scan(src).specs;

test("the scanner finds real specifiers and ignores words inside strings", () => {
  const fixture = `
    import a from "node:fs";
    import 'path';
    export * from "./x.js";
    const m = await import('node:os');
    const t = await import(\`node:fs\`);
    const msg = "unexpectedly undefined instance import 'path' from foo";
    // import 'fs'
  `;
  assert.deepEqual(specifiers(fixture), ["node:fs", "path", "./x.js", "node:os", "node:fs"]);
});

test("the global-read scan flags Node globals in code, not in strings, comments or properties", () => {
  const fixture = `
    const a = process.env.X;
    const b = Buffer.from("x");
    const c = require("x");
    const d = __dirname + __filename;
    const e = globalThis?.process?.env?.JCO_DEBUG;
    const f = "process Buffer require";
    // process.exit()
    const g = obj.process + obj?.require;
  `;
  assert.deepEqual(globalReads(scan(fixture).code), [
    "process.env.X",
    "Buffer.from",
    "require",
    "__dirname",
    "__filename",
    "globalThis?.process?.env?.JCO_DEBUG",
  ]);
});

function graph(entry: string) {
  const seen = new Map<string, { specs: string[]; code: string }>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    const scanned = scan(readFileSync(file, "utf8"));
    seen.set(file, scanned);
    for (const s of scanned.specs) if (s.startsWith(".")) walk(resolve(dirname(file), s));
  };
  walk(entry);
  return seen;
}

test("src/index.ts reaches the runner and no node: module", () => {
  ensureGen();
  const g = graph(join(PKG, "src", "index.ts"));
  const files = [...g.keys()].map((f) => relative(PKG, f));
  // Guard against passing vacuously: the entry must actually pull in the loader, frame and jco output.
  for (const must of ["src/load.ts", "src/frame.ts", "src/stubs.ts", "gen/js_runner.js"]) {
    assert.ok(
      files.includes(must),
      `${must} is not reachable from src/index.ts; have ${files.join(", ")}`,
    );
  }
  const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
  const bad = [...g].flatMap(([f, { specs }]) =>
    specs
      .filter((s) => s.startsWith("node:") || builtins.has(s))
      .map((s) => `${relative(PKG, f)} imports ${s}`),
  );
  assert.deepEqual(bad, []);
  // Node globals are unavailable on workerd and browsers. The one known read is jco's debug switch,
  // guarded by optional chaining; any other read fails.
  const allowed = new Set([
    "gen/js_runner.js: globalThis?.process?.env?.JCO_DEBUG",
    "gen/wasm_compiler/wasm_compiler.js: globalThis?.process?.env?.JCO_DEBUG",
    "gen/wasm_runner/wasm_runner.js: globalThis?.process?.env?.JCO_DEBUG",
    "gen/js_runner_jspi/js_runner_jspi.js: globalThis?.process?.env?.JCO_DEBUG",
    "gen/wasm_runner_jspi/wasm_runner_jspi.js: globalThis?.process?.env?.JCO_DEBUG",
  ]);
  const reads = [...g].flatMap(([f, { code }]) =>
    globalReads(code).map((r) => `${relative(PKG, f)}: ${r}`),
  );
  assert.deepEqual(
    reads.filter((r) => !allowed.has(r)),
    [],
  );
  assert.equal(
    reads.filter((r) => allowed.has(r)).length,
    5,
    "expected one allowlisted JCO_DEBUG read per jco glue; if one is gone, drop it from the allowlist",
  );
});

// The contract suite ships to authors on Node, Deno, Bun and workerd (ADR 0001, ADR 0023 section 2).
const CONTRACT = join(PKG, "src", "contract");
const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sourceFiles(join(dir, e.name))
      : e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")
        ? [join(dir, e.name)]
        : [],
  );

test("every file under src/contract imports no node: module and reads no Node global", () => {
  // Red until the module exists: an empty directory must not pass vacuously.
  assert.ok(existsSync(join(CONTRACT, "index.ts")), "src/contract/index.ts is missing");
  const g = graph(join(CONTRACT, "index.ts"));
  const files = new Set([...sourceFiles(CONTRACT), ...g.keys()]);
  const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
  const bad: string[] = [];
  for (const f of files) {
    const { specs, code } = scan(readFileSync(f, "utf8"));
    for (const s of specs)
      if (s.startsWith("node:") || builtins.has(s)) bad.push(`${relative(PKG, f)} imports ${s}`);
    for (const r of globalReads(code)) bad.push(`${relative(PKG, f)} reads ${r}`);
  }
  assert.deepEqual(bad, []);
});

test("neither src/index.ts nor src/node/index.ts reaches src/contract", () => {
  assert.ok(existsSync(join(CONTRACT, "index.ts")), "src/contract/index.ts is missing");
  ensureGen();
  for (const entry of [join(PKG, "src", "index.ts"), join(PKG, "src", "node", "index.ts")]) {
    const reached = [...graph(entry).keys()]
      .map((f) => relative(PKG, f))
      .filter((f) => f.startsWith("src/contract/"));
    assert.deepEqual(reached, [], `${relative(PKG, entry)} must not load the contract suite`);
  }
});

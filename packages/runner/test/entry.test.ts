// The default entry must load on runtimes without node: modules (workerd, browsers). Statically walking
// its module graph is less brittle than a loader hook: it needs no register() timing and sees files
// that are imported but not executed. shortcut: a computed dynamic import() is invisible to the scan.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { ensureGen, PKG } from "./helpers.ts";

const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bexport\s+\*\s+from\s*)["']([^"']+)["']/g;

function graph(entry: string) {
  const seen = new Map<string, string[]>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    const specs = [...readFileSync(file, "utf8").matchAll(SPEC)].map((m) => m[1]);
    seen.set(file, specs);
    for (const s of specs) if (s.startsWith(".")) walk(resolve(dirname(file), s));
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
  const bad = [...g].flatMap(([f, specs]) =>
    specs
      .filter((s) => s.startsWith("node:") || builtins.has(s))
      .map((s) => `${relative(PKG, f)} imports ${s}`),
  );
  assert.deepEqual(bad, []);
});

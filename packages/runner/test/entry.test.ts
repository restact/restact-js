// The default entry must load on runtimes without node: modules (workerd, browsers). Statically walking
// its module graph is less brittle than a loader hook: it needs no register() timing and sees files
// that are imported but not executed. shortcut: a computed dynamic import() is invisible to the scan.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { ensureGen, PKG } from "./helpers.ts";

// Walk the source skipping comments and string/template literals; a string counts as a specifier only
// when the code before it ends in `from`, `import` or `import(`. A regex over the text would also match
// words inside error-message strings (jco's glue says "instance import 'path'").
export function specifiers(src: string): string[] {
  const out: string[] = [];
  let before = "";
  for (let i = 0; i < src.length; ) {
    const c = src[i] as string;
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      if (c !== "`" && /(?:\bfrom|\bimport\s*\(?)\s*$/.test(before)) out.push(src.slice(i + 1, j));
      before = "";
      i = j + 1;
    } else {
      before = (before + c).slice(-12);
      i++;
    }
  }
  return out;
}

test("the scanner finds real specifiers and ignores words inside strings", () => {
  const fixture = `
    import a from "node:fs";
    import 'path';
    export * from "./x.js";
    const m = await import('node:os');
    const msg = "unexpectedly undefined instance import 'path' from foo";
    // import 'fs'
  `;
  assert.deepEqual(specifiers(fixture), ["node:fs", "path", "./x.js", "node:os"]);
});

function graph(entry: string) {
  const seen = new Map<string, string[]>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    const specs = specifiers(readFileSync(file, "utf8"));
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

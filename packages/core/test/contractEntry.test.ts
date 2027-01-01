import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { describe, it } from "node:test";

const root = join(import.meta.dirname, "..");
const ts = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => join(e.parentPath, e.name));
// Every module specifier a file names: `from "x"`, a side-effect `import "x"` and a dynamic `import("x")`.
const specifiers = (f: string) =>
  [...readFileSync(f, "utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)].map(
    (m) => m[1] as string,
  );
const imports = (f: string) => specifiers(f).filter((s) => s.startsWith("node:"));
// The source file a relative specifier names: `./x.js` is x.ts, and a directory is its index.ts.
const target = (from: string, spec: string) => {
  const base = resolve(from, "..", spec);
  for (const c of [base.replace(/\.js$/, ".ts"), `${base}.ts`, join(base, "index.ts")]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return undefined;
};
// Every file the main entry loads, found through its relative imports.
const reachable = (entry: string) => {
  const seen = new Set<string>();
  const walk = (f: string) => {
    if (seen.has(f)) return;
    seen.add(f);
    for (const s of specifiers(f)) {
      // The package's own contract subpath reaches the suites just as a relative import does.
      const t = s.startsWith(".")
        ? target(f, s)
        : s.startsWith("@restact/core/contract")
          ? join(root, "src/contract/index.ts")
          : undefined;
      if (t) walk(t);
    }
  };
  walk(entry);
  return [...seen];
};

// The suites ship in the package, so they run on any runtime and import nothing Node-only but assert.
describe("the shipped contract suites", () => {
  const dir = join(root, "src/contract");

  it("src/contract holds the three suites and an index", () => {
    const names = readdirSync(dir).sort();
    for (const n of ["artifactStore.ts", "index.ts", "objectStore.ts", "verbStore.ts"]) {
      assert.ok(names.includes(n), `missing src/contract/${n}`);
    }
  });

  it("no file under src outside src/contract imports a node: module", () => {
    const bad = ts(join(root, "src"))
      .filter((f) => !f.startsWith(dir + sep))
      .flatMap((f) => imports(f).map((i) => `${f}: ${i}`));
    assert.deepEqual(bad, []);
  });

  it("src/contract imports only node:assert/strict, and uses no Buffer and no .skip(", () => {
    const files = ts(dir);
    assert.ok(files.length >= 4, "src/contract has files to check");
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      assert.deepEqual(
        imports(f).filter((i) => i !== "node:assert/strict"),
        [],
        f,
      );
      assert.equal(/\bBuffer\b/.test(text), false, `${f} uses Buffer`);
      assert.equal(text.includes(".skip("), false, `${f} calls .skip(`);
    }
  });

  it("nothing the main entry loads, directly or through another module, is under src/contract", () => {
    const entry = join(root, "src/index.ts");
    const files = reachable(entry);
    assert.ok(files.length > 1, "the walk followed the entry's imports");
    assert.deepEqual(
      files.filter((f) => f.startsWith(dir + sep)),
      [],
    );
  });

  it("package.json exports ./contract", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert.ok(pkg.exports["./contract"], "exports['./contract'] is missing");
  });
});

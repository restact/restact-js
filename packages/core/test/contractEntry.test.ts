import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const root = join(import.meta.dirname, "..");
const ts = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => join(e.parentPath, e.name));
const imports = (f: string) =>
  [...readFileSync(f, "utf8").matchAll(/from\s+"(node:[^"]+)"/g)].map((m) => m[1]);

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
      .filter((f) => !f.startsWith(`${dir}/`))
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

  it("the main entry does not import ./contract", () => {
    assert.equal(
      /from\s+"\.\/contract[/"]/.test(readFileSync(join(root, "src/index.ts"), "utf8")),
      false,
    );
  });

  it("package.json exports ./contract", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert.ok(pkg.exports["./contract"], "exports['./contract'] is missing");
  });
});

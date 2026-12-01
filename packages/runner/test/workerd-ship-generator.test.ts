// The generator's own refusals (ADR 0026 section 1): scripts/child-bundle.ts stops on a closure that reaches a module the
// child must not ship, on a bare specifier, and on import(). workerd-ship.test.ts re-walks the real graph with its own lists;
// these cases pin the generator's check, using a temp src tree so the real one is never edited.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureGen, PKG } from "./helpers.ts";
import { loadIntegrity } from "./workerd-ship-helpers.ts";

type Build = (pkg: string, gen: string, integrity: unknown) => unknown;
const CHILD = join("src", "workerd", "child.ts");

async function setup() {
  ensureGen();
  const ns = (await import(join(PKG, "scripts", "child-bundle.ts"))) as { buildJsChild?: Build };
  assert.equal(
    typeof ns.buildJsChild,
    "function",
    "scripts/child-bundle.ts must export buildJsChild",
  );
  return { build: ns.buildJsChild as Build, integrity: await loadIntegrity() };
}

function tree(t: { after(fn: () => void): void }) {
  const pkg = mkdtempSync(join(tmpdir(), "child-gen-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  cpSync(join(PKG, "src"), join(pkg, "src"), { recursive: true });
  return pkg;
}

test("the generator builds the unchanged tree, so the refusals below are about the edit", async (t) => {
  const { build, integrity } = await setup();
  assert.doesNotThrow(() => build(tree(t), join(PKG, "gen"), integrity));
});

const EDITS: [string, string, RegExp][] = [
  ["a closure that reaches a must-not module", 'import "../load.js";\n', /must not ship/],
  ["a closure that reaches the executor", 'import "./executor.js";\n', /must not ship/],
  ["a bare specifier", 'import "node:fs";\n', /bare specifier/],
  ["a package specifier", 'import "left-pad";\n', /bare specifier/],
  ["a dynamic import(", 'void import("./entry.js");\n', /import\(\)/],
];
for (const [what, line, re] of EDITS) {
  test(`the generator refuses ${what}`, async (t) => {
    const { build, integrity } = await setup();
    const pkg = tree(t);
    const f = join(pkg, CHILD);
    writeFileSync(f, `${readFileSync(f, "utf8")}\n${line}`);
    assert.throws(() => build(pkg, join(PKG, "gen"), integrity), re);
  });
}

// A harmless file under a must-not prefix: no exact-set entry, no bad import inside it, so only the prefix check can refuse it.
test("the generator refuses a closure that reaches a must-not prefix", async (t) => {
  const { build, integrity } = await setup();
  const pkg = tree(t);
  writeFileSync(join(pkg, "src", "node", "clean.ts"), "export const x = 1;\n");
  const f = join(pkg, CHILD);
  writeFileSync(f, `${readFileSync(f, "utf8")}\nimport "../node/clean.js";\n`);
  assert.throws(() => build(pkg, join(PKG, "gen"), integrity), /must not ship/);
});

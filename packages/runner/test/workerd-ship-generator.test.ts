// The generator's own refusals (ADR 0026 section 1): scripts/child-bundle.ts stops on a closure that reaches a module the
// child must not ship, on a bare specifier, and on import(). workerd-ship.test.ts re-walks the real graph with its own lists;
// these cases pin the generator's check, using a temp src tree so the real one is never edited.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureGen, fileUrl, PKG } from "./helpers.ts";
import { loadIntegrity } from "./workerd-ship-helpers.ts";

type Build = (pkg: string, gen: string, integrity: unknown) => unknown;
type BuildKind = (kind: string, pkg: string, gen: string, integrity: unknown) => unknown;
const CHILD = join("src", "workerd", "child.ts");

async function setup() {
  ensureGen();
  const ns = (await import(fileUrl(PKG, "scripts", "child-bundle.ts"))) as {
    buildJsChild?: Build;
    buildChild?: BuildKind;
  };
  assert.equal(
    typeof ns.buildJsChild,
    "function",
    "scripts/child-bundle.ts must export buildJsChild",
  );
  return {
    build: ns.buildJsChild as Build,
    buildKind: ns.buildChild as BuildKind,
    integrity: await loadIntegrity(),
  };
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

// Each kind ships only its own children: the wr and cc entries are legal in their own bundle and dead weight in the other.
// Both files are real and clean, so only the per-kind exclusion can refuse the edit.
const CROSS: [string, string, string, string][] = [
  ["wr", join("src", "workerd", "wasm-child.ts"), "./compile-child.js", "the cc child"],
  ["cc", join("src", "workerd", "compile-child.ts"), "./child.js", "the js child"],
  ["wr", join("src", "workerd", "wasm-child.ts"), "./child.js", "the js child"],
];
for (const [kind, file, spec, what] of CROSS) {
  test(`the ${kind} bundle refuses a closure that reaches ${what}`, async (t) => {
    const { buildKind, integrity } = await setup();
    assert.equal(typeof buildKind, "function", "scripts/child-bundle.ts must export buildChild");
    const pkg = tree(t);
    const f = join(pkg, file);
    // The control: the unedited tree builds, so the refusal below is about the added import.
    assert.doesNotThrow(() => buildKind(kind, pkg, join(PKG, "gen"), integrity));
    writeFileSync(f, `${readFileSync(f, "utf8")}\nimport "${spec}";\n`);
    assert.throws(() => buildKind(kind, pkg, join(PKG, "gen"), integrity), /must not ship/);
  });
}

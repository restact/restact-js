// #314: scripts/ensure-gen.ts treats the JSPI build as part of gen/. A gen/ whose JSPI directory is missing, whose
// core module or glue is not the bytes integrity.js hashes, or that predates the build, is rebuilt (ADR 0002).
// Runs in a temp copy of the package, like ensure-gen.test.ts: the script locates gen/ from its own path.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, type TestContext, test } from "node:test";
import { PKG } from "./helpers.ts";

const DIR = "js_runner_jspi";
let template: { root: string; gen: string } | { error: unknown } | undefined;
let templateRoot: string | undefined;
function pristine() {
  if (!template) {
    try {
      const root = mkdtempSync(join(tmpdir(), "jspi-ensure-template-"));
      templateRoot = root;
      cpSync(join(PKG, "scripts"), join(root, "scripts"), { recursive: true });
      cpSync(join(PKG, "src"), join(root, "src"), { recursive: true });
      cpSync(join(PKG, "src"), join(root, "src"), { recursive: true });
      // transpile.ts builds the child bundle from src/, so a temp root needs it.
      cpSync(join(PKG, "src"), join(root, "src"), { recursive: true });
      symlinkSync(join(PKG, "vendor"), join(root, "vendor"));
      symlinkSync(join(PKG, "node_modules"), join(root, "node_modules"));
      const built = spawnSync(process.execPath, [join(root, "scripts", "transpile.ts")], {
        encoding: "utf8",
      });
      assert.equal(built.status, 0, built.stderr);
      template = { root, gen: join(root, "gen") };
    } catch (error) {
      template = { error };
    }
  }
  if ("error" in template) throw template.error;
  return template;
}
after(() => {
  if (templateRoot) rmSync(templateRoot, { recursive: true, force: true });
});

function fixture(t: TestContext) {
  const pkg = mkdtempSync(join(tmpdir(), "jspi-ensure-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  cpSync(join(PKG, "scripts"), join(pkg, "scripts"), { recursive: true });
  cpSync(join(PKG, "src"), join(pkg, "src"), { recursive: true });
  cpSync(join(PKG, "src"), join(pkg, "src"), { recursive: true });
  symlinkSync(join(PKG, "vendor"), join(pkg, "vendor"));
  symlinkSync(join(PKG, "node_modules"), join(pkg, "node_modules"));
  const gen = join(pkg, "gen");
  cpSync(pristine().gen, gen, { recursive: true });
  writeFileSync(join(gen, "sentinel.txt"), "x"); // a rebuild clears gen/, so this marks one
  const ensure = () =>
    spawnSync(process.execPath, [join(pkg, "scripts", "ensure-gen.ts")], { encoding: "utf8" });
  return { gen, ensure };
}
const core = (gen: string) => {
  const f = existsSync(join(gen, DIR))
    ? readdirSync(join(gen, DIR)).find((n) => n.endsWith(".wasm"))
    : undefined;
  assert.ok(f, "the build emitted no JSPI core module");
  return join(DIR, f);
};

test("control: a fresh gen/ that has the JSPI build is left alone", (t) => {
  const { gen, ensure } = fixture(t);
  assert.ok(
    existsSync(join(gen, DIR, "js_runner_jspi.js")),
    "the transpile must emit the JSPI build",
  );
  assert.equal(ensure().status, 0);
  assert.ok(existsSync(join(gen, "sentinel.txt")), "a fresh gen/ must not be rebuilt");
});

test("a gen/ without the JSPI directory is rebuilt, and the build comes back", (t) => {
  const { gen, ensure } = fixture(t);
  rmSync(join(gen, DIR), { recursive: true, force: true });
  assert.equal(ensure().status, 0);
  assert.ok(existsSync(join(gen, DIR, "js_runner_jspi.js")), "the JSPI build must be restored");
  assert.ok(!existsSync(join(gen, "sentinel.txt")));
});

test("one changed byte in a JSPI core module, or in a conditional-import module, rebuilds gen/", (t) => {
  const { gen, ensure } = fixture(t);
  const all = readdirSync(join(gen, DIR)).filter((n) => n.endsWith(".wasm"));
  // The rule is per hashed file, so one core and one conditional module pin it without 11 rebuilds.
  const names = [
    all.find((n) => /\.core\.wasm$/.test(n)),
    all.find((n) => n.includes("conditional-host-import")),
  ].filter((n): n is string => n !== undefined);
  assert.equal(names.length, 2, "the build lacks a core or a conditional-import module");
  for (const n of names) {
    const f = join(gen, DIR, n);
    const b = readFileSync(f);
    b[b.length >> 1] = (b[b.length >> 1] ?? 0) ^ 0x01;
    writeFileSync(f, b);
    writeFileSync(join(gen, "sentinel.txt"), "x");
    assert.equal(ensure().status, 0);
    assert.ok(!existsSync(join(gen, "sentinel.txt")), `a changed byte in ${n} must rebuild`);
    assert.equal(
      readFileSync(join(gen, DIR, n)).equals(b),
      false,
      `${n} must be regenerated, not kept`,
    );
  }
});

test("a missing JSPI core module is restored by a rebuild", (t) => {
  const { gen, ensure } = fixture(t);
  const gone = core(gen);
  rmSync(join(gen, gone));
  assert.equal(ensure().status, 0);
  assert.ok(existsSync(join(gen, gone)), `${gone} must be restored`);
  assert.ok(!existsSync(join(gen, "sentinel.txt")));
});

test("a hand-edited JSPI glue rebuilds gen/", (t) => {
  const { gen, ensure } = fixture(t);
  const f = join(gen, DIR, "js_runner_jspi.js");
  writeFileSync(f, `${readFileSync(f, "utf8")}\n// edited\n`);
  assert.equal(ensure().status, 0);
  assert.ok(!existsSync(join(gen, "sentinel.txt")), "a hand-edited glue must rebuild");
  assert.ok(!readFileSync(f, "utf8").includes("// edited"));
});

test("a gen/ whose integrity.js lacks the JSPI exports (built before this change) is rebuilt", (t) => {
  const { gen, ensure } = fixture(t);
  const f = join(gen, "integrity.js");
  // The map is a flat object literal over several lines; the glue hash is one line.
  const src = readFileSync(f, "utf8")
    .replace(/^export const jspiRunnerGlue = .*\n/m, "")
    .replace(/^export const jspiRunner = \{[^}]*\};?\n/m, "");
  // The pristine file must have had the exports, or this strips nothing and proves nothing.
  assert.notEqual(src, readFileSync(f, "utf8"), "integrity.js has no jspiRunner exports");
  writeFileSync(f, src);
  assert.equal(ensure().status, 0);
  assert.ok(
    !existsSync(join(gen, "sentinel.txt")),
    "an integrity.js without the JSPI build must rebuild",
  );
});

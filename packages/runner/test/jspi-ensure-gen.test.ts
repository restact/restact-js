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
import { type TestContext, test } from "node:test";
import { PKG, pristineGen } from "./helpers.ts";

const DIR = "js_runner_jspi";
function fixture(t: TestContext) {
  const pkg = mkdtempSync(join(tmpdir(), "jspi-ensure-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  cpSync(join(PKG, "scripts"), join(pkg, "scripts"), { recursive: true });
  cpSync(join(PKG, "package.json"), join(pkg, "package.json")); // the generator reads runnerVersion from it
  // transpile.ts builds the child bundle from src/, so a temp root needs it.
  cpSync(join(PKG, "src"), join(pkg, "src"), { recursive: true });
  symlinkSync(join(PKG, "vendor"), join(pkg, "vendor"), "junction");
  symlinkSync(join(PKG, "node_modules"), join(pkg, "node_modules"), "junction");
  const gen = join(pkg, "gen");
  cpSync(pristineGen().gen, gen, { recursive: true });
  writeFileSync(join(gen, "sentinel.txt"), "x"); // a rebuild clears gen/, so this marks one
  const ensure = () =>
    spawnSync(process.execPath, [join(pkg, "scripts", "ensure-gen.ts")], { encoding: "utf8" });
  return { gen, ensure };
}
// A module of the JSPI build's own, and one it shares with the sync build.
const SHARED = "js_runner.core.wasm";
const own = (gen: string) => {
  const f = existsSync(join(gen, DIR))
    ? readdirSync(join(gen, DIR)).find((n) => n.includes("conditional-host-import"))
    : undefined;
  assert.ok(f, "the build emitted no conditional-host-import module");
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

test("one changed byte in a shared core module, or in a conditional-import module, rebuilds gen/", (t) => {
  const { gen, ensure } = fixture(t);
  // The rule is per hashed file, so one core and one conditional module pin it without 11 rebuilds.
  for (const n of [SHARED, own(gen)]) {
    const f = join(gen, n);
    const b = readFileSync(f);
    b[b.length >> 1] = (b[b.length >> 1] ?? 0) ^ 0x01;
    writeFileSync(f, b);
    writeFileSync(join(gen, "sentinel.txt"), "x");
    assert.equal(ensure().status, 0);
    assert.ok(!existsSync(join(gen, "sentinel.txt")), `a changed byte in ${n} must rebuild`);
    assert.equal(readFileSync(join(gen, n)).equals(b), false, `${n} must be regenerated, not kept`);
  }
});

test("a missing shared core, or a missing conditional-import module, is restored by a rebuild", (t) => {
  const { gen, ensure } = fixture(t);
  for (const gone of [SHARED, own(gen)]) {
    rmSync(join(gen, gone));
    writeFileSync(join(gen, "sentinel.txt"), "x");
    assert.equal(ensure().status, 0);
    assert.ok(existsSync(join(gen, gone)), `${gone} must be restored`);
    assert.ok(!existsSync(join(gen, "sentinel.txt")));
  }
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

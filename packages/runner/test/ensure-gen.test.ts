// scripts/ensure-gen.ts rebuilds gen/ when it is stale or incomplete. Runs in a temp copy of the
// package (scripts copied, vendor and node_modules symlinked) because the script locates gen/ from its own path.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { PKG } from "./helpers.ts";

function fixture(t: TestContext) {
  const pkg = mkdtempSync(join(tmpdir(), "ensure-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  cpSync(join(PKG, "scripts"), join(pkg, "scripts"), { recursive: true });
  symlinkSync(join(PKG, "vendor"), join(pkg, "vendor"));
  symlinkSync(join(PKG, "node_modules"), join(pkg, "node_modules"));
  const sh = (script: string) =>
    spawnSync(process.execPath, [join(pkg, "scripts", script)], { encoding: "utf8" });
  const built = sh("transpile.ts");
  assert.equal(built.status, 0, built.stderr);
  const gen = join(pkg, "gen");
  writeFileSync(join(gen, "sentinel.txt"), "x"); // a rebuild clears gen/, so this marks one
  return { gen, ensure: () => sh("ensure-gen.ts") };
}

test("control: a fresh gen/ is left alone", (t) => {
  const { gen, ensure } = fixture(t);
  assert.equal(ensure().status, 0);
  assert.ok(existsSync(join(gen, "sentinel.txt")), "fresh gen/ must not be rebuilt");
});

test("integrity.js exports the jco version that built gen/", () => {
  const src = readFileSync(join(PKG, "gen", "integrity.js"), "utf8");
  const want = (
    JSON.parse(
      readFileSync(join(PKG, "node_modules/@bytecodealliance/jco/package.json"), "utf8"),
    ) as { version: string }
  ).version;
  assert.match(src, new RegExp(`export const jco = ${JSON.stringify(want)}`));
});

test("a gen/ built by a different jco version is rebuilt", (t) => {
  const { gen, ensure } = fixture(t);
  const f = join(gen, "integrity.js");
  const src = readFileSync(f, "utf8").replace(/^export const jco = .*\n/m, "");
  writeFileSync(f, `${src}export const jco = "0.0.0";\n`);
  assert.equal(ensure().status, 0);
  assert.ok(!existsSync(join(gen, "sentinel.txt")), "stale jco version must trigger a rebuild");
});

for (const missing of ["js_runner.core2.wasm", "js_runner.js"]) {
  test(`a gen/ missing ${missing} is rebuilt`, (t) => {
    const { gen, ensure } = fixture(t);
    rmSync(join(gen, missing));
    assert.equal(ensure().status, 0);
    assert.ok(existsSync(join(gen, missing)), `${missing} must be restored`);
    assert.ok(!existsSync(join(gen, "sentinel.txt")));
  });
}

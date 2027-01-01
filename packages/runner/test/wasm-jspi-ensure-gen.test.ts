// #314 W3c (ADR 0002): scripts/ensure-gen.ts treats the wasm runner's JSPI build as part of gen/. A gen/ whose
// wasm_runner_jspi/ is missing, whose core or glue is not the bytes integrity.js hashes, or that predates the build, is rebuilt.
// Temp copies of the package, like jspi-ensure-gen.test.ts: the script locates gen/ from its own path.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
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

const DIR = "wasm_runner_jspi";
function fixture(t: TestContext) {
  const pkg = mkdtempSync(join(tmpdir(), "wr-jspi-ensure-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  cpSync(join(PKG, "scripts"), join(pkg, "scripts"), { recursive: true });
  cpSync(join(PKG, "package.json"), join(pkg, "package.json")); // the generator reads runnerVersion from it
  cpSync(join(PKG, "src"), join(pkg, "src"), { recursive: true });
  symlinkSync(join(PKG, "vendor"), join(pkg, "vendor"), "junction");
  symlinkSync(join(PKG, "node_modules"), join(pkg, "node_modules"), "junction");
  const gen = join(pkg, "gen");
  cpSync(pristineGen().gen, gen, { recursive: true });
  writeFileSync(join(gen, "sentinel.txt"), "x"); // a rebuild clears gen/, so this marks one
  const ensure = () =>
    spawnSync(process.execPath, [join(pkg, "scripts", "ensure-gen.ts")], { encoding: "utf8" });
  // The control for every case below: the build is there to be damaged. On a generator without it, this is the failure.
  assert.ok(
    existsSync(join(gen, DIR, `${DIR}.js`)),
    "the transpile must emit gen/wasm_runner_jspi/",
  );
  return { gen, ensure };
}
// A core module the build shares with the sync one, and a module of its own.
const SHARED = join("wasm_runner", "wasm_runner.core.wasm");
const own = (gen: string) => {
  const f = readdirSync(join(gen, DIR)).find((n) => n.includes("conditional-host-import"));
  assert.ok(f, "the build emitted no conditional-host-import module");
  return join(DIR, f);
};
const rebuilt = (gen: string) => !existsSync(join(gen, "sentinel.txt"));

test("control: a fresh gen/ that has the wasm runner's JSPI build is left alone", (t) => {
  const { gen, ensure } = fixture(t);
  const r = ensure();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!rebuilt(gen), "a fresh gen/ must not be rebuilt");
});

test("a gen/ without wasm_runner_jspi/ is rebuilt, and the build comes back", (t) => {
  const { gen, ensure } = fixture(t);
  rmSync(join(gen, DIR), { recursive: true, force: true });
  assert.equal(ensure().status, 0);
  assert.ok(rebuilt(gen));
  assert.ok(existsSync(join(gen, DIR, `${DIR}.js`)), "the JSPI build must be restored");
});

test("one changed byte in a module of the wasm runner's JSPI build rebuilds gen/ and restores the pinned bytes", (t) => {
  const { gen, ensure } = fixture(t);
  for (const n of [SHARED, own(gen)]) {
    const f = join(gen, n);
    const good = readFileSync(f);
    const bad = Buffer.from(good);
    bad[bad.length >> 1] = (bad[bad.length >> 1] as number) ^ 1;
    writeFileSync(f, bad);
    writeFileSync(join(gen, "sentinel.txt"), "x");
    assert.equal(ensure().status, 0);
    assert.ok(rebuilt(gen), n);
    assert.ok(readFileSync(f).equals(good), n);
  }
});

test("a missing module of the wasm runner's JSPI build is restored by a rebuild", (t) => {
  const { gen, ensure } = fixture(t);
  for (const n of [SHARED, own(gen)]) {
    rmSync(join(gen, n));
    writeFileSync(join(gen, "sentinel.txt"), "x");
    assert.equal(ensure().status, 0);
    assert.ok(rebuilt(gen), n);
    assert.ok(existsSync(join(gen, n)), n);
  }
});

test("a hand-edited wasm runner JSPI glue rebuilds gen/", (t) => {
  const { gen, ensure } = fixture(t);
  appendFileSync(join(gen, DIR, `${DIR}.js`), "\n// edited\n");
  assert.equal(ensure().status, 0);
  assert.ok(rebuilt(gen));
  assert.ok(!readFileSync(join(gen, DIR, `${DIR}.js`), "utf8").includes("// edited"));
});

test("a gen/ whose integrity.js lacks the wasm runner's JSPI exports (built before this change) is rebuilt", (t) => {
  const { gen, ensure } = fixture(t);
  const f = join(gen, "integrity.js");
  const text = readFileSync(f, "utf8")
    .replace(/export const wasmRunnerJspi = \{[^}]*\};\n/, "")
    .replace(/export const wasmRunnerJspiGlue = .*\n/, "");
  assert.ok(!text.includes("wasmRunnerJspi"), "the fixture still names the exports");
  writeFileSync(f, text);
  assert.equal(ensure().status, 0);
  assert.ok(rebuilt(gen));
  assert.match(readFileSync(f, "utf8"), /export const wasmRunnerJspiGlue = "[0-9a-f]{64}"/);
});

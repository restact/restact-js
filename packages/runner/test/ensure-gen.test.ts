// scripts/ensure-gen.ts rebuilds gen/ when it is stale or incomplete. Runs in a temp copy of the
// package (scripts copied, vendor and node_modules symlinked) because the script locates gen/ from its own path.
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
import { pathToFileURL } from "node:url";
import { PKG, pristineGen } from "./helpers.ts";

function fixture(t: TestContext, copyVendor = false) {
  const pkg = mkdtempSync(join(tmpdir(), "ensure-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  cpSync(join(PKG, "scripts"), join(pkg, "scripts"), { recursive: true });
  cpSync(join(PKG, "package.json"), join(pkg, "package.json")); // the generator reads runnerVersion from it
  // transpile.ts builds the child bundle from src/, so a temp root needs it.
  cpSync(join(PKG, "src"), join(pkg, "src"), { recursive: true });
  // A copy when the test edits a vendored file: the real vendor/ is the trust root and is never touched.
  if (copyVendor) cpSync(join(PKG, "vendor"), join(pkg, "vendor"), { recursive: true });
  else symlinkSync(join(PKG, "vendor"), join(pkg, "vendor"), "junction");
  symlinkSync(join(PKG, "node_modules"), join(pkg, "node_modules"), "junction");
  const sh = (script: string) =>
    spawnSync(process.execPath, [join(pkg, "scripts", script)], { encoding: "utf8" });
  const gen = join(pkg, "gen");
  cpSync(pristineGen().gen, gen, { recursive: true });
  writeFileSync(join(gen, "sentinel.txt"), "x"); // a rebuild clears gen/, so this marks one
  return { pkg, gen, ensure: () => sh("ensure-gen.ts") };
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

for (const name of ["wasm_compiler", "wasm_runner"]) {
  const core = (gen: string) => {
    const f = readdirSync(join(gen, name)).find(
      (n) => n.startsWith(`${name}.core`) && n.endsWith(".wasm"),
    );
    assert.ok(f, `the build emitted no ${name} core module`);
    return join(name, f);
  };

  test(`a corrupted ${name} core module rebuilds gen/`, (t) => {
    const { gen, ensure } = fixture(t);
    const f = join(gen, core(gen));
    writeFileSync(f, Buffer.concat([readFileSync(f), Buffer.from([0])]));
    assert.equal(ensure().status, 0);
    assert.ok(!existsSync(join(gen, "sentinel.txt")), "a corrupted pair module must rebuild");
  });

  test(`a hand-edited ${name} glue rebuilds gen/`, (t) => {
    const { gen, ensure } = fixture(t);
    const f = join(gen, name, `${name}.js`);
    writeFileSync(f, `${readFileSync(f, "utf8")}\n// edited\n`);
    assert.equal(ensure().status, 0);
    assert.ok(!existsSync(join(gen, "sentinel.txt")), "a hand-edited pair glue must rebuild");
    assert.ok(!readFileSync(f, "utf8").includes("// edited"));
  });

  test(`a gen/ missing its ${name} core module is rebuilt`, (t) => {
    const { gen, ensure } = fixture(t);
    const gone = core(gen);
    rmSync(join(gen, gone));
    assert.equal(ensure().status, 0);
    assert.ok(existsSync(join(gen, gone)), `${gone} must be restored`);
    assert.ok(!existsSync(join(gen, "sentinel.txt")));
  });

  test(`a vendored ${name}.wasm off its pin is refused and gen/ is left as it was`, (t) => {
    const { pkg, gen, ensure } = fixture(t, true);
    const f = join(pkg, "vendor", "wasm-runner", `${name}.wasm`);
    const b = readFileSync(f);
    b[b.length - 1] = (b[b.length - 1] ?? 0) ^ 0xff;
    writeFileSync(f, b);
    const r = ensure();
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /sha256/i);
    assert.ok(existsSync(join(gen, "sentinel.txt")), "a refusal must not rebuild");
  });
}

// ---- X1c: runnerVersion and integrityDigest are generator output that ensure-gen keeps current without a jco rebuild.

test("X1c.11 a stale gen/version.js is rewritten to the package version, with no rebuild", (t) => {
  const { gen, ensure } = fixture(t);
  const want = (JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { version: string })
    .version;
  writeFileSync(join(gen, "version.js"), 'export const runnerVersion = "9.9.9";\n');
  assert.equal(ensure().status, 0);
  assert.ok(existsSync(join(gen, "sentinel.txt")), "a version change must not rebuild jco output");
  assert.equal(
    readFileSync(join(gen, "version.js"), "utf8").trim(),
    `export const runnerVersion = ${JSON.stringify(want)};`,
  );
});

test("X1c.12 an integrity.js with a wrong integrityDigest line is rewritten, with no rebuild", async (t) => {
  const { gen, ensure } = fixture(t);
  const want = (
    (await import(pathToFileURL(join(pristineGen().gen, "integrity.js")).href)) as {
      integrityDigest?: string;
    }
  ).integrityDigest;
  assert.match(want ?? "", /^[0-9a-f]{64}$/, "the generator writes integrityDigest");
  const f = join(gen, "integrity.js");
  const src = readFileSync(f, "utf8").replace(
    /^export const integrityDigest = .*\n/m,
    `export const integrityDigest = "${"0".repeat(64)}";\n`,
  );
  writeFileSync(f, src);
  assert.equal(ensure().status, 0);
  assert.ok(existsSync(join(gen, "sentinel.txt")), "a digest rewrite must not rebuild jco output");
  assert.match(
    readFileSync(f, "utf8"),
    new RegExp(`^export const integrityDigest = "${want}";$`, "m"),
  );
});

test("X1c.13 runnerVersion follows package.json's version; a 65-byte version is refused", (t) => {
  const { pkg, gen, ensure } = fixture(t);
  const edit = (version: string) => {
    const j = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { version: string };
    j.version = version;
    writeFileSync(join(pkg, "package.json"), JSON.stringify(j));
  };
  edit("1.2.3");
  assert.equal(ensure().status, 0);
  assert.match(readFileSync(join(gen, "version.js"), "utf8"), /runnerVersion = "1\.2\.3"/);
  edit("1".repeat(65));
  const r = ensure();
  assert.notEqual(r.status, 0);
  assert.match(`${r.stderr}${r.stdout}`, /package\.json.*version|version.*package\.json/i);
});

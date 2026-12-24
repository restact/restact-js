// Transpile step: `node scripts/transpile.ts [--vendor <dir>] [--out <dir>]` (defaults ./vendor, ./gen)
// refuses bytes that miss vendor/js_runner.json or the wasm-runner pin (stderr names sha256, nothing written),
// otherwise runs jco into <out> (js_runner) and <out>/wasm_compiler, <out>/wasm_runner, clears whatever was
// there, and writes <out>/integrity.js: `export default {<core .wasm>: <sha256>}` for js_runner, plus the
// pair's maps, glue hashes and the pin as named exports.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { PKG, TRANSPILE } from "./helpers.ts";

function run(vendor: string, out: string) {
  return spawnSync(process.execPath, [TRANSPILE, "--vendor", vendor, "--out", out], {
    cwd: PKG,
    encoding: "utf8",
  });
}

function tmp(t: TestContext, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A data: URL import works whatever package.json says about the temp dir's module type.
async function readIntegrity(out: string): Promise<Record<string, string>> {
  const src = readFileSync(join(out, "integrity.js"), "utf8");
  const m = await import(`data:text/javascript,${encodeURIComponent(src)}`);
  return m.default as Record<string, string>;
}

async function readIntegrityModule(out: string): Promise<Record<string, unknown>> {
  const src = readFileSync(join(out, "integrity.js"), "utf8");
  return import(`data:text/javascript,${encodeURIComponent(src)}`);
}
const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");

test("transpiles the pinned bytes and records each core module's sha256", async (t) => {
  const out = tmp(t, "gen-");
  const r = run(join(PKG, "vendor"), out);
  assert.equal(r.status, 0, r.stderr);
  const integrity = await readIntegrity(out);
  // The default map is js_runner's alone; the pair's hashes are named exports (tested below).
  const cores = readdirSync(out)
    .filter((f) => f.startsWith("js_runner") && f.endsWith(".wasm"))
    .sort();
  assert.ok(cores.length > 0, "jco emitted no core modules");
  assert.deepEqual(Object.keys(integrity).sort(), cores);
  for (const f of cores) {
    assert.equal(
      integrity[f],
      createHash("sha256")
        .update(readFileSync(join(out, f)))
        .digest("hex"),
    );
  }
  assert.ok(existsSync(join(out, "js_runner.js")));
});

test("stale files in the out dir are cleared and absent from the integrity map", async (t) => {
  const out = tmp(t, "gen-");
  writeFileSync(join(out, "junk.core.wasm"), "not wasm");
  writeFileSync(join(out, "junk.txt"), "stale");
  const r = run(join(PKG, "vendor"), out);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(join(out, "junk.core.wasm")), "stale .wasm survived");
  assert.ok(!existsSync(join(out, "junk.txt")), "stale file survived");
  assert.ok(!("junk.core.wasm" in (await readIntegrity(out))));
});

test("refuses a component whose sha256 misses vendor/js_runner.json, writing nothing", (t) => {
  const vendor = tmp(t, "vendor-");
  cpSync(join(PKG, "vendor"), vendor, { recursive: true }); // a copy: never touch the real pin
  const wasm = join(vendor, "js_runner.wasm");
  const bytes = readFileSync(wasm);
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
  writeFileSync(wasm, bytes);
  const out = tmp(t, "gen-");
  // The sentinel survives only if gen/ is cleared after the pin check passes, not before.
  writeFileSync(join(out, "sentinel.txt"), "keep");
  const r = run(vendor, out);
  assert.notEqual(r.status, 0, "tampered component must not transpile");
  assert.match(r.stderr, /sha256/i);
  assert.deepEqual(
    readdirSync(out),
    ["sentinel.txt"],
    "a refusal must emit nothing and clear nothing",
  );
  assert.equal(readFileSync(join(out, "sentinel.txt"), "utf8"), "keep");
});

// A refused --out must leave a sentinel in place. Each case runs against a temp tree only; the real
// package dir is never the target (a script that fails to refuse would delete it).
function refusal(r: ReturnType<typeof spawnSync>, sentinel: string) {
  assert.notEqual(r.status, 0, "a dangerous --out must be refused");
  assert.ok(String(r.stderr).trim().length > 0, "the refusal must say why on stderr");
  assert.ok(existsSync(sentinel), "nothing may be deleted");
}
const real = join(PKG, "vendor");
const go = (cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, [TRANSPILE, "--vendor", real, ...args], { cwd, encoding: "utf8" });

test("--out equal to the cwd is refused, nothing deleted", (t) => {
  const dir = tmp(t, "cwd-");
  writeFileSync(join(dir, "sentinel.txt"), "keep");
  refusal(go(dir, "--out", "."), join(dir, "sentinel.txt"));
});

test("--out that is an ancestor of the cwd is refused, nothing deleted", (t) => {
  const top = tmp(t, "anc-");
  const cwd = join(top, "a", "b");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(top, "sentinel.txt"), "keep");
  refusal(go(cwd, "--out", top), join(top, "sentinel.txt"));
  refusal(go(cwd, "--out", join(cwd, "..", "..")), join(top, "sentinel.txt"));
});

test("--out equal to the package dir is refused, nothing deleted", (t) => {
  const pkg = tmp(t, "pkg-");
  // PKG derives from the script's location. The whole scripts dir and src/ come along: transpile.ts imports its siblings
  // and builds the child bundle from src/, and the refusal under test must be the --out check, not a missing module.
  cpSync(join(PKG, "scripts"), join(pkg, "scripts"), { recursive: true });
  cpSync(join(PKG, "package.json"), join(pkg, "package.json")); // the generator reads runnerVersion from it
  cpSync(join(PKG, "src"), join(pkg, "src"), { recursive: true });
  writeFileSync(join(pkg, "sentinel.txt"), "keep");
  const r = spawnSync(
    process.execPath,
    [join(pkg, "scripts", "transpile.ts"), "--vendor", real, "--out", pkg],
    { cwd: tmpdir(), encoding: "utf8" },
  );
  refusal(r, join(pkg, "sentinel.txt"));
});

// The vendor copy sits inside its own temp dir, so even a script that fails to refuse deletes only that dir.
test("--out equal to or containing the vendor dir is refused, the pin untouched", (t) => {
  const base = tmp(t, "vend-");
  const vendor = join(base, "vendor");
  cpSync(join(PKG, "vendor"), vendor, { recursive: true });
  for (const out of [vendor, base]) {
    const r = spawnSync(process.execPath, [TRANSPILE, "--vendor", vendor, "--out", out], {
      cwd: PKG,
      encoding: "utf8",
    });
    refusal(r, join(vendor, "js_runner.wasm"));
  }
});

test("a jco that cannot be spawned is reported on stderr with the cause (--jco <path>)", (t) => {
  const out = tmp(t, "gen-");
  const missing = join(out, "no-such-jco");
  const r = run2(out, missing);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ENOENT/);
  assert.ok(r.stderr.includes(missing), "the message names the path it tried");
});

function run2(out: string, jco: string) {
  return spawnSync(process.execPath, [TRANSPILE, "--out", out, "--jco", jco], {
    cwd: PKG,
    encoding: "utf8",
  });
}

test("gen/integrity.js holds the pair's core module hashes and the pin, apart from js_runner's", async (t) => {
  const out = tmp(t, "gen-");
  const r = run(join(PKG, "vendor"), out);
  assert.equal(r.status, 0, r.stderr);
  const m = await readIntegrityModule(out);
  const pin = JSON.parse(readFileSync(join(PKG, "vendor", "wasm-runner.pin.json"), "utf8"));
  assert.equal(m.pin, pin.sha256SUMS);
  for (const [exp, name] of [
    ["wasmCompiler", "wasm_compiler"],
    ["wasmRunner", "wasm_runner"],
  ] as const) {
    const map = m[exp] as Record<string, string> | undefined;
    const cores = readdirSync(join(out, name))
      .filter((f) => f.startsWith(`${name}.core`) && f.endsWith(".wasm"))
      .sort();
    assert.ok(cores.length > 0, `jco emitted no ${name} core modules`);
    assert.deepEqual(
      Object.keys(map ?? {}).sort(),
      cores.map((f) => `${name}/${f}`),
    );
    for (const f of cores) assert.equal(map?.[`${name}/${f}`], sha(join(out, name, f)));
    assert.equal(m[`${exp}Glue`], sha(join(out, name, `${name}.js`)));
  }
  // The default map stays js_runner's alone, so its name check never passes pair modules.
  assert.ok(Object.keys(m.default as object).every((k) => k.startsWith("js_runner")));
  // Every module in gen/ is in a map (a JSPI build's map repeats the sync build's core modules), and every entry is a file.
  const all = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? all(join(d, e.name)).map((f) => join(e.name, f)) : [e.name],
    );
  const emitted = all(out)
    .filter((f) => f.endsWith(".wasm"))
    .sort();
  const mapped = ["default", "wasmCompiler", "wasmRunner", "jspiRunner", "wasmRunnerJspi"].flatMap(
    (k) => Object.keys(m[k] as object),
  );
  assert.deepEqual([...new Set(mapped)].sort(), emitted);
});

// Each build's typings stay its own: a shared interfaces/ let the last jco run overwrite the others'.
test("js_runner's gen/ typings match a js_runner-only transpile", (t) => {
  const out = tmp(t, "gen-");
  const r = run(join(PKG, "vendor"), out);
  assert.equal(r.status, 0, r.stderr);
  const solo = tmp(t, "solo-");
  const jco = join(PKG, "node_modules", ".bin", "jco");
  const s = spawnSync(
    jco,
    [
      "transpile",
      join(PKG, "vendor", "js_runner.wasm"),
      "-o",
      solo,
      "--instantiation",
      "async",
      "--no-nodejs-compat",
      "--name",
      "js_runner",
    ],
    { encoding: "utf8" },
  );
  assert.equal(s.status, 0, s.stderr);
  const files = readdirSync(join(solo, "interfaces")).sort();
  assert.deepEqual(readdirSync(join(out, "interfaces")).sort(), files);
  for (const f of files) {
    assert.equal(sha(join(out, "interfaces", f)), sha(join(solo, "interfaces", f)), f);
  }
});

// A flipped byte in any pinned file must stop the build before jco, with the out dir as it was.
for (const file of ["SHA256SUMS", "wasm-runner.json", "wasm_compiler.wasm", "wasm_runner.wasm"]) {
  test(`a flipped byte in vendor/wasm-runner/${file} refuses before jco and leaves the out dir alone`, (t) => {
    const vendor = tmp(t, "vendor-");
    cpSync(join(PKG, "vendor"), vendor, { recursive: true });
    const f = join(vendor, "wasm-runner", file);
    const bytes = readFileSync(f);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(f, bytes);
    const out = tmp(t, "gen-");
    writeFileSync(join(out, "sentinel.txt"), "keep");
    const r = run(vendor, out);
    assert.notEqual(r.status, 0, "a vendored file off its pin must not transpile");
    assert.match(r.stderr, /sha256/i);
    assert.deepEqual(readdirSync(out), ["sentinel.txt"], "a refusal emits nothing, clears nothing");
  });
}

// jco is handed both .wasm names, so a SHA256SUMS that verifies but leaves one out must still refuse.
test("a SHA256SUMS on its pin that omits wasm_runner.wasm refuses before jco", (t) => {
  const vendor = tmp(t, "vendor-");
  cpSync(join(PKG, "vendor"), vendor, { recursive: true });
  const sums = join(vendor, "wasm-runner", "SHA256SUMS");
  const kept = readFileSync(sums, "utf8")
    .split("\n")
    .filter((l) => !l.endsWith("  wasm_runner.wasm"))
    .join("\n");
  writeFileSync(sums, kept);
  const pinFile = join(vendor, "wasm-runner.pin.json");
  const pin = JSON.parse(readFileSync(pinFile, "utf8"));
  writeFileSync(pinFile, JSON.stringify({ ...pin, sha256SUMS: sha(sums) }));
  const out = tmp(t, "gen-");
  writeFileSync(join(out, "sentinel.txt"), "keep");
  const r = run(vendor, out);
  assert.notEqual(r.status, 0, "an unlisted wasm_runner.wasm must not transpile");
  assert.match(r.stderr, /wasm_runner\.wasm is not listed/);
  assert.deepEqual(readdirSync(out), ["sentinel.txt"], "a refusal emits nothing, clears nothing");
});

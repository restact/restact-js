// CONTRACT: `node scripts/transpile.ts [--vendor <dir>] [--out <dir>]` (defaults: ./vendor, ./gen).
// It reads <vendor>/js_runner.json and js_runner.wasm, exits non-zero with "sha256" in stderr when the
// bytes miss the pin (before running jco, writing nothing to <out>), and otherwise runs
// `jco transpile --instantiation async` into <out> and writes <out>/integrity.json:
// a flat {"<core module file name>": "<sha256 hex>"} covering every core `*.wasm` jco emitted.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PKG, TRANSPILE } from "./helpers.ts";

function run(vendor: string, out: string) {
  return spawnSync(process.execPath, [TRANSPILE, "--vendor", vendor, "--out", out], {
    cwd: PKG,
    encoding: "utf8",
  });
}

test("transpiles the pinned bytes and records each core module's sha256", () => {
  const out = mkdtempSync(join(tmpdir(), "gen-"));
  const r = run(join(PKG, "vendor"), out);
  assert.equal(r.status, 0, r.stderr);
  const integrity = JSON.parse(readFileSync(join(out, "integrity.json"), "utf8")) as Record<
    string,
    string
  >;
  const cores = readdirSync(out)
    .filter((f) => f.endsWith(".wasm"))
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

test("refuses a component whose sha256 misses vendor/js_runner.json, writing nothing", () => {
  const vendor = mkdtempSync(join(tmpdir(), "vendor-"));
  cpSync(join(PKG, "vendor"), vendor, { recursive: true }); // a copy: never touch the real pin
  const wasm = join(vendor, "js_runner.wasm");
  const bytes = readFileSync(wasm);
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
  writeFileSync(wasm, bytes);
  const out = mkdtempSync(join(tmpdir(), "gen-"));
  const r = run(vendor, out);
  assert.notEqual(r.status, 0, "tampered component must not transpile");
  assert.match(r.stderr, /sha256/i);
  assert.deepEqual(readdirSync(out), [], "nothing may be emitted for refused bytes");
});

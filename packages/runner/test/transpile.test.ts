// Transpile step: `node scripts/transpile.ts [--vendor <dir>] [--out <dir>]` (defaults ./vendor, ./gen)
// refuses bytes that miss vendor/js_runner.json (stderr names sha256, nothing written), otherwise runs jco
// into <out>, clears whatever was there, and writes <out>/integrity.js: `export default {<core .wasm>: <sha256>}`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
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

test("transpiles the pinned bytes and records each core module's sha256", async (t) => {
  const out = tmp(t, "gen-");
  const r = run(join(PKG, "vendor"), out);
  assert.equal(r.status, 0, r.stderr);
  const integrity = await readIntegrity(out);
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

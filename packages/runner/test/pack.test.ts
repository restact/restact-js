// The tarball loads only gen/ at runtime; the 1 MB+ vendored component is build input, not payload.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PKG } from "./helpers.ts";

test("package files ship vendor/js_runner.json but not the vendored wasm", () => {
  const { files } = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
    files: string[];
  };
  assert.ok(files.includes("dist") && files.includes("gen"));
  assert.ok(files.includes("vendor/js_runner.json"), "the pin must ship");
  assert.ok(!files.includes("vendor"), "whole vendor/ would ship the wasm");
  assert.ok(!files.includes("vendor/js_runner.wasm"));
});

test("package files ship the wasm-runner pin and the pair's gen/ modules, not the vendored pair", () => {
  const { files } = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
    files: string[];
  };
  assert.ok(files.includes("vendor/wasm-runner.pin.json"), "the pair's pin must ship");
  assert.ok(files.every((f) => f !== "vendor/wasm-runner" && !f.startsWith("vendor/wasm-runner/")));
  assert.ok(files.every((f) => !f.endsWith(".wasm")));
  // gen/ ships whole, so the pair's modules must exist there for the pack to hold them.
  for (const n of ["wasm_compiler", "wasm_runner"]) {
    const dir = readdirSync(join(PKG, "gen", n));
    assert.ok(dir.includes(`${n}.js`), `gen/${n}/${n}.js missing`);
    assert.ok(
      dir.some((f) => f.startsWith(`${n}.core`) && f.endsWith(".wasm")),
      `no gen/${n}/${n}.core*.wasm`,
    );
  }
});

test("package.json exports ./contract at dist/contract", () => {
  const { exports } = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
    exports: Record<string, unknown>;
  };
  assert.deepEqual(exports["./contract"], {
    types: "./dist/contract/index.d.ts",
    default: "./dist/contract/index.js",
  });
});

// The tarball loads only gen/ at runtime; the 1 MB+ vendored component is build input, not payload.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

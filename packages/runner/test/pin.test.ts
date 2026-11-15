// ADR 0002 and ADR 0011 task T0: the vendored runner is restactd's nightly-20261114 build (release run 43654233518,
// merge of restactd#975 T12), and the pin file and the bytes agree.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PKG } from "./helpers.ts";

const pin = JSON.parse(readFileSync(join(PKG, "vendor", "js_runner.json"), "utf8"));
const sha = createHash("sha256")
  .update(readFileSync(join(PKG, "vendor", "js_runner.wasm")))
  .digest("hex");

test("the pin names the T12 build", () => {
  assert.equal(pin.commit, "1f40d0d3301eb9b8f55bc48501cc39fcb313203d");
  assert.equal(pin.sha256, "04c06be380d4c0ac0336032d988d555bd7b6cba35a78eb5d2641aaee858b80bb");
  assert.match(pin.workflowRun, /\/runs\/43654233518$/);
});

test("the vendored bytes hash to the pin", () => {
  assert.equal(sha, pin.sha256);
});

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

// ADR 0015 section 1, T2: the wasm-runner pair is restactd's nightly-20261115 build, pinned by the sha256 of
// SHA256SUMS, and the vendored directory is that release's, byte for byte.
const WR = join(PKG, "vendor", "wasm-runner");
const wrPin = JSON.parse(readFileSync(join(PKG, "vendor", "wasm-runner.pin.json"), "utf8"));
const hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("the wasm-runner pin names the 20261115 release, commit and run", () => {
  assert.equal(wrPin.repo, "stackumi/restactd");
  assert.equal(wrPin.commit, "70d8a5c2100b5f32687f5411a6fa26db15d1aa50");
  assert.match(wrPin.workflowRun, /\/runs\/43741551545$/);
  assert.equal(wrPin.release, "nightly-20261115");
  assert.equal(wrPin.asset, "restactd-runners-v0.0.0-nightly.20261115.tar.gz");
  assert.equal(
    wrPin.assetSha256,
    "bb087391c359660723bc9afd58e0a2b7f5553823e8c2f10a48a1153787cbf4e8",
  );
  assert.equal(
    wrPin.sha256SUMS,
    "d66f46a2dbf3a7ee6d902e7e1973022502f6bb8500fef598e3b4ccd4d9546c2c",
  );
  assert.match(wrPin.retrieved, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(
    wrPin.evidence,
    /^https:\/\/github\.com\/stackumi\/restact-js\/issues\/27#issuecomment-/,
  );
});

test("SHA256SUMS hashes to the pin and lists exactly three bare names in byte order", () => {
  const sums = readFileSync(join(WR, "SHA256SUMS"));
  assert.equal(hex(sums), wrPin.sha256SUMS);
  const lines = sums.toString("utf8").trimEnd().split("\n");
  assert.equal(lines.length, 3);
  const names = lines.map((l) => {
    const m = /^[0-9a-f]{64} {2}([^/\s]+)$/.exec(l);
    assert.ok(m, `malformed line ${l}`);
    return m[1] as string;
  });
  // Plain code-unit order, not locale order: the names are ASCII.
  assert.deepEqual(names, [...names].sort());
  assert.deepEqual(names, ["wasm-runner.json", "wasm_compiler.wasm", "wasm_runner.wasm"]);
});

test("each vendored wasm-runner file hashes to its SHA256SUMS line", () => {
  for (const l of readFileSync(join(WR, "SHA256SUMS"), "utf8").trimEnd().split("\n")) {
    const [h, name] = l.split("  ") as [string, string];
    assert.equal(hex(readFileSync(join(WR, name))), h, name);
  }
});

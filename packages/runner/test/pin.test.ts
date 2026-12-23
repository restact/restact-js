// ADR 0002 and ADR 0011 task T0: the vendored runner is restactd's nightly-20261215 build (release run 49444982485,
// restactd a2ce597), and the pin file and the bytes agree.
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

test("the pin names the nightly-20261215 build", () => {
  assert.equal(pin.repo, "restact/restactd");
  assert.equal(pin.commit, "a2ce59766fd3eeebef4c643bc38d60e3ef442e75");
  assert.equal(pin.sha256, "f361008769be983cd65f1998db8bcd047415fba1fcdb81c273bfeac244485d62");
  assert.match(pin.workflowRun, /\/runs\/49444982485$/);
  assert.equal(pin.release, "nightly-20261215");
  assert.equal(pin.asset, "restactd-runners-v0.0.0-nightly.20261215.tar.gz");
  assert.equal(pin.file, "js_runner.wasm");
  assert.equal(pin.retrieved, "2026-12-16");
  assert.equal(
    pin.evidence,
    "https://github.com/restact/restact-js/issues/2#issuecomment-7760319693",
  );
});

test("the vendored bytes hash to the pin", () => {
  assert.equal(sha, pin.sha256);
});

// ADR 0015 section 1: the wasm-runner pair is restactd's nightly-20261120 build, pinned by the sha256 of
// SHA256SUMS, and the vendored directory is that release's, byte for byte.
const WR = join(PKG, "vendor", "wasm-runner");
const wrPin = JSON.parse(readFileSync(join(PKG, "vendor", "wasm-runner.pin.json"), "utf8"));
const hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("the wasm-runner pin names the 20261120 release, commit and run", () => {
  assert.equal(wrPin.repo, "restact/restactd");
  assert.equal(wrPin.commit, "fcb8f2505bcdfd38a812a3b7a890feb5afaf3450");
  assert.match(wrPin.workflowRun, /\/runs\/44666374396$/);
  assert.equal(wrPin.release, "nightly-20261120");
  assert.equal(wrPin.asset, "restactd-runners-v0.0.0-nightly.20261120.tar.gz");
  assert.equal(
    wrPin.assetSha256,
    "11e6b43859e0ce7e573bf0826d497547160a1f42dfad2c8905640a1aa4cb5242",
  );
  assert.equal(
    wrPin.sha256SUMS,
    "410bba7986beeccc8c31ab33fb2ef6b3dc4934b2fd74359abf9ae44c1e77f870",
  );
  assert.match(wrPin.retrieved, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(
    wrPin.evidence,
    /^https:\/\/github\.com\/restact\/restact-js\/issues\/190#issuecomment-/,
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

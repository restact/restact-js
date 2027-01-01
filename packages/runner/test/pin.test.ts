// ADR 0002 and ADR 0011 task T0: the vendored runner is restactd's v0.1.0-rc.4 build (release run 52812646947,
// restactd a05aa52), and the pin file and the bytes agree.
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

test("the pin names the v0.1.0-rc.4 build", () => {
  assert.equal(pin.repo, "restact/restactd");
  assert.equal(pin.commit, "a05aa521ba71d8e00f79fd38694896edbdbb0ea6");
  assert.equal(pin.sha256, "f9825fc335db96870286eb54ff9433d80ef55c925cb9998dbd245405ddf0d6b0");
  assert.match(pin.workflowRun, /\/runs\/52812646947$/);
  assert.equal(pin.release, "v0.1.0-rc.4");
  assert.equal(pin.asset, "restactd-runners-v0.1.0-rc.4.tar.gz");
  assert.equal(pin.file, "js_runner.wasm");
  assert.equal(pin.retrieved, "2026-12-31");
  assert.equal(pin.evidence, "https://github.com/restact/restactd/releases/tag/v0.1.0-rc.4");
});

test("the vendored bytes hash to the pin", () => {
  assert.equal(sha, pin.sha256);
});

// ADR 0015 section 1: the wasm-runner pair is restactd's v0.1.0-rc.4 build, pinned by the sha256 of
// SHA256SUMS, and the vendored directory is that release's, byte for byte.
const WR = join(PKG, "vendor", "wasm-runner");
const wrPin = JSON.parse(readFileSync(join(PKG, "vendor", "wasm-runner.pin.json"), "utf8"));
const hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("the wasm-runner pin names the v0.1.0-rc.4 release, commit and run", () => {
  assert.equal(wrPin.repo, "restact/restactd");
  assert.equal(wrPin.commit, "a05aa521ba71d8e00f79fd38694896edbdbb0ea6");
  assert.match(wrPin.workflowRun, /\/runs\/52812646947$/);
  assert.equal(wrPin.release, "v0.1.0-rc.4");
  assert.equal(wrPin.asset, "restactd-runners-v0.1.0-rc.4.tar.gz");
  assert.equal(
    wrPin.assetSha256,
    "c10a3c943d44352da2c6a90d5ba4606fcc9b9531a169d35dab8331619aff6045",
  );
  assert.equal(
    wrPin.sha256SUMS,
    "3641d94415016ae6baea1e0d75738e2fced968379993f7471c7b2a7f853db577",
  );
  assert.match(wrPin.retrieved, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(wrPin.evidence, "https://github.com/restact/restactd/releases/tag/v0.1.0-rc.4");
});

// The record repeats the hashes of the runners the texts were taken for, so a re-pin that leaves the texts alone fails
// here. The bytes cannot prove where the texts came from: take them from the same archive before editing these hashes.
test("the licence texts are recorded for the pinned runners and hash to their record", () => {
  const { file, sha256, jsRunnerSha256, wasmRunnerSha256SUMS } = wrPin.licenses;
  assert.equal(file, "THIRD-PARTY-LICENSES.txt");
  assert.equal(hex(readFileSync(join(PKG, "vendor", file))), sha256);
  const stale = "take the licence texts from the new archive, then update their record";
  assert.equal(jsRunnerSha256, pin.sha256, stale);
  assert.equal(wasmRunnerSha256SUMS, wrPin.sha256SUMS, stale);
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

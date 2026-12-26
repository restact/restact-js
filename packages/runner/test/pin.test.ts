// ADR 0002 and ADR 0011 task T0: the vendored runner is restactd's v0.1.0-rc.2 build (release run 51872113225,
// restactd 9060bd7), and the pin file and the bytes agree.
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

test("the pin names the v0.1.0-rc.2 build", () => {
  assert.equal(pin.repo, "restact/restactd");
  assert.equal(pin.commit, "9060bd7904ddda0e6a4ae8ef7e69197a5e731b60");
  assert.equal(pin.sha256, "06e834111bd53e00b858bef51b92386cbdf18a05129bf09ac6cd10ee82b1ed73");
  assert.match(pin.workflowRun, /\/runs\/51872113225$/);
  assert.equal(pin.release, "v0.1.0-rc.2");
  assert.equal(pin.asset, "restactd-runners-v0.1.0-rc.2.tar.gz");
  assert.equal(pin.file, "js_runner.wasm");
  assert.equal(pin.retrieved, "2026-12-26");
  assert.equal(pin.evidence, "https://github.com/restact/restactd/releases/tag/v0.1.0-rc.2");
});

test("the vendored bytes hash to the pin", () => {
  assert.equal(sha, pin.sha256);
});

// ADR 0015 section 1: the wasm-runner pair is restactd's v0.1.0-rc.2 build, pinned by the sha256 of
// SHA256SUMS, and the vendored directory is that release's, byte for byte.
const WR = join(PKG, "vendor", "wasm-runner");
const wrPin = JSON.parse(readFileSync(join(PKG, "vendor", "wasm-runner.pin.json"), "utf8"));
const hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("the wasm-runner pin names the v0.1.0-rc.2 release, commit and run", () => {
  assert.equal(wrPin.repo, "restact/restactd");
  assert.equal(wrPin.commit, "9060bd7904ddda0e6a4ae8ef7e69197a5e731b60");
  assert.match(wrPin.workflowRun, /\/runs\/51872113225$/);
  assert.equal(wrPin.release, "v0.1.0-rc.2");
  assert.equal(wrPin.asset, "restactd-runners-v0.1.0-rc.2.tar.gz");
  assert.equal(
    wrPin.assetSha256,
    "2ad2f8c43825df678075c513515df4b5c98f595290e3ad9d9a5a44418b81b8dc",
  );
  assert.equal(
    wrPin.sha256SUMS,
    "7df9fa7a8ab3c9e6ce15f18300df84a8ebaf4aa919728af6a58bdd48c3176986",
  );
  assert.match(wrPin.retrieved, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(wrPin.evidence, "https://github.com/restact/restactd/releases/tag/v0.1.0-rc.2");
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

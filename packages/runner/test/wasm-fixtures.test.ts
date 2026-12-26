// The committed wasm fixtures are the build of their committed sources with the installed jco, and each
// imports exactly what its README says. Later tasks test the runner against these bytes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build, FIXTURES } from "./fixtures/wasm/build.ts";

const test_dir = dirname(fileURLToPath(import.meta.url));
const dir = join(test_dir, "fixtures", "wasm");
const jco = join(test_dir, "..", "node_modules", ".bin", "jco");
const wasm = (name: string) => join(dir, `${name}.wasm`);

const TYPES = "rest-act:plugin/types@0.1.0";
const IMPORTS: Record<string, string[]> = {
  probe: [
    TYPES,
    "rest-act:plugin/host@0.1.0",
    "rest-act:plugin/compose@0.1.0",
    "wasi:random/random@0.2.12",
  ],
  objects: [TYPES, "rest-act:plugin/object@0.1.0"],
  bytes: [TYPES, "rest-act:plugin/object@0.1.0"],
  "subject-writer": [TYPES, "rest-act:plugin/object@0.1.0"],
  "byte-writer": [TYPES, "rest-act:plugin/object@0.1.0"],
  identity: [TYPES, "rest-act:plugin/identity@0.1.0"],
  sockets: [TYPES, "wasi:sockets/tcp@0.2.12"],
  http: [TYPES, "rest-act:plugin/request@0.1.0"],
  "http-handler": [TYPES, "rest-act:plugin/request@0.1.0", "rest-act:plugin/response@0.1.0"],
  "api-root": [TYPES, "rest-act:plugin/request@0.1.0"],
};

test("rebuilding each source gives the committed bytes", () => {
  const out = mkdtempSync(join(tmpdir(), "wasm-fixtures-check-"));
  try {
    build(out);
    for (const name of Object.keys(FIXTURES)) {
      assert.ok(
        readFileSync(join(out, `${name}.wasm`)).equals(readFileSync(wasm(name))),
        `${name}.wasm differs`,
      );
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("every fixture is under 4 KiB", () => {
  for (const name of Object.keys(FIXTURES)) {
    assert.ok(statSync(wasm(name)).size < 4096, name);
  }
});

for (const [name, expected] of Object.entries(IMPORTS)) {
  test(`${name} imports exactly its declared interfaces`, () => {
    const r = spawnSync(jco, ["wit", wasm(name)], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const imports = [...r.stdout.matchAll(/^\s*import ([^;]+);/gm)].map((m) => m[1]);
    assert.deepEqual([...imports].sort(), [...expected].sort());
  });
}

test("not-a-component is a valid core module", () => {
  const bytes = readFileSync(wasm("not-a-component"));
  assert.deepEqual([...bytes.subarray(0, 8)], [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  assert.ok(WebAssembly.validate(bytes));
});

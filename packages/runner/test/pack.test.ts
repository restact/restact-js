// The tarball loads only gen/ at runtime; the 1 MB+ vendored component is build input, not payload.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ensureGen, PKG } from "./helpers.ts";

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

// The export map of the workerd driver. The manifest is the contract a
// bundler reads, so each case reads package.json and nothing else.
const manifest = () =>
  JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as {
    private?: boolean;
    files: string[];
    exports: Record<string, Record<string, string>>;
  };
const CHILDREN = ["js", "wr", "cc"] as const;
const WORKERD_KEYS = [
  "./workerd",
  "./workerd/executor",
  ...CHILDREN.map((k) => `./workerd/${k}-child`),
  "./workerd/external",
];

test("exports ./workerd is the front at dist/workerd/index", () => {
  assert.deepEqual(manifest().exports["./workerd"], {
    types: "./dist/workerd/index.d.ts",
    default: "./dist/workerd/index.js",
  });
});

test("exports ./workerd/executor is the executor script entry at dist/workerd/executor-script", () => {
  assert.deepEqual(manifest().exports["./workerd/executor"], {
    types: "./dist/workerd/executor-script.d.ts",
    default: "./dist/workerd/executor-script.js",
  });
});

for (const [key, target] of [
  ["./process/server", "./dist/node/external/index"],
  ["./workerd/external", "./dist/workerd/external"],
] as const) {
  test(`exports ${key} is ${target}, with types and default alone`, () => {
    assert.deepEqual(manifest().exports[key], {
      types: `${target}.d.ts`,
      default: `${target}.js`,
    });
  });
}

for (const kind of CHILDREN) {
  test(`exports ./workerd/${kind}-child is the generated bundle at gen/workerd/${kind}-child`, () => {
    assert.deepEqual(manifest().exports[`./workerd/${kind}-child`], {
      types: `./gen/workerd/${kind}-child.d.ts`,
      default: `./gen/workerd/${kind}-child.js`,
    });
  });
}

// A pattern key would export any future file of its shape without a review, and check-pack.mts cannot read one.
test("the export keys are exactly the five Node and portable ones and the six workerd ones, with no pattern and no source target", () => {
  const { exports } = manifest();
  assert.deepEqual(
    Object.keys(exports).sort(),
    [".", "./node", "./process", "./process/server", "./contract", ...WORKERD_KEYS].sort(),
  );
  for (const [key, conds] of Object.entries(exports)) {
    assert.ok(!key.includes("*"), `${key} is a pattern key`);
    assert.deepEqual(Object.keys(conds).sort(), ["default", "types"], `${key} conditions`);
    for (const target of Object.values(conds))
      assert.ok(
        !/^\.\/(src|test|scripts|vendor)\//.test(target),
        `${key} points at ${target}, which is not shipped`,
      );
  }
});

test("every dist export target has its src module and every gen target exists after ensureGen", () => {
  const gen = ensureGen();
  assert.ok(gen);
  const { exports } = manifest();
  for (const key of WORKERD_KEYS) assert.ok(exports[key], `exports has no ${key}`);
  for (const [key, conds] of Object.entries(exports))
    for (const target of Object.values(conds)) {
      const dist = /^\.\/dist\/(.+)\.(?:d\.ts|js)$/.exec(target);
      if (dist)
        assert.ok(existsSync(join(PKG, "src", `${dist[1]}.ts`)), `${key}: no src/${dist[1]}.ts`);
      else if (target.startsWith("./gen/"))
        assert.ok(existsSync(join(PKG, target)), `${key}: ${target} is missing after ensureGen`);
    }
});

// Publishing is #381's: the subpaths ship with the gate closed in code, not by a flipped manifest.
test("the package stays private and ships the same five files entries", () => {
  const m = manifest();
  assert.equal(m.private, true);
  assert.deepEqual(m.files, [
    "dist",
    "gen",
    "vendor/THIRD-PARTY-LICENSES.txt",
    "vendor/js_runner.json",
    "vendor/wasm-runner.pin.json",
  ]);
});

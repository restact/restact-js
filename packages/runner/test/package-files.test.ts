// The seam a bundled host hits: the Node pool reads its worker and wasm beside its own module, and a bundler that inlines
// the package leaves those files behind. createPool must say so up front instead of failing every call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPackageFiles } from "../src/node/located.ts";

test("the package's own files are found in the source tree", () => {
  assert.doesNotThrow(() => checkPackageFiles());
});

test("a missing file is named, with the bundler cause and the external fix for each bundler", () => {
  const missing = "/nonexistent/x/gen/js_runner.core.wasm";
  assert.throws(
    () => checkPackageFiles([import.meta.filename, missing]),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      const m = e.message;
      assert.ok(m.includes(missing), m);
      assert.match(m, /bundl/i);
      for (const word of ["external", "ssr.external", "serverExternalPackages", "esbuild", "tsup"])
        assert.ok(m.includes(word), `message lacks "${word}": ${m}`);
      return true;
    },
  );
});

test("a present list passes and an empty list has nothing to miss", () => {
  assert.doesNotThrow(() => checkPackageFiles([import.meta.filename]));
  assert.doesNotThrow(() => checkPackageFiles([]));
});

// The seam a bundled host hits: the Node pool reads its worker and wasm beside its own module, and a bundler that inlines
// the package leaves those files behind. A temp layout stands in for the package so each case controls what exists.
// Shape pinned here: `packageFiles(want, base)` and `checkPackageFiles(want?, base?)`, where base is a file: URL string.
// For `checkPackageFiles` an omitted base means the module's own URL, and `null` means the location is unknown (what a
// CJS bundle sees).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { pathToFileURL } from "node:url";
import { checkPackageFiles, packageFiles } from "../src/node/located.ts";

let tmp = "";
let located = "";
let worker = "";
let wasm = "";
let base = "";

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "restact-located-"));
  located = join(tmp, "dist", "node", "located.js");
  worker = join(tmp, "dist", "node", "worker.js");
  wasm = join(tmp, "gen", "js_runner.core.wasm");
  base = pathToFileURL(located).href;
});
after(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => {
  mkdirSync(join(tmp, "dist", "node"), { recursive: true });
  mkdirSync(join(tmp, "gen"), { recursive: true });
  for (const f of [located, worker, wasm]) writeFileSync(f, "");
});

const both = { worker: true, wasm: true };

// Every refusal names the cause and the fix for each bundler.
function named(...paths: string[]) {
  return (e: unknown) => {
    assert.ok(e instanceof Error && !(e instanceof TypeError), String(e));
    const m = e.message;
    assert.match(m, /bundl/i);
    for (const p of paths) assert.ok(m.includes(p), `message lacks "${p}": ${m}`);
    for (const word of ["esbuild", "tsup", "external", "ssr.external", "serverExternalPackages"])
      assert.ok(m.includes(word), `message lacks "${word}": ${m}`);
    return true;
  };
}

test("packageFiles lists the worker and the wasm, or either alone", () => {
  assert.deepEqual(packageFiles(both, base).sort(), [wasm, worker].sort());
  assert.deepEqual(packageFiles({ worker: false, wasm: true }, base), [wasm]);
  assert.deepEqual(packageFiles({ worker: true, wasm: false }, base), [worker]);
});

test("packageFiles asks for worker.ts when the module is a .ts file", () => {
  const ts = pathToFileURL(join(tmp, "src", "node", "located.ts")).href;
  assert.deepEqual(packageFiles({ worker: true, wasm: false }, ts), [
    join(tmp, "src", "node", "worker.ts"),
  ]);
});

test("a complete layout passes", () => {
  assert.doesNotThrow(() => checkPackageFiles(both, base));
});

test("a missing wasm is named", () => {
  rmSync(wasm);
  assert.throws(() => checkPackageFiles(both, base), named(wasm));
});

test("a missing wasm is not checked when the caller supplies its own source", () => {
  rmSync(wasm);
  assert.doesNotThrow(() => checkPackageFiles({ worker: true, wasm: false }, base));
});

test("a missing worker is named", () => {
  rmSync(worker);
  assert.throws(() => checkPackageFiles(both, base), named(worker));
});

test("a missing worker is not checked when only the wasm is wanted (createRunner)", () => {
  rmSync(worker);
  assert.doesNotThrow(() => checkPackageFiles({ worker: false, wasm: true }, base));
});

test("an unknown location (a CJS bundle) gets the named error, not a TypeError", () => {
  assert.throws(() => checkPackageFiles(both, null), named());
  assert.throws(() => checkPackageFiles({ worker: false, wasm: true }, null), named());
});

test("a module that is not located.ts or located.js is an inlined one, even beside a worker.js", () => {
  const bundle = join(tmp, "dist", "node", "server.mjs");
  writeFileSync(bundle, "");
  assert.throws(
    () => checkPackageFiles({ worker: true, wasm: false }, pathToFileURL(bundle).href),
    named("server.mjs"),
  );
});

// The basename rule reads the URL's pathname, so a query or hash on a real module URL is not a bundle.
test("a module URL with a query or a hash passes when the files are present", () => {
  assert.doesNotThrow(() => checkPackageFiles(both, `${base}?x=1`));
  assert.doesNotThrow(() => checkPackageFiles(both, `${base}#h`));
});

// fileURLToPath throws a TypeError on a non-file: URL; the refusal must stay the named bundler error.
test("a non-file: module URL gets the named error and names the URL", () => {
  const app = "https://example.test/app.js";
  assert.throws(() => checkPackageFiles(both, app), named(app));
});

test("a non-file: URL with the located.js basename gets the named error, not a TypeError", () => {
  assert.throws(
    () => checkPackageFiles(both, "https://example.test/dist/node/located.js"),
    named(),
  );
});

test("the real package passes with the defaults, from the source tree", () => {
  assert.doesNotThrow(() => checkPackageFiles());
  assert.doesNotThrow(() => checkPackageFiles({ worker: true, wasm: false }));
  assert.doesNotThrow(() => checkPackageFiles({ worker: false, wasm: true }));
});

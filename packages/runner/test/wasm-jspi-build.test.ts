// #314 W3c (ADR 0026 section 6, ADR 0002, W3b decisions section 3, section 6 "W3c" item 1): a second JSPI transpile, of the
// pinned vendor/wasm-runner/wasm_runner.wasm, in gen/wasm_runner_jspi/ with its own entries in gen/integrity.js:
//   wasmRunnerJspi      every module the build needs, keyed gen-relative like the other maps: the sync build's core
//                       modules under their own names (gen/ has one copy, #334) and wasm_runner_jspi/<module>.wasm for the rest
//   wasmRunnerJspiGlue  sha256 of gen/wasm_runner_jspi/wasm_runner_jspi.js
// Its async imports are every rest-act:plugin/ function the sync glue names plus restactd:wasm-runner/fuel's compose; invoke is
// the async export. The cores are the pinned ones: jco takes them from the component, so their hashes equal the sync build's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { jspiCoreFile } from "../src/coreNames.ts";
import { pluginFunctions } from "../src/plugin.ts";
import { jcoCli, PKG, pristineGen } from "./helpers.ts";

const DIR = "wasm_runner_jspi";
const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
const wasmFiles = (d: string) =>
  existsSync(d)
    ? readdirSync(d)
        .filter((f) => f.endsWith(".wasm"))
        .sort()
    : [];
async function integrityOf(out: string) {
  const src = readFileSync(join(out, "integrity.js"), "utf8");
  return (await import(
    `data:text/javascript;base64,${Buffer.from(src).toString("base64")}`
  )) as Record<string, unknown>;
}

test("the transpile emits a JSPI build of the wasm runner under gen/wasm_runner_jspi/, beside the unchanged sync build", () => {
  const out = pristineGen().gen;
  assert.ok(existsSync(join(out, DIR, `${DIR}.js`)), "no JSPI glue for the wasm runner");
  assert.ok(existsSync(join(out, DIR, `${DIR}.d.ts`)), "no typings for the JSPI glue");
  assert.ok(wasmFiles(join(out, DIR)).length > 0, "jco emitted no conditional-host-import modules");
  assert.ok(existsSync(join(out, "wasm_runner", "wasm_runner.js")), "the sync build must stay");
  assert.ok(
    existsSync(join(out, "wasm_compiler", "wasm_compiler.js")),
    "the compiler's sync build must stay",
  );
  // A copy of the sync glue would pass every check above: the JSPI one differs and suspends imports.
  assert.notEqual(
    sha(join(out, DIR, `${DIR}.js`)),
    sha(join(out, "wasm_runner", "wasm_runner.js")),
  );
  assert.match(readFileSync(join(out, DIR, `${DIR}.js`), "utf8"), /WebAssembly\.Suspending/);
});

test("gen/integrity.js lists every module the wasm runner's JSPI build needs under the name its file has, and the glue hash", async () => {
  const out = pristineGen().gen;
  const m = await integrityOf(out);
  const map = m.wasmRunnerJspi as Record<string, string> | undefined;
  const names = wasmFiles(join(out, DIR));
  assert.ok(map, "integrity.js has no wasmRunnerJspi");
  assert.ok(
    names.every((n) => n.includes("conditional-host-import")),
    `gen/${DIR}/ holds a copy of a core module: ${names.join(", ")}`,
  );
  assert.deepEqual(
    Object.keys(map).sort(),
    [...Object.keys(m.wasmRunner as object), ...names.map((n) => `${DIR}/${n}`)].sort(),
  );
  for (const [n, h] of Object.entries(map)) assert.equal(h, sha(join(out, n)), n);
  assert.equal(m.wasmRunnerJspiGlue, sha(join(out, DIR, `${DIR}.js`)));
  assert.match(String(m.wasmRunnerJspiGlue), /^[0-9a-f]{64}$/);
  // The sync maps stay as they were, so the in-process driver's check never passes JSPI modules.
  assert.ok(
    Object.keys(m.wasmRunner as object).every((k) => k.startsWith("wasm_runner/wasm_runner.")),
  );
  assert.ok(Object.keys(m.wasmRunner as object).every((k) => !k.includes("jspi")));
  assert.notDeepEqual(Object.keys(m.wasmRunnerJspi as object), Object.keys(m.wasmRunner as object));
});

test("the JSPI map gives each shared core of the wasm runner the hash the sync map gives it", async () => {
  const out = pristineGen().gen;
  const m = await integrityOf(out);
  const jspi = (m.wasmRunnerJspi ?? {}) as Record<string, string>;
  const sync = m.wasmRunner as Record<string, string>;
  assert.equal(Object.keys(sync).length, 3);
  for (const [k, h] of Object.entries(sync)) assert.equal(jspi[k], h, k);
});

// The names in a glue as the WIT has them: jco writes a reserved word as _delete and a name two interfaces share as query$1.
const glueNames = (glue: string) =>
  [...glue.matchAll(/fnName = ["']([^"']+)["']/g)].map((m) =>
    (m[1] as string).replace(/#_/, "#").replace(/\$\d+$/, ""),
  );

// The generator reads the import names out of the glue with a pattern. This compares what the pattern finds with
// pluginFunctions, which the dispatch test pins to the typings, so a name jco writes in another form fails here.
test("the names read from the sync glue are the plugin functions, for both runners", () => {
  const out = pristineGen().gen;
  const all = Object.entries(pluginFunctions).flatMap(([i, fns]) => fns.map((f) => `${i}#${f}`));
  const without = (...skip: string[]) =>
    [...all.filter((n) => !skip.includes(n)), "host#log"].sort();
  const named = (...p: string[]) => {
    const glue = readFileSync(join(out, ...p), "utf8");
    const names = glueNames(glue);
    const plugin = names.filter((n) => n.startsWith("rest-act:plugin/"));
    return [
      ...new Set(plugin.map((n) => n.replace(/^rest-act:plugin\/([^@]+)@[^#]+/, "$1"))),
    ].sort();
  };
  assert.deepEqual(named("js_runner.js"), without("object#setBytes", "object#setBytesAt"));
  assert.deepEqual(
    named("wasm_runner", "wasm_runner.js"),
    without("compose#invoke", "compose#invokeLimited"),
  );
});

// The oracle: the spec's own sentence, computed here from the sync glue and run through jco, must give the shipped bytes. This
// pins "exactly the plugin functions and the two fuel compose functions" without reading the generator's command line.
test("the JSPI build's async imports are exactly the plugin functions and the two fuel compose functions the sync glue names", async (t) => {
  const out = pristineGen().gen;
  assert.ok(existsSync(join(out, DIR, `${DIR}.js`)), "no JSPI glue for the wasm runner");
  const sync = readFileSync(join(out, "wasm_runner", "wasm_runner.js"), "utf8");
  const named = [...new Set(glueNames(sync))];
  const plugin = named.filter((n) => n.startsWith("rest-act:plugin/"));
  // jco matches the WIT name (kebab-case); the glue's fnName is camelCase.
  const wit = (n: string) =>
    n.replace(/#(.+)$/, (_, f: string) => `#${f.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  const fuel = ["compose", "composeLimited"].map((f) => `restactd:wasm-runner/fuel@0.1.0#${f}`);
  for (const f of fuel) assert.ok(named.includes(f), `${f} is not named in the sync glue`);
  const asyncImports = [...plugin, ...fuel].map(wit).sort();
  // The controls: the list is the size the pinned component gives, and settle is not in it.
  assert.ok(plugin.length >= 30, `the sync glue names only ${plugin.length} plugin functions`);
  assert.ok(
    named.includes("restactd:wasm-runner/fuel@0.1.0#settle"),
    "settle is not named in the sync glue",
  );
  assert.ok(!asyncImports.some((n) => n.includes("#settle")));
  const tmp = mkdtempSync(join(tmpdir(), "wr-jspi-oracle-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const r = spawnSync(
    process.execPath,
    [
      jcoCli(),
      "transpile",
      join(PKG, "vendor", "wasm-runner", "wasm_runner.wasm"),
      "-o",
      tmp,
      "--instantiation",
      "async",
      "--no-nodejs-compat",
      "--name",
      DIR,
      "--async-mode",
      "jspi",
      "--async-imports",
      ...asyncImports,
      "--async-exports",
      "invoke",
    ],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  const shipped = join(out, DIR);
  assert.deepEqual(
    wasmFiles(shipped),
    wasmFiles(tmp).filter((n) => n.includes("conditional-host-import")),
  );
  // The shipped glue is jco's after the generator's one rewrite (scripts/glue.ts).
  const { leanGlue } = (await import("../scripts/glue.ts")) as {
    leanGlue(glue: string, build: object): string;
  };
  const module = (n: number) => new Uint8Array(readFileSync(join(tmp, `${DIR}.core${n}.wasm`)));
  const lean = leanGlue(readFileSync(join(tmp, `${DIR}.js`), "utf8"), {
    name: DIR,
    jspi: true,
    shim: module(2),
    fixup: module(3),
  });
  // By hash: a failed text comparison would print the whole glue.
  assert.equal(
    sha(join(shipped, `${DIR}.js`)),
    createHash("sha256").update(lean).digest("hex"),
    "the glue is not the one the exact async list gives",
  );
  // jco's own copy of each core is the file the build shares with the sync one.
  for (const n of wasmFiles(tmp))
    assert.equal(sha(join(out, jspiCoreFile(DIR, n))), sha(join(tmp, n)), n);
  // A name jco does not match is left synchronous without an error, so count the suspending imports in the glue itself.
  const suspending = (
    readFileSync(join(shipped, `${DIR}.js`), "utf8").match(/\.manuallyAsync = true;/g) ?? []
  ).length;
  assert.equal(suspending, asyncImports.length, "a listed import is not suspending in the glue");
});

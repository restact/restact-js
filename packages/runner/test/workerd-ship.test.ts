// #314 W3b (ADR 0026 section 1, W3b decisions sections 1 and 2): the js child ships as source strings. These cases pin the
// import graph of the child entry, the generated bundle gen/workerd/js-child.js, and that each module is the stripped
// text of its src file. Red until the move, the generator and the scanner in scripts/scan.ts exist.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ensureGen, PKG } from "./helpers.ts";
import {
  type Bundle,
  closure,
  loadBundle,
  loadIntegrity,
  loadScan,
  resolveIn,
  sha256,
  stripped,
} from "./workerd-ship-helpers.ts";

const ENTRIES = ["src/workerd/entry.ts", "src/workerd/child.ts"];
const MUST_REACH = [
  "src/workerd/entry.ts",
  "src/workerd/child.ts",
  "src/call.ts",
  "src/plugin.ts",
  "src/frame.ts",
  "src/stubs.ts",
  "src/wasmFrame.ts",
  "src/signal.ts",
  "gen/integrity.js",
];
// Pure dead weight for the child: the in-process driver, the glues it never runs, and the other side of the executor.
const MUST_NOT_REACH = [
  "src/load.ts",
  "src/runner.ts",
  "src/wasm.ts",
  "src/index.ts",
  "src/dispatch.ts",
  "src/events.ts",
  "src/scheduler.ts",
  "src/workerd/executor.ts",
  "src/workerd/code.ts",
  "gen/js_runner.js",
];
const MUST_NOT_PREFIX = ["src/node/", "src/contract/", "gen/wasm_compiler/", "gen/wasm_runner/"];
const GLUE = "gen/js_runner_jspi/js_runner_jspi.js";

test("the child entry's closure holds the files it runs and none of the dead weight", async () => {
  ensureGen();
  const scan = await loadScan();
  const { files, unresolved } = closure(scan, ENTRIES);
  assert.deepEqual(unresolved, [], "a relative specifier points at a file that does not exist");
  const have = [...files.keys()];
  // The control: a closure that reaches none of these would pass every refusal below by being empty.
  for (const f of MUST_REACH)
    assert.ok(have.includes(f), `${f} is not reached; have ${have.join(", ")}`);
  for (const f of MUST_NOT_REACH)
    assert.ok(!have.includes(f), `${f} is in the child's closure and would ship dead`);
  for (const p of MUST_NOT_PREFIX)
    assert.deepEqual(
      have.filter((f) => f.startsWith(p)),
      [],
      `the child's closure reaches ${p}`,
    );
});

test("nothing in the child's closure imports node: or cloudflare:, a bare module or import()", async () => {
  ensureGen();
  const scan = await loadScan();
  const { files } = closure(scan, ENTRIES);
  assert.ok(files.size >= MUST_REACH.length, "the closure is empty, so this would pass vacuously");
  const bad: string[] = [];
  for (const [f, { specs, code }] of files) {
    for (const s of specs) if (!s.startsWith(".")) bad.push(`${f} imports ${s}`);
    if (/\bimport\s*\(/.test(code)) bad.push(`${f} calls import()`);
  }
  assert.deepEqual(bad, []);
});

test("the bundle exports mainModule, compatibilityDate, modules and cores in the agreed shapes", async () => {
  ensureGen();
  const b = await loadBundle();
  assert.equal(typeof b.mainModule, "string");
  assert.match(b.mainModule, /\.js$/);
  assert.equal(b.compatibilityDate, "2026-10-01");
  assert.ok(Object.keys(b.modules).length > 0);
  for (const [k, v] of Object.entries(b.modules)) {
    assert.match(k, /\.js$/, `module name ${k} is not a .js name`);
    assert.equal(typeof v, "string", `module ${k} is not a plain string`);
  }
  assert.ok(Object.keys(b.cores).length > 0);
  for (const [k, v] of Object.entries(b.cores)) {
    assert.match(k, /\.wasm$/);
    assert.match(v, /^[A-Za-z0-9+/]+={0,2}$/, `core ${k} is not base64`);
  }
});

test("the bundle's module set is the main module, the closure of the entry and the JSPI glue", async () => {
  ensureGen();
  const b = await loadBundle();
  const scan = await loadScan();
  const { files } = closure(scan, ENTRIES);
  const want = new Set([
    b.mainModule,
    GLUE,
    ...[...files.keys()].map((f) => f.replace(/\.ts$/, ".js")),
  ]);
  assert.deepEqual(new Set(Object.keys(b.modules)), want);
  assert.ok(b.mainModule in b.modules, "mainModule is not one of the modules");
});

test("every relative specifier resolves to a module or core; none names a .ts file", async () => {
  ensureGen();
  const b = await loadBundle();
  const scan = await loadScan();
  const known = new Set([...Object.keys(b.modules), ...Object.keys(b.cores)]);
  const dangling: string[] = [];
  for (const [name, text] of Object.entries(b.modules)) {
    for (const spec of scan(text).specs) {
      if (!spec.startsWith(".")) continue;
      if (spec.endsWith(".ts")) dangling.push(`${name} imports ${spec}, a .ts name`);
      else if (!known.has(resolveIn(name, spec)))
        dangling.push(`${name} imports ${spec}, no such key`);
    }
  }
  assert.deepEqual(dangling, []);
});

test("cloudflare:workers is the only bare specifier, only in the main module, which declares class Runner", async () => {
  ensureGen();
  const b = await loadBundle();
  const scan = await loadScan();
  const bare: string[] = [];
  for (const [name, text] of Object.entries(b.modules))
    for (const spec of scan(text).specs)
      if (!spec.startsWith(".")) bare.push(`${name === b.mainModule ? "main" : name}: ${spec}`);
  assert.deepEqual(bare, ["main: cloudflare:workers"]);
  assert.match(scan(b.modules[b.mainModule] as string).code, /\bclass\s+Runner\b/);
  assert.match(scan(b.modules[b.mainModule] as string).code, /\bextends\b/);
});

test("the cores are the JSPI cores under gen/, base64 of the bytes the integrity map hashes, and the glue hashes to jspiRunnerGlue", async () => {
  ensureGen();
  const b = await loadBundle();
  const i = await loadIntegrity();
  assert.deepEqual(
    Object.keys(b.cores).sort(),
    Object.keys(i.jspiRunner)
      .map((k) => `gen/${k}`)
      .sort(),
  );
  for (const [key, b64] of Object.entries(b.cores))
    assert.equal(
      sha256(Buffer.from(b64, "base64")),
      i.jspiRunner[key.slice("gen/".length)],
      `core ${key} does not decode to the pinned bytes`,
    );
  assert.equal(sha256(b.modules[GLUE] as string), i.jspiRunnerGlue);
});

test("the shipped integrity module holds the JSPI core hashes the child checks itself against", async () => {
  ensureGen();
  const b = await loadBundle();
  const i = await loadIntegrity();
  const text = b.modules["gen/integrity.js"];
  assert.equal(typeof text, "string");
  // A data: URL import: the module has no imports of its own, and package.json of a temp dir cannot change how it loads.
  const shipped = (await import(
    `data:text/javascript;base64,${Buffer.from(text as string).toString("base64")}`
  )) as { jspiRunner?: Record<string, string> };
  assert.deepEqual(shipped.jspiRunner, i.jspiRunner);
});

test("integrity.js records jsChild, childBuild and generator", async () => {
  ensureGen();
  const i = await loadIntegrity();
  assert.match(String(i.jsChild), /^[0-9a-f]{64}$/, "jsChild");
  assert.match(
    String(i.childBuild),
    /^[0-9a-f]{16}$/,
    "childBuild is the first 16 hex characters of a SHA-256",
  );
  assert.match(String(i.generator), /^[0-9a-f]{64}$/, "generator");
  assert.notEqual(
    i.childBuild,
    (i.jsChild as string).slice(0, 16),
    "childBuild is a hash over the child digests, not jsChild cut",
  );
});

// The oracle for one src file: Node's own stripper, with each relative .ts specifier renamed to .js as the loader needs.
const rewritten = (file: string) =>
  stripped(file).replace(/(\bfrom\s*)(["'])(\.{1,2}\/[^"']*?)\.ts\2/g, "$1$2$3.js$2");

test("each src module in the bundle is the stripped, specifier-rewritten text of its file", async () => {
  ensureGen();
  const b: Bundle = await loadBundle();
  const names = Object.keys(b.modules).filter((n) => n.startsWith("src/"));
  assert.ok(names.length >= 8, `only ${names.length} src modules in the bundle`);
  for (const name of names)
    assert.equal(
      b.modules[name],
      rewritten(join(PKG, name.replace(/\.js$/, ".ts"))),
      `${name} is not the stripped text of its source`,
    );
  // The glue is JS already: it ships byte for byte.
  assert.equal(
    b.modules[GLUE],
    readFileSync(join(PKG, "gen", "js_runner_jspi", "js_runner_jspi.js"), "utf8"),
  );
});

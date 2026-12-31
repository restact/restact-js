// ADR 0026 sections 2 and 8 (#364): the executor script bundles executor.ts and code.ts and nothing else of the
// package. A leak of load.ts, runner.ts, wasm.ts, dispatch.ts or any generated glue into that closure would ship about
// 1.6 MB of runner into the script that holds LOADER, and a node: or cloudflare: import would break it on workerd or
// in a fake. No wasm runs here, so every case runs on Node 22 too.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { compileModules, RunnerIntegrityError as FromLoad } from "../src/load.ts";
import { ensureGen } from "./helpers.ts";
import { closure, loadBundle, loadChildCode, loadScan } from "./workerd-ship-helpers.ts";

// durable.ts and retire.ts join the executor script: the Durable Object wrapper and the L1 retire hook.
// executor-script.ts is the exported entry: the closure of the `./workerd/executor` subpath.
const ENTRIES = [
  "src/workerd/executor-script.ts",
  "src/workerd/executor.ts",
  "src/workerd/code.ts",
  "src/workerd/durable.ts",
  "src/workerd/retire.ts",
];
const WITHIN = [
  "src/workerd/executor-script.ts",
  "src/workerd/executor.ts",
  "src/workerd/code.ts",
  "src/workerd/digest.ts",
  "src/workerd/durable.ts",
  "src/workerd/killrate.ts",
  "src/workerd/diagnostics.ts", // the executor's fixed-vocabulary end reasons (ADR 0026 section 9)
  "src/workerd/retire.ts",
  "src/workerd/wireVersion.ts",
  "src/integrityError.ts",
  "src/own.ts", // import-free object checks shared by diagnostics and digest
  "gen/integrity.js",
];

test("the executor closure holds no runner, loader, dispatch, glue, node: or cloudflare: import", async () => {
  ensureGen();
  const scan = await loadScan();
  const { files, unresolved } = closure(scan, ENTRIES);
  assert.deepEqual(unresolved, [], "a relative import does not resolve");
  // The crawl reached past the entries, so an empty walk cannot pass this case.
  assert.ok(
    files.has("src/workerd/code.ts") && files.has("gen/integrity.js"),
    [...files.keys()].join(", "),
  );
  const bad: string[] = [];
  for (const [file, { specs }] of files)
    for (const s of specs) {
      const base = s.slice(s.lastIndexOf("/") + 1);
      if (/^(node|cloudflare):/.test(s)) bad.push(`${file} imports ${s}`);
      else if (!s.startsWith(".")) bad.push(`${file} imports the package ${s}`);
      else if (["load.ts", "runner.ts", "wasm.ts", "dispatch.ts"].includes(base))
        bad.push(`${file} imports ${s}`);
    }
  for (const file of files.keys())
    if (/^gen\/(?!integrity\.js$)/.test(file))
      bad.push(`${file} is generated glue or a core in the closure`);
  assert.deepEqual(bad, []);
  // The whole closure, so a new file in it is a decision a reviewer sees here.
  assert.deepEqual([...files.keys()].sort(), [...WITHIN].sort());
});

// The class moves to a leaf so code.ts can throw it without pulling load.ts; load.ts re-exports it, so one class serves
// both throw sites and the package's public export stays the same identity.
test("RunnerIntegrityError is one class from src/integrityError.ts, thrown by load.ts and by code.ts", async () => {
  const spec = "../src/integrityError.ts";
  const leaf = (await import(spec).catch(() => undefined)) as
    | { RunnerIntegrityError?: new (m?: string) => Error }
    | undefined;
  assert.equal(
    typeof leaf?.RunnerIntegrityError,
    "function",
    "src/integrityError.ts must export RunnerIntegrityError",
  );
  const Leaf = leaf?.RunnerIntegrityError as new (m?: string) => Error;
  assert.equal(FromLoad, Leaf, "load.ts exports another class than the leaf");

  // Path one: load.ts refuses a core whose bytes miss the shipped hashes.
  const gen = ensureGen();
  const name = readdirSync(gen)
    .filter((f) => f.startsWith("js_runner") && f.endsWith(".wasm"))
    .sort()[0] as string;
  const viaLoad = await compileModules(
    { bytes: async () => new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]) },
    {
      [name]: "0".repeat(64),
    },
  ).then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.ok(viaLoad instanceof Leaf, `load.ts threw ${String(viaLoad)}`);

  // Path two: code.ts refuses a bundle that differs from gen/integrity.js.
  const [bundle, childCode] = await Promise.all([loadBundle(), loadChildCode()]);
  const edited = { ...bundle, compatibilityDate: "2099-01-01" };
  const viaCode = await childCode({ js: edited })
    .code("js")()
    .then(
      () => undefined,
      (e: unknown) => e,
    );
  assert.ok(viaCode instanceof Leaf, `code.ts threw ${String(viaCode)}`);
  assert.equal((viaCode as Error).name, "RunnerIntegrityError");
});

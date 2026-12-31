// #621, change A: childCode decodes each core without building a list of its characters. A Durable Object isolate is
// limited to 128 MB, and memory resets are the suspected (not confirmed) reason hosted executors rejected runs.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { RunnerIntegrityError } from "../src/load.ts";
import { ensureGen, PKG } from "./helpers.ts";
import { loadKindBundle } from "./workerd-kinds-helpers.ts";
import { cloneBundle, loadBundle, loadChildCode } from "./workerd-ship-helpers.ts";

const KINDS = ["js", "wr", "cc"] as const;
// Measured on the shipped bundles, Node 22.23.4 and 24.24.0, smallest old-generation limit at which verify() passed:
// a list per core needs 104 to 112 MB; an index loop into a preallocated array needs at most 40 MB.
const OLD_GENERATION_MB = 80;

test("verify() of the shipped js, wr and cc bundles fits in a small heap", {
  timeout: 120_000,
}, async () => {
  ensureGen();
  const url = (...p: string[]) => pathToFileURL(join(PKG, ...p)).href;
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     (async () => {
       const { childCode } = await import(workerData.code);
       const bundles = {};
       for (const [kind, file] of workerData.bundles) bundles[kind] = { ...(await import(file)) };
       parentPort.postMessage("loaded");
       const { heap_size_limit } = require("node:v8").getHeapStatistics();
       parentPort.postMessage({ heapSizeLimit: heap_size_limit });
       const code = childCode(bundles);
       await Promise.all(workerData.bundles.map(([kind]) => code.verify(kind)));
       parentPort.postMessage("verified");
     })();`,
    {
      eval: true,
      // The limit is the worker's own: running out ends the worker, not this process.
      resourceLimits: { maxOldGenerationSizeMb: OLD_GENERATION_MB },
      workerData: {
        code: url("src", "workerd", "code.ts"),
        bundles: KINDS.map((k) => [k, url("gen", "workerd", `${k}-child.js`)]),
      },
    },
  );
  assert.equal(worker.resourceLimits?.maxOldGenerationSizeMb, OLD_GENERATION_MB);
  const seen: unknown[] = [];
  worker.on("message", (m) => seen.push(m));
  worker.on("error", (e: Error & { code?: string }) => seen.push(e.code ?? e.message));
  await new Promise((done) => worker.on("exit", done));
  // NODE_OPTIONS=--max-old-space-size overrides resourceLimits, so the limit the worker really has is checked too.
  const [loaded, limit, ...after] = seen as [unknown, { heapSizeLimit?: number }?, ...unknown[]];
  const bytes = limit?.heapSizeLimit ?? Number.NaN;
  assert.ok(bytes < 512 * 1024 * 1024, `the worker's heap limit is ${bytes} bytes`);
  // "loaded" first: whatever follows it is verify()'s doing, not the import of the bundles.
  assert.deepEqual([loaded, ...after], ["loaded", "verified"]);
});

const shipped = async () => ({
  js: await loadBundle(),
  wr: await loadKindBundle("wr"),
  cc: await loadKindBundle("cc"),
});

test("guard: every decoded core is byte for byte its base64, with all of 0 to 255 present", async () => {
  ensureGen();
  const [bundles, childCode] = await Promise.all([shipped(), loadChildCode()]);
  const values = new Set<number>();
  for (const kind of KINDS) {
    const bundle = bundles[kind];
    const code = await childCode({ [kind]: bundle }).code(kind)();
    const names = Object.keys(bundle.cores);
    assert.ok(names.length > 0, `${kind} ships no core`);
    for (const name of names) {
      const { wasm } = code.modules[name] as { wasm: Uint8Array };
      const want = Buffer.from(bundle.cores[name] as string, "base64");
      assert.ok(want.equals(wasm), `${kind} ${name} was decoded to other bytes`);
      for (const b of wasm) values.add(b);
    }
  }
  assert.equal(values.size, 256, "the shipped cores no longer exercise every byte value");
});

test("guard: a core that is not base64 is refused with the fixed RunnerIntegrityError", async () => {
  ensureGen();
  const [bundle, childCode] = await Promise.all([loadBundle(), loadChildCode()]);
  const name = Object.keys(bundle.cores)[0] as string;
  const good = bundle.cores[name] as string;
  // A lenient decoder skips "!" or "*" and hands back the recorded bytes, so these would pass its hash check.
  const bad: [string, string][] = [
    ["a ! inside", `${good.slice(0, 100)}!${good.slice(100)}`],
    ["a trailing *", `${good}*`],
    ["a character outside Latin-1", `${good.slice(0, 100)}€${good.slice(101)}`],
  ];
  for (const [what, text] of bad) {
    const m = cloneBundle(bundle);
    m.cores[name] = text;
    await assert.rejects(
      childCode({ js: m }).verify("js"),
      (e: unknown) => {
        assert.ok(e instanceof RunnerIntegrityError, `${what}: ${String(e)}`);
        assert.equal(e.message, "the child bundle does not match gen/integrity.js", what);
        return true;
      },
      what,
    );
  }
});

// W5c (ADR 0026 sections 2 and 8; W5 decisions sections 0 and 1, #314): the front is loaded by a worker script that holds
// no executor authority, and it must not carry the runner. A leak of load.ts, runner.ts or wasm.ts into its closure
// ships about 1.6 MB of glue into the front's bundle, and a node: or cloudflare: import breaks it on workerd.
// dispatch.ts is the one module the front shares with the Node scheduler. PR #407 merged without its leaf imports, so
// W5c switches its two imports to src/call.ts and src/wasmCodes.ts. No wasm runs here, so every case runs on Node 22.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { PKG } from "./helpers.ts";
import { closure, loadScan, stripped } from "./workerd-ship-helpers.ts";

const ENTRY = "src/workerd/index.ts";
const base = (s: string) => s.slice(s.lastIndexOf("/") + 1);

test("dispatch.ts takes isU8 and RUNNER_CODES from call.ts and WASM_CODES from wasmCodes.ts", async () => {
  const scan = await loadScan();
  const { specs } = scan(stripped(join(PKG, "src", "dispatch.ts")));
  const bad = specs.filter((s) => ["runner.ts", "wasm.ts", "load.ts"].includes(base(s)));
  assert.deepEqual(bad, [], "dispatch.ts imports the runner's glue through these");
  assert.ok(specs.includes("./call.ts"), "dispatch.ts imports no ./call.ts: " + specs.join(", "));
  assert.ok(
    specs.includes("./wasmCodes.ts"),
    "dispatch.ts imports no ./wasmCodes.ts: " + specs.join(", "),
  );
});

test("the dispatch.ts closure holds no runner, loader, wasm.ts, glue, node: or cloudflare: import", async () => {
  const scan = await loadScan();
  const { files, unresolved } = closure(scan, ["src/dispatch.ts"]);
  assert.deepEqual(unresolved, []);
  assert.ok(
    files.has("src/call.ts") && files.has("src/wasmCodes.ts"),
    [...files.keys()].join(", "),
  );
  const bad: string[] = [];
  for (const [file, { specs }] of files)
    for (const s of specs) {
      if (/^(node|cloudflare):/.test(s)) bad.push(file + " imports " + s);
      else if (["load.ts", "runner.ts", "wasm.ts"].includes(base(s)))
        bad.push(file + " imports " + s);
    }
  assert.deepEqual(bad, []);
});

test("the front closure holds no load.ts, runner.ts, wasm.ts, glue, bundle, executor value, node: or cloudflare: import", async () => {
  const scan = await loadScan();
  const { files, unresolved } = closure(scan, [ENTRY]);
  assert.deepEqual(unresolved, [], "src/workerd/index.ts and its relative imports must exist");
  // The crawl reached past the entry, so an empty walk cannot pass this case.
  assert.ok(
    files.has("src/workerd/bridge.ts"),
    "the front does not use the bridge: " + [...files.keys()].join(", "),
  );
  assert.ok(files.has("src/dispatch.ts"), "the front does not use dispatch.ts");
  const bad: string[] = [];
  for (const [file, { specs }] of files)
    for (const s of specs) {
      if (/^(node|cloudflare):/.test(s)) bad.push(file + " imports " + s);
      else if (!s.startsWith(".")) bad.push(file + " imports the package " + s);
      else if (["load.ts", "runner.ts", "wasm.ts"].includes(base(s)))
        bad.push(file + " imports " + s);
      // A value import of the executor would pull the Durable Object's logic into the front; a type import is erased.
      else if (base(s) === "executor.ts") bad.push(file + " imports the executor as a value: " + s);
    }
  for (const file of files.keys())
    if (/^gen\/(?!integrity\.js$)/.test(file))
      bad.push(file + " is generated glue or a bundle in the closure");
  assert.deepEqual(bad, []);
});

test("the driver does not pull in the budget Durable Object implementation", async () => {
  const scan = await loadScan();
  const { files, unresolved } = closure(scan, ["src/workerd/front.ts"]);
  assert.deepEqual(unresolved, []);
  assert.ok(files.has("src/workerd/budget.ts"));
  assert.ok(!files.has("src/workerd/budget-object.ts"));
});

test("the front closure holds the front's own files and nothing unexpected", async () => {
  const scan = await loadScan();
  const { files, unresolved } = closure(scan, [ENTRY]);
  assert.deepEqual(unresolved, [], "src/workerd/index.ts and its relative imports must exist");
  // A new file in the closure is a decision a reviewer sees here. Test-engineer's list from the decisions' file list.
  const allowed = new Set([
    "src/workerd/index.ts",
    "src/workerd/front.ts",
    "src/workerd/probe.ts",
    "src/workerd/slots.ts",
    "src/workerd/wireVersion.ts",
    "src/workerd/bridge.ts",
    "src/workerd/pollk.ts",
    "src/workerd/digest.ts",
    "src/workerd/wire.ts",
    "src/workerd/budget-name.ts",
    "src/workerd/budget-object.ts", // exported from the entry as defineBudget
    "src/workerd/budget.ts", // the front's lease ledger (ADR 0026 section 10)
    "src/workerd/quota.ts",
    "src/workerd/diagnostics.ts", // the scrubbed end reasons a test run reads (ADR 0026 section 9)
    "src/frameHost.ts", // the transport-neutral frame host bridge.ts wraps (ADR 0042 X2a)
    "src/own.ts", // the own-property read frameHost.ts and bridge.ts use (#681)
    "src/dispatch.ts",
    "src/call.ts",
    "src/wasmCodes.ts",
    "src/wasmFrame.ts",
    "src/frame.ts",
    "src/stubs.ts",
    "src/wit.ts",
    "src/events.ts",
    "src/signal.ts",
    "src/integrityError.ts",
    "gen/integrity.js",
  ]);
  const extra = [...files.keys()].filter((f) => !allowed.has(f));
  assert.deepEqual(extra, [], "files in the front's closure beyond the expected set");
});

test("call.ts holds frameFailure and checkCallOptions, and runner.ts re-exports the same functions", async () => {
  const call = (await import("../src/call.ts")) as Record<string, unknown>;
  const runner = (await import("../src/runner.ts")) as Record<string, unknown>;
  for (const name of ["frameFailure", "checkCallOptions"]) {
    assert.equal(typeof call[name], "function", "src/call.ts must export " + name);
    assert.equal(runner[name], call[name], "runner.ts must re-export call.ts's " + name);
  }
  const { checkCallOptions, frameFailure } = call as {
    checkCallOptions(
      i: unknown,
      d: unknown,
      s: unknown,
      g: unknown,
    ): { ok: false; error: { code: string } } | null;
    frameFailure(e: unknown): { ok: false; error: { code: string } };
  };
  assert.equal(checkCallOptions(new Uint8Array(), 10, undefined, undefined), null);
  assert.equal(checkCallOptions("x", 10, undefined, undefined)?.error.code, "host-error");
  assert.equal(frameFailure(new Error("x")).error.code, "host-error");
});

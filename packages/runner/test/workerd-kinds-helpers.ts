// Shared by the W3c bundle tests (#314, ADR 0026 section 1; W3b decisions section 6 "W3c" items 4 and 5). Not a test file.
// The wr and cc kinds ship as their own bundles beside js-child.js, each with its own entry closure, glue and cores:
//   gen/workerd/wr-child.js   glue gen/wasm_runner_jspi/wasm_runner_jspi.js, cores gen/<wasmRunnerJspi keys>, digest wrChild
//   gen/workerd/cc-child.js   glue gen/wasm_compiler/wasm_compiler.js (the sync build), cores gen/<wasmCompiler keys>, digest ccChild
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileUrl, PKG } from "./helpers.ts";
import type { Bundle } from "./workerd-ship-helpers.ts";

export type KindSpec = {
  file: string;
  digest: "wrChild" | "ccChild";
  map: "wasmRunnerJspi" | "wasmCompiler";
  glueField: "wasmRunnerJspiGlue" | "wasmCompilerGlue";
  glue: string;
  corePrefixes: string[];
  entries: string[];
  mustReach: string[];
  mustNotReach: string[];
  mustNotPrefix: string[];
};

// Dead weight for every child: the in-process driver, the glues it never runs, and the executor's side.
const COMMON_NOT = [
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
const COMMON_PREFIX = ["src/node/", "src/contract/", "gen/js_runner_jspi/"];

export const KINDS: Record<"wr" | "cc", KindSpec> = {
  wr: {
    file: "wr-child.js",
    digest: "wrChild",
    map: "wasmRunnerJspi",
    glueField: "wasmRunnerJspiGlue",
    glue: "gen/wasm_runner_jspi/wasm_runner_jspi.js",
    // The sync build's core modules, which gen/ holds once, and the JSPI build's own.
    corePrefixes: ["gen/wasm_runner/wasm_runner.core", "gen/wasm_runner_jspi/"],
    entries: ["src/workerd/entry.ts", "src/workerd/wasm-child.ts"],
    mustReach: [
      "src/workerd/entry.ts",
      "src/workerd/wasm-child.ts",
      "src/call.ts",
      "src/plugin.ts",
      "src/stubs.ts",
      "src/signal.ts",
      "src/wasmFrame.ts",
      "gen/integrity.js",
    ],
    // wr must not reach the JS runner's glue or the compiler.
    mustNotReach: [...COMMON_NOT, "src/workerd/compile-child.ts"],
    mustNotPrefix: [...COMMON_PREFIX, "gen/wasm_compiler/", "gen/wasm_runner/"],
  },
  cc: {
    file: "cc-child.js",
    digest: "ccChild",
    map: "wasmCompiler",
    glueField: "wasmCompilerGlue",
    glue: "gen/wasm_compiler/wasm_compiler.js",
    corePrefixes: ["gen/wasm_compiler/"],
    entries: ["src/workerd/entry.ts", "src/workerd/compile-child.ts"],
    mustReach: [
      "src/workerd/entry.ts",
      "src/workerd/compile-child.ts",
      "src/stubs.ts",
      "src/wasmFrame.ts",
      "gen/integrity.js",
    ],
    // cc must not reach the runners.
    mustNotReach: [...COMMON_NOT, "src/workerd/wasm-child.ts", "src/workerd/child.ts"],
    mustNotPrefix: [...COMMON_PREFIX, "gen/wasm_runner/", "gen/wasm_runner_jspi/"],
  },
};

export async function loadKindBundle(kind: "wr" | "cc"): Promise<Bundle> {
  const spec = KINDS[kind];
  const f = join(PKG, "gen", "workerd", spec.file);
  assert.ok(
    existsSync(f),
    `gen/workerd/${spec.file} is missing: transpile.ts must emit the ${kind} child bundle`,
  );
  const ns = (await import(fileUrl(f))) as Partial<Bundle>;
  for (const k of ["mainModule", "compatibilityDate", "modules", "cores"] as const)
    assert.ok(ns[k] !== undefined, `gen/workerd/${spec.file} does not export ${k}`);
  return {
    mainModule: ns.mainModule as string,
    compatibilityDate: ns.compatibilityDate as string,
    modules: { ...(ns.modules as Record<string, string>) },
    cores: { ...(ns.cores as Record<string, string>) },
  };
}

// Shared by the W3b tests (#314, ADR 0026 section 1; design in the W3b decisions, sections 1 and 2). Not a test file.
//
// Each module under test is loaded by a variable specifier, so the type check does not depend on a generated file and a
// missing one fails on its own assertion with a message naming it.
//
// Contracts the tests pin:
//   scripts/scan.ts            exports scan(src) -> { specs, code }, the scanner now in test/entry.test.ts
//   gen/workerd/js-child.js    exports mainModule, compatibilityDate, modules (path -> JS text), cores (path -> base64)
//   gen/integrity.js           gains jsChild (64 hex), childBuild (16 hex) and generator (64 hex)
//   src/workerd/code.ts        exports childCode(bundles) -> { build, code(kind), verify(kind) }
//   src/workerd/entry.ts       exports defineRunner(Base, child, getAbort)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, posix, relative, resolve } from "node:path";
import { PKG } from "./helpers.ts";

export type Bundle = {
  mainModule: string;
  compatibilityDate: string;
  modules: Record<string, string>;
  cores: Record<string, string>;
};
export type Integrity = {
  jspiRunner: Record<string, string>;
  jspiRunnerGlue: string;
  jsChild?: string;
  childBuild?: string;
  generator?: string;
};
export type WorkerCode = {
  compatibilityDate: string;
  mainModule: string;
  modules: Record<string, string | { wasm: Uint8Array }>;
  env: Record<string, unknown>;
  globalOutbound: unknown;
  limits?: unknown;
};
export type ChildCode = {
  build: string;
  code(kind: string): () => Promise<WorkerCode>;
  verify(kind: string): Promise<unknown>;
};

export const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

export async function loadScan(): Promise<(src: string) => { specs: string[]; code: string }> {
  const f = join(PKG, "scripts", "scan.ts");
  assert.ok(
    existsSync(f),
    "scripts/scan.ts is missing: the scanner moves there from test/entry.test.ts",
  );
  const ns = (await import(f)) as { scan?: unknown };
  assert.equal(typeof ns.scan, "function", "scripts/scan.ts must export scan");
  return ns.scan as (src: string) => { specs: string[]; code: string };
}

// The package's own gen/, so a stale or missing one is the generator's failure, not a fixture's.
export async function loadIntegrity(): Promise<Integrity> {
  return (await import(join(PKG, "gen", "integrity.js"))) as Integrity;
}

export async function loadBundle(): Promise<Bundle> {
  const f = join(PKG, "gen", "workerd", "js-child.js");
  assert.ok(
    existsSync(f),
    "gen/workerd/js-child.js is missing: transpile.ts must emit the child bundle",
  );
  const ns = (await import(f)) as Partial<Bundle>;
  for (const k of ["mainModule", "compatibilityDate", "modules", "cores"] as const)
    assert.ok(ns[k] !== undefined, `gen/workerd/js-child.js does not export ${k}`);
  return {
    mainModule: ns.mainModule as string,
    compatibilityDate: ns.compatibilityDate as string,
    modules: { ...(ns.modules as Record<string, string>) },
    cores: { ...(ns.cores as Record<string, string>) },
  };
}

// A deep copy a test may mutate: the module namespace's own objects stay as generated.
export const cloneBundle = (b: Bundle): Bundle => structuredClone(b);

export async function loadChildCode(): Promise<(bundles: Record<string, Bundle>) => ChildCode> {
  const f = join(PKG, "src", "workerd", "code.ts");
  assert.ok(existsSync(f), "src/workerd/code.ts is missing");
  const ns = (await import(f)) as { childCode?: unknown };
  assert.equal(typeof ns.childCode, "function", "src/workerd/code.ts must export childCode");
  return ns.childCode as (bundles: Record<string, Bundle>) => ChildCode;
}

// What the loader reads: the text node would run, with the types removed, as Node's own stripper gives it.
export const stripped = (file: string) => stripTypeScriptTypes(readFileSync(file, "utf8"));

// Package-relative files reachable from `entries` through relative specifiers, on the stripped text (strip mode turns an
// all-type import into a side-effect import, so a type-only edge counts), plus every specifier each file holds.
// `root` defaults to this package; the pack tests pass an installed copy to walk what a consumer receives.
export function closure(
  scan: Awaited<ReturnType<typeof loadScan>>,
  entries: string[],
  root: string = PKG,
) {
  const files = new Map<string, { specs: string[]; code: string }>();
  const unresolved: string[] = [];
  const walk = (rel: string) => {
    if (files.has(rel)) return;
    const abs = join(root, rel);
    if (!existsSync(abs)) {
      unresolved.push(rel);
      return;
    }
    const text = rel.endsWith(".ts") ? stripped(abs) : readFileSync(abs, "utf8");
    const scanned = scan(text);
    files.set(rel, scanned);
    for (const s of scanned.specs)
      if (s.startsWith(".")) walk(relative(root, resolve(dirname(abs), s)));
  };
  for (const e of entries) walk(e);
  return { files, unresolved };
}

// A relative specifier as the loader resolves it inside the modules map: posix, from the importing module's name.
export const resolveIn = (from: string, spec: string) => posix.join(posix.dirname(from), spec);

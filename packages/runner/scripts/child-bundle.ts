// Builds the Dynamic Workers js child as source strings (ADR 0026 section 1, #314): the closure of the child entry from
// src/, type-stripped and with relative specifiers renamed to .js, the JSPI glue, a main module, and the JSPI cores as
// base64. Written to gen/workerd/js-child.js by transpile.ts; ensure-gen.ts rebuilds it in memory and compares.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, posix } from "node:path";
import { bundleDigest, childBuildOf, sha256Hex } from "../src/workerd/digest.ts";
import { scan } from "./scan.ts";

export const COMPATIBILITY_DATE = "2026-10-01";
export const MAIN_MODULE = "runner.js";
const ENTRIES = ["src/workerd/entry.ts", "src/workerd/child.ts"];
const GLUE = "gen/js_runner_jspi/js_runner_jspi.js";
const INTEGRITY = "gen/integrity.js";
// Dead weight for the child: the in-process driver, the glues it never runs, and the executor's side.
const MUST_NOT = new Set([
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
]);
const MUST_NOT_PREFIX = ["src/node/", "src/contract/", "gen/wasm_compiler/", "gen/wasm_runner/"];

export type Integrity = { jspiRunner: Record<string, string>; jspiRunnerGlue: string };
export type JsChild = {
  mainModule: string;
  compatibilityDate: string;
  modules: Record<string, string>;
  cores: Record<string, string>;
};

const sortedObject = <T>(o: Record<string, T>) =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

// The child reads only the core names and hashes, so that is all its integrity module holds. The real gen/integrity.js
// carries jsChild, which is a hash of this bundle and so cannot be inside it.
const childIntegrity = (i: Integrity) =>
  `export const jspiRunner = ${JSON.stringify(i.jspiRunner, null, 2)};\n`;

const toJs = (text: string) =>
  text.replace(/(\bfrom\s*)(["'])(\.{1,2}\/[^"']*?)\.ts\2/g, "$1$2$3.js$2");

function mainModuleText(coreKeys: string[]): string {
  const names = coreKeys.map((k, i) => [`c${i}`, k] as const);
  return [
    `import * as cw from "cloudflare:workers";`,
    `import { instantiate } from "./${GLUE}";`,
    `import { createChild } from "./src/workerd/child.js";`,
    `import { defineRunner } from "./src/workerd/entry.js";`,
    ...names.map(([v, k]) => `import ${v} from "./${k}";`),
    "",
    `const modules = {`,
    ...names.map(([v, k]) => `  ${JSON.stringify(k.slice(k.lastIndexOf("/") + 1))}: ${v},`),
    `};`,
    "",
    "// abortIsolate is read when retire runs, so a runtime without it fails that call and not the load.",
    "export class Runner extends defineRunner(",
    "  cw.WorkerEntrypoint,",
    "  createChild({ instantiate, modules }),",
    "  () => cw.abortIsolate,",
    ") {}",
    "",
  ].join("\n");
}

export function buildJsChild(pkg: string, gen: string, integrity: Integrity): JsChild {
  const modules: Record<string, string> = {};
  const seen = new Set<string>();
  const queue = [...ENTRIES];
  while (queue.length > 0) {
    const rel = queue.shift() as string;
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (MUST_NOT.has(rel) || MUST_NOT_PREFIX.some((p) => rel.startsWith(p)))
      throw new Error(`the child's import closure reaches ${rel}, which must not ship`);
    const name = rel.replace(/\.ts$/, ".js");
    if (rel === INTEGRITY) {
      modules[name] = childIntegrity(integrity);
      continue;
    }
    const abs = join(pkg, rel);
    if (!existsSync(abs)) throw new Error(`the child imports ${rel}, which does not exist`);
    const raw = readFileSync(abs, "utf8");
    const text = rel.endsWith(".ts") ? toJs(stripTypeScriptTypes(raw)) : raw;
    const { specs, code } = scan(text);
    if (/\bimport\s*\(/.test(code)) throw new Error(`${rel} calls import()`);
    for (const s of specs) {
      if (!s.startsWith("."))
        throw new Error(`${rel} imports ${s}; the child takes no bare specifier`);
      if (s.endsWith(".ts"))
        throw new Error(`${rel} imports ${s}, a .ts name the loader cannot resolve`);
      // The module name is the .js name; its source is the .ts file when there is one.
      const target = posix.join(posix.dirname(rel), s);
      queue.push(
        existsSync(join(pkg, target.replace(/\.js$/, ".ts")))
          ? target.replace(/\.js$/, ".ts")
          : target,
      );
    }
    modules[name] = text;
  }
  // The glue is JS already and ships byte for byte; it must import nothing of its own.
  const glue = readFileSync(join(gen, GLUE.slice("gen/".length)), "utf8");
  if (scan(glue).specs.length > 0)
    throw new Error("the JSPI glue has imports, which the bundle cannot resolve");
  modules[GLUE] = glue;
  const cores: Record<string, string> = {};
  for (const key of Object.keys(integrity.jspiRunner)) {
    cores[`gen/${key}`] = readFileSync(join(gen, key)).toString("base64");
  }
  modules[MAIN_MODULE] = mainModuleText(Object.keys(cores).sort());
  return {
    mainModule: MAIN_MODULE,
    compatibilityDate: COMPATIBILITY_DATE,
    modules: sortedObject(modules),
    cores: sortedObject(cores),
  };
}

const hexOfBytes = (b64: string) => sha256Hex(new Uint8Array(Buffer.from(b64, "base64")));

export async function renderJsChild(pkg: string, gen: string, integrity: Integrity) {
  const bundle = buildJsChild(pkg, gen, integrity);
  // The recorded hashes are the pinned ones: a core on disk that is not those bytes is refused here, not shipped.
  const hashes: Record<string, string> = {};
  for (const [k, b64] of Object.entries(bundle.cores)) {
    hashes[k] = await hexOfBytes(b64);
    if (hashes[k] !== integrity.jspiRunner[k.slice("gen/".length)])
      throw new Error(`${k} does not match gen/integrity.js`);
  }
  if ((await sha256Hex(bundle.modules[GLUE] as string)) !== integrity.jspiRunnerGlue)
    throw new Error("the JSPI glue does not match gen/integrity.js");
  const jsChild = await bundleDigest(bundle, hashes);
  const childBuild = await childBuildOf({ jsChild });
  const js = [
    `export const mainModule = ${JSON.stringify(bundle.mainModule)};`,
    `export const compatibilityDate = ${JSON.stringify(bundle.compatibilityDate)};`,
    `export const modules = ${JSON.stringify(bundle.modules, null, 2)};`,
    `export const cores = ${JSON.stringify(bundle.cores, null, 2)};`,
    "",
  ].join("\n");
  const dts =
    "export const mainModule: string;\nexport const compatibilityDate: string;\nexport const modules: Record<string, string>;\nexport const cores: Record<string, string>;\n";
  return { js, dts, jsChild, childBuild };
}

export async function readIntegrity(gen: string) {
  const text = readFileSync(join(gen, "integrity.js"), "utf8");
  // A data: URL, so a stale copy in the module cache cannot answer for a file that was just rewritten.
  return (await import(
    `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`
  )) as Integrity;
}

const LINES = /^export const (jsChild|childBuild) = .*\n/gm;
const withChildFields = (text: string, jsChild: string, childBuild: string) =>
  `${text.replace(LINES, "")}export const jsChild = ${JSON.stringify(jsChild)};\nexport const childBuild = ${JSON.stringify(childBuild)};\n`;

/** Rewrites the bundle and the child entries of integrity.js; every other value stays as read. */
export async function writeJsChild(pkg: string, gen: string) {
  const r = await renderJsChild(pkg, gen, await readIntegrity(gen));
  mkdirSync(join(gen, "workerd"), { recursive: true });
  writeFileSync(join(gen, "workerd", "js-child.js"), r.js);
  writeFileSync(join(gen, "workerd", "js-child.d.ts"), r.dts);
  const f = join(gen, "integrity.js");
  writeFileSync(f, withChildFields(readFileSync(f, "utf8"), r.jsChild, r.childBuild));
}

/** True when the bundle on disk and the integrity entries are what the sources give now. */
export async function jsChildCurrent(pkg: string, gen: string): Promise<boolean> {
  try {
    const i = await readIntegrity(gen);
    const r = await renderJsChild(pkg, gen, i);
    const f = join(gen, "integrity.js");
    const text = readFileSync(f, "utf8");
    return (
      readFileSync(join(gen, "workerd", "js-child.js"), "utf8") === r.js &&
      readFileSync(join(gen, "workerd", "js-child.d.ts"), "utf8") === r.dts &&
      text === withChildFields(text, r.jsChild, r.childBuild)
    );
  } catch (e) {
    // A refused source graph is a real failure the caller must see; a missing file only means "not current".
    if (e instanceof Error && !("code" in e)) throw e;
    return false;
  }
}

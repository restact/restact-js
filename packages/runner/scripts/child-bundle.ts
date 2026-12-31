// Builds the Dynamic Workers children as source strings (ADR 0026 section 1, #314): per kind, the closure of the child
// entry from src/, type-stripped and with relative specifiers renamed to .js, the kind's glue, a main module, and the
// kind's cores as base64. Written to gen/workerd/<kind>-child.js by transpile.ts; ensure-gen.ts rebuilds them in memory
// and compares.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, posix } from "node:path";
import { bundleDigest, childBuildOf, integrityDigestOf, sha256Hex } from "../src/workerd/digest.ts";
import { scan } from "./scan.ts";

export const COMPATIBILITY_DATE = "2026-10-01";
export const MAIN_MODULE = "runner.js";
const INTEGRITY = "gen/integrity.js";

export type Kind = "js" | "wr" | "cc";
type KindSpec = {
  file: string;
  entries: string[];
  glue: string;
  /** the integrity map of this kind's cores, and the field that holds the glue's hash */
  map: string;
  glueField: string;
  digest: "jsChild" | "wrChild" | "ccChild";
  /** the factory the main module calls, and the module it comes from */
  factory: [name: string, from: string];
};
export const KINDS: Record<Kind, KindSpec> = {
  js: {
    file: "js-child",
    entries: ["src/workerd/entry.ts", "src/workerd/child.ts"],
    glue: "gen/js_runner_jspi/js_runner_jspi.js",
    map: "jspiRunner",
    glueField: "jspiRunnerGlue",
    digest: "jsChild",
    factory: ["createChild", "./src/workerd/child.js"],
  },
  wr: {
    file: "wr-child",
    entries: ["src/workerd/entry.ts", "src/workerd/wasm-child.ts"],
    glue: "gen/wasm_runner_jspi/wasm_runner_jspi.js",
    map: "wasmRunnerJspi",
    glueField: "wasmRunnerJspiGlue",
    digest: "wrChild",
    factory: ["createWasmChild", "./src/workerd/wasm-child.js"],
  },
  cc: {
    file: "cc-child",
    entries: ["src/workerd/entry.ts", "src/workerd/compile-child.ts"],
    // The compiler needs no suspending import, so it ships the sync build the in-process driver runs.
    glue: "gen/wasm_compiler/wasm_compiler.js",
    map: "wasmCompiler",
    glueField: "wasmCompilerGlue",
    digest: "ccChild",
    factory: ["createCompileChild", "./src/workerd/compile-child.js"],
  },
};
const KIND_LIST = Object.keys(KINDS) as Kind[];

// Dead weight for every child: the in-process driver, the glues it never runs, and the executor's side.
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
const dirOf = (glue: string) => `${glue.slice(0, glue.lastIndexOf("/"))}/`;
// A child ships its own kind's glue and cores and no other: the other kinds' children and glue directories are refused.
function mustNot(kind: Kind) {
  const others = KIND_LIST.filter((k) => k !== kind);
  return {
    files: new Set([...MUST_NOT, ...others.flatMap((k) => KINDS[k].entries.slice(1))]),
    prefixes: [
      "src/node/",
      "src/contract/",
      "gen/wasm_runner/",
      ...others.map((k) => dirOf(KINDS[k].glue)),
    ].filter((p) => p !== dirOf(KINDS[kind].glue)),
  };
}

/** The integrity module's values the generator reads: every map and glue hash, by field name. */
export type Integrity = Record<string, unknown> & { jspiRunner: Record<string, string> };
export type Bundle = {
  mainModule: string;
  compatibilityDate: string;
  modules: Record<string, string>;
  cores: Record<string, string>;
};
export type JsChild = Bundle;

const sortedObject = <T>(o: Record<string, T>) =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const mapOf = (i: Integrity, spec: KindSpec) => {
  const m = i[spec.map];
  if (typeof m !== "object" || m === null) throw new Error(`gen/integrity.js has no ${spec.map}`);
  return m as Record<string, string>;
};

// The child reads only its own map, so that is all its integrity module holds. The real gen/integrity.js carries the
// child digests, which are hashes of these bundles and so cannot be inside them.
const childIntegrity = (spec: KindSpec, map: Record<string, string>) =>
  `export const ${spec.map} = ${JSON.stringify(map, null, 2)};\n`;

const toJs = (text: string) =>
  text.replace(/(\bfrom\s*)(["'])(\.{1,2}\/[^"']*?)\.ts\2/g, "$1$2$3.js$2");

function mainModuleText(spec: KindSpec, coreKeys: string[]): string {
  const names = coreKeys.map((k, i) => [`c${i}`, k] as const);
  const [factory, from] = spec.factory;
  return [
    `import * as cw from "cloudflare:workers";`,
    `import { instantiate } from "./${spec.glue}";`,
    `import { ${factory} } from "${from}";`,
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
    `  ${factory}({ instantiate, modules }),`,
    "  () => cw.abortIsolate,",
    ") {}",
    "",
  ].join("\n");
}

export function buildChild(kind: Kind, pkg: string, gen: string, integrity: Integrity): Bundle {
  const spec = KINDS[kind];
  const map = mapOf(integrity, spec);
  const refuse = mustNot(kind);
  const modules: Record<string, string> = {};
  const seen = new Set<string>();
  const queue = [...spec.entries];
  while (queue.length > 0) {
    const rel = queue.shift() as string;
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (refuse.files.has(rel) || refuse.prefixes.some((p) => rel.startsWith(p)))
      throw new Error(`the child's import closure reaches ${rel}, which must not ship`);
    const name = rel.replace(/\.ts$/, ".js");
    if (rel === INTEGRITY) {
      modules[name] = childIntegrity(spec, map);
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
  const glue = readFileSync(join(gen, spec.glue.slice("gen/".length)), "utf8");
  if (scan(glue).specs.length > 0)
    throw new Error("the glue has imports, which the bundle cannot resolve");
  modules[spec.glue] = glue;
  const cores: Record<string, string> = {};
  for (const key of Object.keys(map)) {
    cores[`gen/${key}`] = readFileSync(join(gen, key)).toString("base64");
  }
  modules[MAIN_MODULE] = mainModuleText(spec, Object.keys(cores).sort());
  return {
    mainModule: MAIN_MODULE,
    compatibilityDate: COMPATIBILITY_DATE,
    modules: sortedObject(modules),
    cores: sortedObject(cores),
  };
}

export const buildJsChild = (pkg: string, gen: string, integrity: Integrity): JsChild =>
  buildChild("js", pkg, gen, integrity);

const hexOfBytes = (b64: string) => sha256Hex(new Uint8Array(Buffer.from(b64, "base64")));

export async function renderChild(kind: Kind, pkg: string, gen: string, integrity: Integrity) {
  const spec = KINDS[kind];
  const map = mapOf(integrity, spec);
  const bundle = buildChild(kind, pkg, gen, integrity);
  // The recorded hashes are the pinned ones: a core on disk that is not those bytes is refused here, not shipped.
  const hashes: Record<string, string> = {};
  for (const [k, b64] of Object.entries(bundle.cores)) {
    hashes[k] = await hexOfBytes(b64);
    if (hashes[k] !== map[k.slice("gen/".length)])
      throw new Error(`${k} does not match gen/integrity.js`);
  }
  if ((await sha256Hex(bundle.modules[spec.glue] as string)) !== integrity[spec.glueField])
    throw new Error(`the ${kind} glue does not match gen/integrity.js`);
  const digest = await bundleDigest(bundle, hashes);
  const js = [
    `export const mainModule = ${JSON.stringify(bundle.mainModule)};`,
    `export const compatibilityDate = ${JSON.stringify(bundle.compatibilityDate)};`,
    `export const modules = ${JSON.stringify(bundle.modules, null, 2)};`,
    `export const cores = ${JSON.stringify(bundle.cores, null, 2)};`,
    "",
  ].join("\n");
  const dts =
    "export const mainModule: string;\nexport const compatibilityDate: string;\nexport const modules: Record<string, string>;\nexport const cores: Record<string, string>;\n";
  return { js, dts, digest };
}

export async function readIntegrity(gen: string) {
  const text = readFileSync(join(gen, "integrity.js"), "utf8");
  // A data: URL, so a stale copy in the module cache cannot answer for a file that was just rewritten.
  return (await import(
    `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`
  )) as Integrity;
}

type Rendered = Record<Kind, Awaited<ReturnType<typeof renderChild>>>;
async function renderAll(pkg: string, gen: string, i: Integrity): Promise<Rendered> {
  const out = {} as Rendered;
  // One at a time: cc's cores alone are about 12 MB of text.
  for (const k of KIND_LIST) out[k] = await renderChild(k, pkg, gen, i);
  return out;
}

const LINES = /^export const (jsChild|wrChild|ccChild|childBuild|integrityDigest) = .*\n/gm;
async function withChildFields(text: string, r: Rendered) {
  const digests = { jsChild: r.js.digest, wrChild: r.wr.digest, ccChild: r.cc.digest };
  const build = await childBuildOf(digests);
  const body = `${text.replace(LINES, "")}${Object.entries(digests)
    .map(([k, v]) => `export const ${k} = ${JSON.stringify(v)};\n`)
    .join("")}export const childBuild = ${JSON.stringify(build)};\n`;
  // The digest covers every other export, so it is appended last, over the text just built.
  const ns = (await import(
    `data:text/javascript;base64,${Buffer.from(body).toString("base64")}`
  )) as Record<string, unknown>;
  return `${body}export const integrityDigest = ${JSON.stringify(await integrityDigestOf(ns))};\n`;
}

// runnerVersion lives outside integrity.js so two releases with identical runner bytes keep one pin and one digest.
function versionFiles(pkg: string) {
  const v = (JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { version?: unknown })
    .version;
  if (typeof v !== "string" || !/^[\x21-\x7e]{1,64}$/.test(v))
    throw new Error("package.json's version must be 1 to 64 bytes of printable ASCII");
  return {
    js: `export const runnerVersion = ${JSON.stringify(v)};\n`,
    dts: "export const runnerVersion: string;\n",
  };
}

const bundlePath = (gen: string, k: Kind, ext: "js" | "d.ts") =>
  join(gen, "workerd", `${KINDS[k].file}.${ext}`);
const same = (f: string, text: string) => existsSync(f) && readFileSync(f, "utf8") === text;
// A file is written only when it differs, so an edit to one kind's source leaves the other bundles' files untouched.
const put = (f: string, text: string) => {
  if (!same(f, text)) writeFileSync(f, text);
};

/** Rewrites the bundles and the child entries of integrity.js; every other value stays as read. */
export async function writeChildren(pkg: string, gen: string) {
  const r = await renderAll(pkg, gen, await readIntegrity(gen));
  mkdirSync(join(gen, "workerd"), { recursive: true });
  for (const k of KIND_LIST) {
    put(bundlePath(gen, k, "js"), r[k].js);
    put(bundlePath(gen, k, "d.ts"), r[k].dts);
  }
  const f = join(gen, "integrity.js");
  put(f, await withChildFields(readFileSync(f, "utf8"), r));
  const v = versionFiles(pkg);
  put(join(gen, "version.js"), v.js);
  put(join(gen, "version.d.ts"), v.dts);
}

/** True when the bundles on disk and the integrity entries are what the sources give now. */
export async function childrenCurrent(pkg: string, gen: string): Promise<boolean> {
  try {
    const r = await renderAll(pkg, gen, await readIntegrity(gen));
    const f = join(gen, "integrity.js");
    const text = readFileSync(f, "utf8");
    const v = versionFiles(pkg);
    return (
      same(join(gen, "version.js"), v.js) &&
      same(join(gen, "version.d.ts"), v.dts) &&
      KIND_LIST.every(
        (k) =>
          same(bundlePath(gen, k, "js"), r[k].js) && same(bundlePath(gen, k, "d.ts"), r[k].dts),
      ) &&
      text === (await withChildFields(text, r))
    );
  } catch (e) {
    // A refused source graph is a real failure the caller must see; a missing file only means "not current".
    if (e instanceof Error && !("code" in e)) throw e;
    return false;
  }
}

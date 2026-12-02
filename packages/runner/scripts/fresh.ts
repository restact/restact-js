// What ensure-gen.ts and transpile.ts --child both need to know about gen/: whether its jco part is whole and built from
// the pinned bytes by the installed jco, and the digest of the generator itself. Node-only script code.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkPair } from "./pair.ts";

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const json = (pkg: string, ...p: string[]) =>
  JSON.parse(readFileSync(join(pkg, ...p), "utf8")) as { sha256: string; version: string };

/** SHA-256 over the scripts that decide what jco is asked to build, so a flag change cannot leave a stale gen/. */
export const generatorDigest = (pkg: string) =>
  sha256(
    `${sha256(readFileSync(join(pkg, "scripts", "transpile.ts")))}\n${sha256(readFileSync(join(pkg, "scripts", "pair.ts")))}`,
  );

/** The value of `export const name = "..."` in a generated integrity.js text. */
export const integrityField = (src: string, name: string) =>
  new RegExp(`const ${name} = "([^"]*)"`).exec(src)?.[1];

/** True when gen/ holds every jco file the loader needs, each matching the hashes in its integrity.js. */
export function jcoPartFresh(pkg: string, genDir = join(pkg, "gen")): boolean {
  try {
    const pin = json(pkg, "vendor", "js_runner.json").sha256;
    const pair = checkPair(join(pkg, "vendor"));
    if (pair.error) return false;
    const jco = json(pkg, "node_modules", "@bytecodealliance", "jco", "package.json").version;
    const gen = (...p: string[]) => join(genDir, ...p);
    const src = readFileSync(gen("integrity.js"), "utf8");
    const field = (n: string) => integrityField(src, n);
    // Core module paths and hashes come from the integrity maps themselves.
    const cores = [
      ...src.matchAll(
        /"((?:js_runner|wasm_\w+\/wasm_\w+)\.core[^"]*\.wasm|js_runner_jspi\/[^"]+\.wasm|wasm_runner_jspi\/[^"]+\.wasm)":\s*"([0-9a-f]+)"/g,
      ),
    ];
    return (
      field("component") === pin &&
      field("jco") === jco &&
      field("pin") === pair.pin &&
      // A hand-edited glue must not survive into a pack, the pair's included.
      field("glue") === sha256(readFileSync(gen("js_runner.js"))) &&
      field("wasmCompilerGlue") ===
        sha256(readFileSync(gen("wasm_compiler", "wasm_compiler.js"))) &&
      field("wasmRunnerGlue") === sha256(readFileSync(gen("wasm_runner", "wasm_runner.js"))) &&
      field("jspiRunnerGlue") ===
        sha256(readFileSync(gen("js_runner_jspi", "js_runner_jspi.js"))) &&
      field("wasmRunnerJspiGlue") ===
        sha256(readFileSync(gen("wasm_runner_jspi", "wasm_runner_jspi.js"))) &&
      // Nor a corrupted or missing core module, from any of the four builds.
      [
        "js_runner.core",
        "wasm_compiler/",
        "wasm_runner/",
        "js_runner_jspi/",
        "wasm_runner_jspi/",
      ].every((p) => cores.some((m) => (m[1] as string).startsWith(p))) &&
      cores.every((m) => sha256(readFileSync(gen(m[1] as string))) === m[2]) &&
      [
        "js_runner.d.ts",
        "wasm_compiler/wasm_compiler.d.ts",
        "wasm_runner/wasm_runner.d.ts",
        "js_runner_jspi/js_runner_jspi.d.ts",
        "wasm_runner_jspi/wasm_runner_jspi.d.ts",
        "integrity.d.ts",
      ].every((f) => existsSync(gen(f)))
    );
  } catch {
    return false;
  }
}

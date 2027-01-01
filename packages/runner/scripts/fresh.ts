// What ensure-gen.ts and transpile.ts --child both need to know about gen/: whether its jco part is whole and built from
// the pinned bytes by the installed jco, and the digest of the generator itself. Node-only script code.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkPair } from "./pair.ts";

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const json = (pkg: string, ...p: string[]) =>
  JSON.parse(readFileSync(join(pkg, ...p), "utf8")) as { sha256: string };

// Run the installed CLI with Node. The package manager's .bin wrapper may be a shell or cmd script.
export function installedJco(pkg: string) {
  const dir = join(pkg, "node_modules", "@bytecodealliance", "jco");
  const { version, bin } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    version: string;
    bin: { jco: string };
  };
  return { version, cli: join(dir, bin.jco) };
}

/** SHA-256 over the files that decide what jco is asked to build and which modules gen/ keeps, so a change to either cannot
 * leave a stale gen/. */
export const generatorDigest = (pkg: string) =>
  sha256(
    [
      ["scripts", "transpile.ts"],
      ["scripts", "pair.ts"],
      ["scripts", "glue.ts"],
      ["src", "coreNames.ts"],
    ]
      .map((p) => sha256(readFileSync(join(pkg, ...p))))
      .join("\n"),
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
    const jco = installedJco(pkg).version;
    const gen = (...p: string[]) => join(genDir, ...p);
    const src = readFileSync(gen("integrity.js"), "utf8");
    const field = (n: string) => integrityField(src, n);
    // Core module paths and hashes come from the integrity maps themselves.
    const map = (decl: string) =>
      JSON.parse(
        new RegExp(`^export ${decl} (\\{[^}]*\\});$`, "m").exec(src)?.[1] ?? "{}",
      ) as Record<string, string>;
    const sync = map("default");
    const compiler = map("const wasmCompiler =");
    const runner = map("const wasmRunner =");
    // A JSPI build lists the sync build's core modules under their one name, beside modules of its own, and keeps no copy
    // of a core in its directory: a gen/ that has one was laid out by another generator.
    const jspiWhole = (build: string, decl: string, shared: Record<string, string>) => {
      const m = map(decl);
      return (
        Object.entries(shared).every(([f, h]) => m[f] === h) &&
        Object.keys(m).some((f) => f.startsWith(`${build}/`)) &&
        !Object.keys(m).some((f) => f.startsWith(`${build}/${build}.core`)) &&
        !readdirSync(gen(build)).some((f) => f.startsWith(`${build}.core`)) &&
        matches(m)
      );
    };
    const matches = (m: Record<string, string>) =>
      Object.keys(m).length > 0 &&
      Object.entries(m).every(([f, h]) => sha256(readFileSync(gen(f))) === h);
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
      // Nor a corrupted or missing core module, from any build.
      [sync, compiler, runner].every(matches) &&
      jspiWhole("js_runner_jspi", "const jspiRunner =", sync) &&
      jspiWhole("wasm_runner_jspi", "const wasmRunnerJspi =", runner) &&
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

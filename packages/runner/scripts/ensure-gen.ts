// Pre-step for typecheck and test: build gen/ when it is missing, was built from other bytes than
// vendor/js_runner.json and vendor/wasm-runner.pin.json pin or by another jco, or lacks or alters a
// file the loader needs, the pair's glue and core modules included.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPair } from "./pair.ts";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const json = (...p: string[]) =>
  JSON.parse(readFileSync(join(pkg, ...p), "utf8")) as { sha256: string; version: string };
const pin = json("vendor", "js_runner.json").sha256;
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
// The vendored component is the trust root: if it fails its pin, rebuilding from it would be wrong too.
const actual = sha256(readFileSync(join(pkg, "vendor", "js_runner.wasm")));
if (actual !== pin) {
  console.error(`vendor/js_runner.wasm sha256 ${actual} does not match the pinned ${pin}`);
  process.exit(1);
}
// The pair is vendored bytes under its own pin: refuse, never rebuild, when it is off.
const pair = checkPair(join(pkg, "vendor"));
if (pair.error) {
  console.error(pair.error);
  process.exit(1);
}
const jco = json("node_modules", "@bytecodealliance", "jco", "package.json").version;

const fresh = (() => {
  try {
    const gen = (...p: string[]) => join(pkg, "gen", ...p);
    const src = readFileSync(gen("integrity.js"), "utf8");
    const field = (n: string) => new RegExp(`const ${n} = "([^"]*)"`).exec(src)?.[1];
    // Core module paths and hashes come from the integrity maps themselves.
    const cores = [
      ...src.matchAll(
        /"((?:js_runner|wasm_\w+\/wasm_\w+)\.core[^"]*\.wasm|js_runner_jspi\/[^"]+\.wasm)":\s*"([0-9a-f]+)"/g,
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
      // Nor a corrupted or missing core module, from any of the three builds.
      ["js_runner.core", "wasm_compiler/", "wasm_runner/", "js_runner_jspi/"].every((p) =>
        cores.some((m) => (m[1] as string).startsWith(p)),
      ) &&
      cores.every((m) => sha256(readFileSync(gen(m[1] as string))) === m[2]) &&
      [
        "js_runner.d.ts",
        "wasm_compiler/wasm_compiler.d.ts",
        "wasm_runner/wasm_runner.d.ts",
        "js_runner_jspi/js_runner_jspi.d.ts",
        "integrity.d.ts",
      ].every((f) => existsSync(gen(f)))
    );
  } catch {
    return false;
  }
})();
if (!fresh) {
  const r = spawnSync(process.execPath, [join(pkg, "scripts", "transpile.ts")], {
    stdio: "inherit",
  });
  process.exit(r.status ?? 1);
}

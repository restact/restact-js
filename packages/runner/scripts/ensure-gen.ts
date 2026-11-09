// Pre-step for typecheck and test: build gen/ when it is missing, was built from other bytes than
// vendor/js_runner.json pins or by another jco, or lacks a file the loader needs.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
const jco = json("node_modules", "@bytecodealliance", "jco", "package.json").version;

const fresh = (() => {
  try {
    const src = readFileSync(join(pkg, "gen", "integrity.js"), "utf8");
    const field = (n: string) => new RegExp(`const ${n} = "([^"]*)"`).exec(src)?.[1];
    // Core module names come from the integrity map's own keys.
    const cores = [...src.matchAll(/"(js_runner[^"]*\.wasm)":/g)].map((m) => m[1] as string);
    return (
      field("component") === pin &&
      field("jco") === jco &&
      // A hand-edited glue must not survive into a pack.
      field("glue") === sha256(readFileSync(join(pkg, "gen", "js_runner.js"))) &&
      // A corrupted core module must not survive into a pack either.
      [...src.matchAll(/"(js_runner[^"]*\.wasm)":\s*"([0-9a-f]+)"/g)].every(
        (m) => sha256(readFileSync(join(pkg, "gen", m[1] as string))) === m[2],
      ) &&
      [...cores, "js_runner.js", "js_runner.d.ts", "integrity.d.ts"].every((f) =>
        existsSync(join(pkg, "gen", f)),
      )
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

// Pre-step for typecheck and test: build gen/ when it is missing, was built from other bytes than
// vendor/js_runner.json and vendor/wasm-runner.pin.json pin or by another jco, or lacks or alters a
// file the loader needs, the pair's glue and core modules included.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { childrenCurrent } from "./child-bundle.ts";
import { generatorDigest, integrityField, jcoPartFresh } from "./fresh.ts";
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

const gen = join(pkg, "gen");
const fresh =
  jcoPartFresh(pkg) &&
  // A changed generator (its jco flags live in transpile.ts) must rebuild everything, not just the child.
  (() => {
    try {
      return (
        integrityField(readFileSync(join(gen, "integrity.js"), "utf8"), "generator") ===
        generatorDigest(pkg)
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
// The child bundles are rebuilt in memory on every run (about thirty type strips and three base64 passes) and rewritten only when one
// differs, so an edit to a shipped src file costs a bundle rewrite and not five jco transpiles.
if (!(await childrenCurrent(pkg, gen))) {
  const r = spawnSync(process.execPath, [join(pkg, "scripts", "transpile.ts"), "--child"], {
    stdio: "inherit",
  });
  process.exit(r.status ?? 1);
}

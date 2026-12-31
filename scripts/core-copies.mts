// Finds a core module that a package directory holds twice. The runner's JSPI builds run the core modules of its sync builds
// (ADR 0003), so a second .wasm with a core's bytes is dead weight. The child bundles in gen/workerd/ embed theirs as
// base64 in one file each by design, and the small conditional-host-import modules are no cores; neither counts.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** One line per .wasm file under `dir` that repeats the bytes of a `*.core*.wasm` file, naming both. */
export function coreCopies(dir: string): string[] {
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".wasm"))
    .sort();
  const byHash = new Map<string, string[]>();
  for (const f of files) {
    const h = createHash("sha256")
      .update(readFileSync(join(dir, f)))
      .digest("hex");
    byHash.set(h, [...(byHash.get(h) ?? []), f]);
  }
  return [...byHash.values()].flatMap((same) => {
    const core = same.find((f) => /\.core\d*\.wasm$/.test(f));
    return core
      ? same.filter((f) => f !== core).map((f) => `${f} is a second copy of ${core}`)
      : [];
  });
}

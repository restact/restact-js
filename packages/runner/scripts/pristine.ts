// A temp copy of the package with one transpile of the unchanged vendor/, for the tests that need a pristine gen/.
// scripts/run-tests.ts builds it once per test run; a test file run alone builds its own (test/helpers.ts).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");

// A hash of every file under dir, to show a shared tree was only read.
export function digestTree(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else h.update(p).update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
}

export function buildPristine(): string {
  const root = mkdtempSync(join(tmpdir(), "pristine-"));
  try {
    cpSync(join(pkg, "scripts"), join(root, "scripts"), { recursive: true });
    // transpile.ts builds the child bundle from src/, so a temp root needs it.
    cpSync(join(pkg, "src"), join(root, "src"), { recursive: true });
    // The generator reads the version from package.json.
    cpSync(join(pkg, "package.json"), join(root, "package.json"));
    // Directory junctions work without symlink privileges on Windows. Node ignores the type on Unix.
    symlinkSync(join(pkg, "vendor"), join(root, "vendor"), "junction");
    symlinkSync(join(pkg, "node_modules"), join(root, "node_modules"), "junction");
    const built = spawnSync(process.execPath, [join(root, "scripts", "transpile.ts")], {
      encoding: "utf8",
    });
    if (built.status !== 0) {
      throw new Error(`transpile.ts failed (exit ${built.status}): ${built.stderr}`);
    }
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return root;
}

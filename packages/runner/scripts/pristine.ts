// A temp copy of the package with one transpile of the unchanged vendor/, for the tests that need a pristine gen/.
// scripts/run-tests.ts builds it once per test run; a test file run alone builds its own (test/helpers.ts).
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");

export function buildPristine(): string {
  const root = mkdtempSync(join(tmpdir(), "pristine-"));
  try {
    cpSync(join(pkg, "scripts"), join(root, "scripts"), { recursive: true });
    // transpile.ts builds the child bundle from src/, so a temp root needs it.
    cpSync(join(pkg, "src"), join(root, "src"), { recursive: true });
    symlinkSync(join(pkg, "vendor"), join(root, "vendor"));
    symlinkSync(join(pkg, "node_modules"), join(root, "node_modules"));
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

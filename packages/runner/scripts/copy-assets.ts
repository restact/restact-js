// Copies the non-TypeScript files the build needs beside the compiled output, byte for byte: tsc emits no .sh.
// The limit shell travels as text and is never executed as a file (it ships in dist/ beside the code that will run it).
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const assets = ["node/process/limit.sh"];

for (const rel of assets) {
  const to = join(pkg, "dist", rel);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(join(pkg, "src", rel), to);
}

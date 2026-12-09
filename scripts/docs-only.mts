import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Decides whether a change touches documentation only, so CI may skip its heavy jobs (ci.yml, ADR 0001). A path counts
// when it is under docs/ or is Markdown anywhere. LICENSE does not: check:pack and the tarball smoke check that each
// tarball ships the licence. No paths is no evidence, so it is not docs-only and everything runs.
export function isDocsOnly(paths: string[]): boolean {
  const changed = paths.filter((p) => p !== "");
  return changed.length > 0 && changed.every((p) => p.startsWith("docs/") || p.endsWith(".md"));
}

// CLI: newline-separated paths on stdin, `docs_only=true|false` on stdout (the form $GITHUB_OUTPUT takes).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const paths = readFileSync(0, "utf8").split("\n");
  console.log(`docs_only=${isDocsOnly(paths)}`);
}

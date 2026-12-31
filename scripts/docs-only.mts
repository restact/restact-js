import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Decides whether a change touches documentation only, so CI may skip its heavy jobs (ci.yml, ADR 0001). A path counts
// when it is under docs/ or is Markdown outside packages/. Nothing under packages/ counts: a package README ships in
// its tarball (check:pack requires it) and package tests list some fixture directories. LICENSE does not either:
// check:pack and the tarball smoke check that each tarball ships it. No paths is no evidence, so everything runs.
export function isDocsOnly(paths: string[]): boolean {
  const changed = paths.filter((p) => p !== "");
  const isDoc = (p: string) =>
    p.startsWith("docs/") || (p.endsWith(".md") && !p.startsWith("packages/"));
  return changed.length > 0 && changed.every(isDoc);
}

// CLI: newline-separated paths on stdin, `docs_only=true|false` on stdout (the form $GITHUB_OUTPUT takes).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const paths = readFileSync(0, "utf8").split("\n");
  console.log(`docs_only=${isDocsOnly(paths)}`);
}

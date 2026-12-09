import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isDocsOnly } from "./docs-only.mts";

// The classifier decides which CI jobs a change may skip, so each case names a path that must, or must not, count.
test("Markdown outside packages/ and everything under docs/ is docs-only", () => {
  assert.equal(isDocsOnly(["README.md"]), true);
  assert.equal(isDocsOnly(["CONTRIBUTING.md"]), true);
  assert.equal(isDocsOnly(["examples/hono-node/README.md"]), true);
  assert.equal(isDocsOnly([".github/pull_request_template.md"]), true);
  assert.equal(isDocsOnly(["examples/hono-node/deep/NOTES.md"]), true);
  assert.equal(isDocsOnly(["docs/decisions/0001-toolchain.md", "docs/getting-started.md"]), true);
  assert.equal(isDocsOnly(["docs/diagram.svg"]), true);
});

// A package README ships in its tarball (check:pack requires it), and package tests list some fixture directories, so
// nothing under packages/ is docs.
test("nothing under packages/ is docs-only, Markdown included", () => {
  assert.equal(isDocsOnly(["packages/core/README.md"]), false);
  assert.equal(isDocsOnly(["packages/runner/test/fixtures/procfs/README.md"]), false);
  assert.equal(isDocsOnly(["docs/a.md", "packages/core/README.md"]), false);
});

test("a mixed list is not docs-only", () => {
  assert.equal(isDocsOnly(["README.md", "packages/core/src/index.ts"]), false);
  assert.equal(isDocsOnly(["docs/a.md", ".github/workflows/ci.yml"]), false);
});

test("an empty list is not docs-only", () => {
  assert.equal(isDocsOnly([]), false);
  assert.equal(isDocsOnly([""]), false);
});

// check:pack and the tarball smoke ship and check the licence, so a licence change runs them.
test("a licence is not docs-only", () => {
  assert.equal(isDocsOnly(["LICENSE"]), false);
  assert.equal(isDocsOnly(["packages/core/LICENSE"]), false);
});

test("workflows, manifests and sources are not docs-only", () => {
  for (const p of [
    ".github/workflows/ci.yml",
    ".github/dependabot.yml",
    "package.json",
    "packages/core/package.json",
    "packages/core/src/index.ts",
    "scripts/docs-only.mts",
    "pnpm-lock.yaml",
    "mise.toml",
  ])
    assert.equal(isDocsOnly([p]), false, p);
});

test("a path that only resembles docs or Markdown is not docs-only", () => {
  assert.equal(isDocsOnly(["packages/core/docs/x.ts"]), false);
  assert.equal(isDocsOnly(["docsx/a.txt"]), false);
  assert.equal(isDocsOnly(["notes.md.ts"]), false);
});

// ci.yml compares the CLI's whole stdout to "docs_only=true", so stray output must not appear.
const script = fileURLToPath(new URL("./docs-only.mts", import.meta.url));
const cli = (input: string) =>
  spawnSync(process.execPath, [script], { input, encoding: "utf8" }).stdout;

test("the CLI prints exactly one docs_only line", () => {
  assert.equal(cli("docs/a.md\n"), "docs_only=true\n");
  assert.equal(cli("docs/a.md\npackages/core/src/index.ts\n"), "docs_only=false\n");
  assert.equal(cli(""), "docs_only=false\n");
});

// ci.yml passes git paths with core.quotePath=false, so a non-ASCII path arrives under its real name.
test("the CLI classifies a non-ASCII path by its real name", () => {
  assert.equal(cli("docs/é.md\n"), "docs_only=true\n");
  assert.equal(cli("packages/core/é.ts\n"), "docs_only=false\n");
});

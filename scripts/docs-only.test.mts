import assert from "node:assert/strict";
import { test } from "node:test";
import { isDocsOnly } from "./docs-only.mts";

// The classifier decides which CI jobs a change may skip, so each case names a path that must, or must not, count.
test("Markdown anywhere and everything under docs/ is docs-only", () => {
  assert.equal(isDocsOnly(["README.md"]), true);
  assert.equal(isDocsOnly(["packages/core/README.md"]), true);
  assert.equal(isDocsOnly(["examples/hono-node/deep/NOTES.md"]), true);
  assert.equal(isDocsOnly(["docs/decisions/0001-toolchain.md", "docs/getting-started.md"]), true);
  assert.equal(isDocsOnly(["docs/diagram.svg"]), true);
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

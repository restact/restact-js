// Keeps docs/mounting.md and this example from drifting: the provider block is the file, and the starter's commented
// options are lines of src/restact.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const here = (rel: string) => new URL(rel, import.meta.url);
const read = (rel: string) => readFileSync(here(rel), "utf8");

const SNIPPET = "<!-- snippet: examples/session-provider-node/src/session-provider.ts -->";

function section(): string {
  const doc = read("../../../docs/mounting.md");
  const start = doc.indexOf("\n## Build the core\n");
  assert.notEqual(start, -1, 'docs/mounting.md has no "## Build the core" heading');
  const rest = doc.slice(start + 1);
  const end = rest.indexOf("\n## ", 1);
  return end === -1 ? rest : rest.slice(0, end);
}

type Fence = { body: string; before: string };
function tsFences(text: string): Fence[] {
  return [...text.matchAll(/```ts\n([\s\S]*?)\n```/g)].map((m) => ({
    body: m[1] as string,
    before: text.slice(0, m.index),
  }));
}
const trimEnd = (s: string) => s.replace(/\n$/, "");

describe("docs/mounting.md, Build the core", () => {
  it("shows src/session-provider.ts verbatim under its snippet marker", () => {
    const fences = tsFences(section());
    const hit = fences.find((f) => f.before.endsWith(`${SNIPPET}\n`));
    assert.ok(hit, `no \`\`\`ts fence directly below the marker ${SNIPPET}`);
    const want = trimEnd(read("../src/session-provider.ts")).split("\n");
    const got = hit.body.split("\n");
    for (let i = 0; i < Math.max(want.length, got.length); i++) {
      assert.equal(got[i], want[i], `the provider block drifts from the file at line ${i + 1}`);
    }
  });

  it("keeps the bearer provider in the starter and maps its comments to restact.ts lines", () => {
    const starter = tsFences(section())[0];
    assert.ok(starter, "no ts fence in the section");
    assert.match(starter.body, /createCore\(/);
    assert.match(starter.body, /bearerProvider/);
    const lines = new Set(read("../src/restact.ts").split("\n"));
    const lifted: string[] = [];
    for (const [i, line] of starter.body.split("\n").entries()) {
      if (!/^\s*\/\/ /.test(line)) continue;
      const code = line.replace("// ", "");
      lifted.push(code);
      assert.ok(
        lines.has(code),
        `starter line ${i + 1} is a comment whose code is not in src/restact.ts: ${code}`,
      );
    }
    for (const opt of ["hosts", "origins", "operator", "identity"]) {
      assert.ok(
        lifted.some((l) => new RegExp(`^\\s*${opt}:`).test(l)),
        `the starter has no commented ${opt}: line`,
      );
    }
  });

  it("keeps each commented option inside the starter's createCore call", () => {
    const starter = tsFences(section())[0];
    assert.ok(starter, "no ts fence in the section");
    const lines = starter.body.split("\n");
    const open = lines.findIndex((l) => /createCore\(\{\s*$/.test(l));
    const close = lines.findIndex((l, i) => i > open && /^\}\);\s*$/.test(l));
    assert.ok(open !== -1 && close > open, "the starter has no createCore({ ... }); call");
    const commented = lines.flatMap((l, i) => (/^\s*\/\/ \w+:/.test(l) ? [i] : []));
    assert.ok(commented.length > 0, "the starter has no commented option lines");
    for (const i of commented) {
      assert.ok(
        i > open && i < close,
        `commented option on starter line ${i + 1} is outside createCore({ ... }): ${lines[i]}`,
      );
    }
  });

  it("links only to headings that exist in the page", () => {
    const doc = read("../../../docs/mounting.md");
    // GitHub's slug: lowercase, punctuation dropped, spaces to hyphens.
    const slug = (h: string) =>
      h
        .toLowerCase()
        .replace(/[^\p{L}\p{N} _-]/gu, "")
        .replace(/ /g, "-");
    const slugs = new Set(
      [...doc.matchAll(/^#{1,6} +(.+?)\s*#*\s*$/gm)].map((m) => slug(m[1] as string)),
    );
    assert.ok(slugs.has("build-the-core"), "heading parse found no headings");
    const anchors = [...section().matchAll(/\]\(#([^)\s]+)\)/g)].map((m) => m[1] as string);
    assert.ok(anchors.length > 0, "the section has no in-page links");
    for (const a of anchors) assert.ok(slugs.has(a), `no heading for the link (#${a})`);
  });

  it("uses the example's createPool line", () => {
    const pool = (t: string) =>
      t.split("\n").filter((l) => /^export const runner = createPool\(/.test(l));
    const want = pool(read("../src/restact.ts"));
    assert.equal(want.length, 1, "src/restact.ts needs exactly one createPool line");
    const starter = tsFences(section())[0];
    assert.ok(starter, "no ts fence in the section");
    assert.deepEqual(pool(starter.body), want);
  });

  it("links the cross-site section of the core README", () => {
    assert.ok(
      section().includes("../packages/core/README.md#cross-site-requests"),
      "the section does not link ../packages/core/README.md#cross-site-requests",
    );
  });
});

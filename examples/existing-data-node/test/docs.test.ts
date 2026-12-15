// Drift guard for docs/existing-data.md: every code block on the page is a verbatim excerpt of the tested example, and
// the page is reachable from the three places a host looks first.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { TITLES_SOURCE } from "../src/example.ts";

const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const read = (rel: string) => readFileSync(here(rel), "utf8");
const PAGE = "../../../docs/existing-data.md";

const lines = (text: string) => text.split("\n").map((l) => l.trimEnd());
const indentOf = (l: string) => l.length - l.trimStart().length;

// The block, with its common leading indent removed and blank-line edges trimmed.
function normalize(block: string): string[] {
  const ls = lines(block);
  while (ls.length && ls[0] === "") ls.shift();
  while (ls.length && ls[ls.length - 1] === "") ls.pop();
  const margin = Math.min(...ls.filter((l) => l !== "").map(indentOf), Infinity);
  return ls.map((l) => (l === "" ? "" : l.slice(Number.isFinite(margin) ? margin : 0)));
}

// True when the block's lines appear one after another in the source, each shifted by the same indent.
// Wrapping, reflowing or editing a single character of a snippet makes this false.
function isExcerpt(block: string, source: string): boolean {
  const want = normalize(block);
  if (want.length === 0) return false;
  const have = lines(source);
  for (let k = 0; k + want.length <= have.length; k++) {
    const first = have[k] as string;
    if (first.trimStart() !== want[0]) continue;
    const shift = indentOf(first);
    const ok = want.every((w, i) => {
      const h = have[k + i] as string;
      if (w === "") return h === "";
      return indentOf(h) >= shift && h.slice(shift) === w;
    });
    if (ok) return true;
  }
  return false;
}

interface Fence {
  /** 1-based line of the opening fence. */
  line: number;
  /** The whole info string after the fence characters, trimmed. */
  tag: string;
  /** The fence characters, so a tilde fence can be refused. */
  marker: string;
  body: string;
}

// Every fenced block, found line by line so no spelling of a fence slips past. A block that never closes runs to the end.
function parseFences(md: string): Fence[] {
  const out: Fence[] = [];
  const ls = md.split("\n");
  for (let i = 0; i < ls.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(ls[i] as string);
    if (!open) continue;
    const marker = open[1] as string;
    const body: string[] = [];
    let j = i + 1;
    for (; j < ls.length; j++) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(ls[j] as string);
      if (
        close &&
        (close[1] as string)[0] === marker[0] &&
        (close[1] as string).length >= marker.length
      )
        break;
      body.push(ls[j] as string);
    }
    out.push({ line: i + 1, tag: (open[2] as string).trim(), marker, body: body.join("\n") });
    i = j;
  }
  return out;
}

const CODE_TAGS = ["ts", "js"];
const ALLOWED_TAGS = [...CODE_TAGS, "sh"];

// Why a block is not allowed on the page, or null. Fails closed: an unknown tag, no tag, a tilde fence, and a shell line
// that is not a pnpm command all count, so nothing hand-written can drift from what the example runs.
function fenceProblem(f: Fence, excerptOf: (body: string) => boolean): string | null {
  const name = `block at line ${f.line} (${f.marker}${f.tag})`;
  if (f.marker[0] === "~") return `${name}: use backtick fences`;
  if (f.tag === "") return `${name}: untagged; tag it ts, js or sh`;
  if (!ALLOWED_TAGS.includes(f.tag))
    return `${name}: tag must be exactly one of ${ALLOWED_TAGS.join(", ")}`;
  if (f.tag === "sh") {
    const bad = f.body.split("\n").find((l) => l.trim() !== "" && !l.startsWith("pnpm "));
    return bad === undefined ? null : `${name}: shell lines must start with "pnpm ", got "${bad}"`;
  }
  return excerptOf(f.body) ? null : `${name}: not an excerpt of the example source`;
}

const codeBlocks = (md: string) =>
  parseFences(md)
    .filter((f) => CODE_TAGS.includes(f.tag) && f.marker[0] === "`")
    .map((f) => f.body);

const srcDir = here("../src/");
const sources = readdirSync(srcDir)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => ({ file: f, text: readFileSync(srcDir + f, "utf8") }));
const inSource = (block: string) => sources.some((s) => isExcerpt(block, s.text));

describe("the excerpt matcher", () => {
  const source = ["function a() {", "  const x = 1;", "  return x;", "}", ""].join("\n");
  it("accepts a contiguous slice, with or without extra indent", () => {
    assert.ok(isExcerpt("  const x = 1;\n  return x;", source));
    assert.ok(isExcerpt("    const x = 1;\n    return x;\n", source));
    assert.ok(isExcerpt("const x = 1;\nreturn x;", source), "a common indent may be stripped");
  });
  it("rejects an edited, reordered, gapped or re-indented snippet", () => {
    assert.ok(!isExcerpt("  const x = 2;\n  return x;", source), "edited");
    assert.ok(!isExcerpt("  return x;\n  const x = 1;", source), "reordered");
    assert.ok(!isExcerpt("function a() {\n  return x;", source), "gap");
    assert.ok(!isExcerpt("const x = 1;\n  return x;", source), "relative indent changed");
    assert.ok(!isExcerpt("", source), "empty");
  });
});

describe("the fence guard", () => {
  const never = () => false;
  const always = () => true;
  const one = (md: string) => parseFences(md)[0] as Fence;
  it("accepts ts and js blocks that are excerpts, and sh blocks of pnpm commands", () => {
    assert.equal(fenceProblem(one("```ts\nx\n```"), always), null);
    assert.equal(fenceProblem(one("```js\nx\n```"), always), null);
    assert.equal(fenceProblem(one("```sh\npnpm start\n\npnpm test\n```"), never), null);
  });
  it("refuses a ts block that is not an excerpt", () => {
    assert.match(fenceProblem(one("```ts\nx\n```"), never) ?? "", /not an excerpt/);
  });
  it("refuses tags that are not exactly on the allow-list", () => {
    for (const tag of [
      "ts title=a.ts",
      "tsx",
      "typescript",
      "javascript",
      "bash",
      "json",
      "ts{1}",
    ]) {
      assert.ok(fenceProblem(one(`\`\`\`${tag}\nx\n\`\`\``), always), tag);
    }
  });
  it("refuses an untagged fence and a tilde fence", () => {
    assert.match(fenceProblem(one("```\nx\n```"), always) ?? "", /untagged/);
    assert.match(fenceProblem(one("~~~ts\nx\n~~~"), always) ?? "", /backtick/);
  });
  it("refuses a shell block with anything but pnpm commands", () => {
    for (const cmd of [
      "curl -s http://localhost:3000/",
      "# comment",
      "pnpm start && curl x".replace("pnpm", "echo"),
    ]) {
      assert.match(fenceProblem(one(`\`\`\`sh\n${cmd}\n\`\`\``), always) ?? "", /pnpm/, cmd);
    }
  });
  it("finds every fence, including an indented, a four-backtick and a tilde one, and skips the text between", () => {
    const md = [
      "intro",
      "````ts",
      "a",
      "````",
      "text",
      "  ```sh",
      "pnpm x",
      "  ```",
      "~~~",
      "b",
      "~~~",
    ].join("\n");
    assert.deepEqual(
      parseFences(md).map((f) => [f.tag, f.body]),
      [
        ["ts", "a"],
        ["sh", "pnpm x"],
        ["", "b"],
      ],
    );
  });
});

describe("docs/existing-data.md", () => {
  it("opens with a working example, before any second-level heading", () => {
    const md = read(PAGE);
    const fences = parseFences(md);
    const first = fences.find((f) => CODE_TAGS.includes(f.tag));
    assert.ok(first, "no ts or js block");
    // Headings outside any fence: a "## " line inside a block is code, not a section.
    const inside = (n: number) =>
      fences.some((f) => n > f.line && n <= f.line + f.body.split("\n").length);
    const heading = md.split("\n").findIndex((l, i) => /^## /.test(l) && !inside(i + 1)) + 1;
    assert.ok(
      heading === 0 || first.line < heading,
      "the first code block comes before the first ## heading",
    );
  });

  it("allows only ts, js and pnpm-only sh blocks in backtick fences, and every ts or js block is an excerpt of the example source", () => {
    const problems = parseFences(read(PAGE))
      .map((f) => fenceProblem(f, inSource))
      .filter((p) => p !== null);
    assert.deepEqual(problems, []);
  });

  it("has at least three ts or js blocks", () => {
    assert.ok(codeBlocks(read(PAGE)).length >= 3);
  });

  it("shows the startup write of a native verb's anchor", () => {
    const anchor = codeBlocks(read(PAGE)).filter((b) => /putObject/.test(b) && /\/loans/.test(b));
    assert.ok(anchor.length > 0, "a ts block with putObject and /loans");
  });

  it("shows the native verb, the uploaded verb's script and the host's store", () => {
    const blocks = codeBlocks(read(PAGE));
    const native = blocks.filter((b) => /ctx\.principal\.sub/.test(b));
    const unavailable = blocks.filter((b) => /ctx\.unavailable/.test(b));
    const store = blocks.filter((b) => /getObject\s*\(/.test(b));
    const script = blocks.filter((b) => isExcerpt(b, TITLES_SOURCE));
    assert.ok(native.length > 0, "a native handler that scopes by ctx.principal.sub");
    assert.ok(unavailable.length > 0, "the ctx.unavailable outage path");
    assert.ok(store.length > 0, "a store with getObject");
    assert.ok(script.length > 0, "an excerpt of the uploaded verb's script (TITLES_SOURCE)");
  });

  it("links the issues for what does not exist yet: stores by path prefix (#266) and HTTP native verbs (#541)", () => {
    const md = read(PAGE);
    for (const n of [266, 541]) {
      assert.match(
        md,
        new RegExp(`\\]\\(https://github\\.com/restact/restact-js/issues/${n}\\)`),
        `#${n}`,
      );
    }
  });

  it("links the core reference for native verbs and stores", () => {
    const md = read(PAGE);
    assert.match(md, /\]\([^)]*packages\/core\/README\.md#native-verbs\)/);
    assert.match(md, /\]\([^)]*packages\/core\/README\.md#stores\)/);
  });

  it("avoids the stock words the project's writing rules rule out", () => {
    const banned = /\b(seamless(ly)?|robust|leverag\w*|powerful|unlock\w*|delve\w*|simply)\b/i;
    for (const rel of [PAGE, "../README.md"]) {
      assert.doesNotMatch(read(rel), banned, rel);
    }
  });
});

describe("the links into the page", () => {
  it("README.md has a row in the 'Add it to your app' table that links docs/existing-data.md", () => {
    const md = read("../../../README.md");
    const start = md.indexOf("## Add it to your app");
    assert.notEqual(start, -1);
    const rest = md.slice(start + 1);
    const end = rest.search(/^## /m);
    const section = end === -1 ? rest : rest.slice(0, end);
    const rows = section
      .split("\n")
      .filter((l) => l.startsWith("|") && l.includes("](docs/existing-data.md"));
    assert.equal(rows.length, 1, "one table row links docs/existing-data.md");
  });

  it("docs/README.md links existing-data.md", () => {
    assert.match(read("../../../docs/README.md"), /\]\(existing-data\.md(#[^)]*)?\)/);
  });

  it("the Storage bullet of docs/mounting.md links existing-data.md", () => {
    const md = read("../../../docs/mounting.md");
    const m = /^- \*\*Storage\.\*\*[\s\S]*?(?=^- |^\s*$)/m.exec(md);
    assert.ok(m, "no Storage bullet");
    assert.match(m[0], /\]\(existing-data\.md(#[^)]*)?\)/);
  });
});

// Takes the fenced blocks of docs/external-executor.md by fence and first line, so that a test runs the page's own text.
import { readFileSync } from "node:fs";

export const GUIDE = "docs/external-executor.md";

export type Block = { lang: string; text: string };

export const readGuide = (): string =>
  readFileSync(new URL("../../../" + GUIDE, import.meta.url), "utf8");

export function blocksOf(markdown: string): Block[] {
  const found: Block[] = [];
  let open: { fence: string; lang: string; lines: string[] } | undefined;
  for (const line of markdown.split("\n")) {
    const fence = /^\s*(`{3,}|~{3,})\s*(\S*)/.exec(line);
    if (open === undefined) {
      if (fence) open = { fence: fence[1] as string, lang: fence[2] as string, lines: [] };
    } else if (fence && fence[2] === "" && (fence[1] as string).startsWith(open.fence)) {
      found.push({ lang: open.lang, text: open.lines.join("\n") + "\n" });
      open = undefined;
    } else {
      open.lines.push(line);
    }
  }
  if (open !== undefined) throw new Error(GUIDE + " has a fence that is not closed");
  return found;
}

// A JSON block starts with a bare brace, so its second line tells it apart.
export function firstLine(b: Block): string {
  const lines = b.text.split("\n");
  return lines[0] === "{" ? "{ " + (lines[1] ?? "").trim().replace(/,$/, "") : (lines[0] as string);
}

export function guideBlock(lang: string, first: string, markdown: string = readGuide()): string {
  const found = blocksOf(markdown).filter((b) => b.lang === lang && firstLine(b) === first);
  if (found.length !== 1) {
    throw new Error(
      GUIDE + " has " + found.length + " " + lang + ' blocks that begin "' + first + '", not one',
    );
  }
  return (found[0] as Block).text;
}

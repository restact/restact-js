// The refusal block form of ADR 0024 section 4, shared by the external front's catalogue and the executor server's.
// No I/O. A raw line goes through escapeAndCut, so it can never add a line that reads like Fix:, Opt-out: or Docs:.
import { escapeAndCut } from "./stubs.ts";

export type OptOut = "none" | { option: string; cost: string };
export type CatalogueBlock = {
  code: string;
  cause: string;
  fix: string;
  optOut: OptOut;
  raw?: string;
};

// A message shows at most this many blocks; the error that carries them holds all of them.
const MAX_BLOCKS = 16;

export function catalogueBlock(b: CatalogueBlock, docsPage: string): string {
  const lines = [
    "Cause: " + b.cause + ".",
    "Fix: " + b.fix + ".",
    b.optOut === "none"
      ? "Opt-out: none clears this."
      : "Opt-out: " + b.optOut.option + ". Its cost: " + b.optOut.cost,
    "Docs: " + docsPage + "#" + b.code,
  ];
  if (b.raw !== undefined) lines.push("Raw: " + escapeAndCut(b.raw).line);
  return lines.join("\n");
}

export function catalogueMessage(
  subject: string,
  blocks: readonly CatalogueBlock[],
  docsPage: string,
): string {
  const first = blocks[0];
  if (first === undefined) throw new TypeError("restact: a refusal is required");
  if (blocks.length === 1) {
    return (
      "restact: " +
      subject +
      " did not start (" +
      first.code +
      ").\n" +
      catalogueBlock(first, docsPage)
    );
  }
  const shownBlocks = blocks.slice(0, MAX_BLOCKS).map((b) => catalogueBlock(b, docsPage));
  const more = blocks.length - shownBlocks.length;
  const tail =
    more > 0
      ? "\n\nand " +
        String(more) +
        (more === 1 ? " more refusal" : " more refusals") +
        " of the same start."
      : "";
  return (
    "restact: " +
    subject +
    " did not start: " +
    String(blocks.length) +
    " preconditions failed.\n" +
    shownBlocks.join("\n\n") +
    tail
  );
}

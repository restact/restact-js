// The shared refusal block form (ADR 0024 section 4, reused by ADR 0042 section 10 for the front and the server).
// Each test name carries an X3a number.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { type CatalogueBlock, catalogueBlock, catalogueMessage } from "../src/catalogue.ts";
import { COST_BASE } from "../src/process/cost.ts";
import { type Refusal, type RefusalCode, refusalText } from "../src/process/refusals.ts";
import { escapeAndCut } from "../src/stubs.ts";

const block = (n: number): CatalogueBlock => ({
  code: "c" + String(n),
  cause: "cause " + String(n),
  fix: "fix " + String(n),
  optOut: "none",
});

describe("X3a.01 catalogueBlock", () => {
  test("none opt-out, no raw line", () => {
    assert.equal(
      catalogueBlock({ code: "c", cause: "x", fix: "y", optOut: "none" }, "p"),
      "Cause: x.\nFix: y.\nOpt-out: none clears this.\nDocs: p#c",
    );
  });
  test("an opt-out with a cost", () => {
    const text = catalogueBlock(
      { code: "c", cause: "x", fix: "y", optOut: { option: "o", cost: "k" } },
      "p",
    );
    assert.equal(text.split("\n")[2], "Opt-out: o. Its cost: k");
  });
  test("raw adds a fifth line, escaped and cut", () => {
    const text = catalogueBlock(
      { code: "c", cause: "x", fix: "y", optOut: "none", raw: "a\nb" },
      "p",
    );
    const lines = text.split("\n");
    assert.equal(lines.length, 5);
    assert.equal(lines[4], "Raw: " + escapeAndCut("a\nb").line);
  });
});

describe("X3a.02 catalogueMessage", () => {
  test("one block", () => {
    const m = catalogueMessage("s", [block(1)], "p");
    assert.equal(m, "restact: s did not start (c1).\n" + catalogueBlock(block(1), "p"));
    assert.ok(m.startsWith("restact: s did not start (c1).\nCause: "));
  });
  test("several blocks, none cut", () => {
    const m = catalogueMessage("s", [block(1), block(2)], "p");
    assert.equal(
      m,
      "restact: s did not start: 2 preconditions failed.\n" +
        catalogueBlock(block(1), "p") +
        "\n\n" +
        catalogueBlock(block(2), "p"),
    );
  });
  test("17 blocks show 16 and say one more", () => {
    const bs = Array.from({ length: 17 }, (_, i) => block(i + 1));
    const m = catalogueMessage("s", bs, "p");
    assert.equal(m.split("\n")[0], "restact: s did not start: 17 preconditions failed.");
    assert.ok(m.includes("#c16"));
    assert.ok(!m.includes("#c17"));
    assert.ok(m.endsWith("\n\nand 1 more refusal of the same start."));
  });
  test("18 blocks say two more", () => {
    const bs = Array.from({ length: 18 }, (_, i) => block(i + 1));
    assert.ok(
      catalogueMessage("s", bs, "p").endsWith("\n\nand 2 more refusals of the same start."),
    );
  });
});

describe("X3a.03 COST_BASE lives in process/cost.ts and the process text still carries it", () => {
  const golden = JSON.parse(
    readFileSync(new URL("./fixtures/process/refusal-texts.json", import.meta.url), "utf8"),
  ) as Record<string, { values: Record<string, string | number>; raw?: string; text: string }>;
  test("every golden text with a cost carries COST_BASE byte for byte", () => {
    let withCost = 0;
    for (const [code, g] of Object.entries(golden)) {
      if (!g.text.includes("Its cost: ")) continue;
      withCost++;
      const r = {
        code: code as RefusalCode,
        values: { ...g.values },
        ...(g.raw === undefined ? {} : { raw: g.raw }),
      } as Refusal;
      assert.ok(refusalText(r).includes(COST_BASE), code);
    }
    // A fixture with no costed code would pass the loop vacuously.
    assert.ok(withCost > 0);
  });
});

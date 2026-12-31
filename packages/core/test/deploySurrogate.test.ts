// A detail cut to a length bound must not end in half a surrogate pair: the problem document has to stay
// well-formed UTF-16 and parse with the core's own parser (ADR 0041; the 1024 cut of an invalid-source detail).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseJson } from "../src/json.ts";
import { deploy, ROUTE, rig, stored } from "./deploy.helpers.ts";
import { stubRunner } from "./helpers.ts";

const EMOJI = String.fromCodePoint(0x1f600);
const enc = encodeURIComponent;
// String.prototype.isWellFormed is ES2024 and the configured lib is ES2023, so check by code point.
function wellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

async function detailOf(res: Response, status: number): Promise<string> {
  assert.equal(res.status, status);
  const text = await res.text();
  const doc = parseJson(text) as { detail?: unknown } | undefined;
  assert.ok(
    doc && typeof doc === "object",
    "the problem document parses with the core's parseJson: " + text.slice(0, 80),
  );
  assert.equal(typeof doc.detail, "string");
  return doc.detail as string;
}

describe("a refusal detail stays well-formed when its bound falls inside a surrogate pair", () => {
  it("input_schema pointer: the 256 cut lands between the halves of an astral name", async () => {
    // "/properties/" is 12 characters, so 243 more put the high surrogate at index 255, the last one kept.
    const name = "a".repeat(243) + EMOJI;
    const schema = JSON.stringify({ properties: { [name]: { $id: "x" } } });
    const r = rig();
    const res = await deploy(r, ROUTE, { as: "alice", query: "input_schema=" + enc(schema) });
    const detail = await detailOf(res, 400);
    assert.match(detail, /input_schema is refused at \/properties\/a{243}/, "the pointer is named");
    assert.equal(wellFormed(detail), true, "no lone surrogate in the detail");
    assert.deepEqual(await stored(r), [], "nothing was deployed");
  });

  it("invalid-source detail: the 1024 cut lands between the halves of an astral character", async () => {
    const message = "x".repeat(1023) + EMOJI + "tail";
    const seen: string[] = [];
    const runner = Object.assign(stubRunner(), {
      preempts: true,
      validate(src: string) {
        seen.push(src);
        return Promise.resolve({
          ok: false as const,
          error: { code: "syntax-error", message, minted: true },
        });
      },
    });
    const r = rig({ runner });
    const res = await deploy(r, ROUTE, { as: "alice", src: "export default (" });
    const detail = await detailOf(res, 422);
    assert.equal(seen.length, 1, "the validate stub was reached");
    assert.ok(detail.startsWith("x".repeat(1023)), "the runner's text is carried");
    assert.equal(wellFormed(detail), true, "no lone surrogate in the detail");
    assert.deepEqual(await stored(r), []);
  });
});

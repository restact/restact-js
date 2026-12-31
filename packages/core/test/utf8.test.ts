// The strict decoder shared by the site checks, the MCP results and names, and an HTTP verb's file names, and the one
// measure of a stored value.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { utf8 } from "../src/objects.ts";
import { exactUtf8, jsonBytes } from "../src/utf8.ts";

const b = (...x: number[]) => new Uint8Array(x);
const MARK = [0xef, 0xbb, 0xbf];

describe("exactUtf8", () => {
  for (const [what, bytes, text] of [
    ["no bytes", b(), ""],
    ["a leading byte order mark is kept", b(...MARK, 0x61), "\u{feff}a"],
    ["a mark alone", b(...MARK), "\u{feff}"],
    ["two marks", b(...MARK, ...MARK), "\u{feff}\u{feff}"],
    ["a mark further in", b(0x61, ...MARK), "a\u{feff}"],
    ["four bytes for one character", b(0xf0, 0x9f, 0x98, 0x80), "\u{1f600}"],
    ["NUL", b(0), "\0"],
    ["a byte no text has", b(0x61, 0xff), undefined],
    ["a character cut short", b(0xe2, 0x82), undefined],
    ["an overlong form", b(0xc0, 0xaf), undefined],
    ["a surrogate", b(0xed, 0xa0, 0x80), undefined],
  ] as const) {
    it(what, () => assert.equal(exactUtf8(bytes), text));
  }

  it("reads the view and not its whole buffer, and changes nothing", () => {
    const whole = b(0xff, 0x61, 0x62, 0xff);
    assert.equal(exactUtf8(whole.subarray(1, 3)), "ab");
    assert.deepEqual(whole, b(0xff, 0x61, 0x62, 0xff));
  });

  it("differs from the decoder that drops the mark", () => {
    assert.equal(utf8(b(...MARK, 0x61)), "a");
  });
});

describe("jsonBytes", () => {
  for (const [what, v, n] of [
    ["an empty object", {}, 2],
    ["ASCII", { n: 1 }, 7],
    ["two bytes a character", { a: "\u{e9}" }, 10],
    ["four bytes for a surrogate pair", { a: "\u{1f600}" }, 12],
    ["a lone surrogate is written as an escape", { a: "\u{d800}" }, 14],
    ["a control character is written as an escape", { a: "\x01" }, 14],
    ["a member named __proto__", JSON.parse('{"__proto__":1}'), 15],
  ] as const) {
    it(what, () => assert.equal(jsonBytes(v), n));
  }
});

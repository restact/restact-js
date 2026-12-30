// The leak scan itself: a scan that misses a quote passes every test that uses it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertNoQuote, quoteOf } from "./leak.helpers.ts";

const VALUE = "hunter2-SECRET-VALUE-31337";

describe("the leak scan", () => {
  it("finds six characters of the value from any place in it", () => {
    for (let i = 0; i + 6 <= VALUE.length; i++) {
      const run = VALUE.slice(i, i + 6);
      assert.equal(quoteOf(`the body was ${run}`, VALUE), run);
    }
  });

  for (const encoding of ["base64", "base64url", "hex"] as const) {
    it(`finds eight characters of its ${encoding} from any place in it`, () => {
      const form = Buffer.from(VALUE).toString(encoding);
      for (let i = 0; i + 8 <= form.length; i++) {
        assert.ok(quoteOf(`<${form.slice(i, i + 8)}>`, VALUE), `from ${i}`);
      }
    });
  }

  it("finds a value shorter than a window, and nothing in a text without the value", () => {
    assert.equal(quoteOf("pin 4711.", "4711"), "4711");
    assert.equal(quoteOf("pin 471.", "4711"), undefined);
    assert.equal(quoteOf('{"restact_code":"invalid-input"}', VALUE), undefined);
  });

  it("refuses to scan for an empty value", () => {
    assert.throws(() => quoteOf("text", ""), /finds nothing/);
  });

  it("fails on the one text that quotes the value", () => {
    assert.doesNotThrow(() => assertNoQuote(["a", "b"], VALUE));
    assert.throws(() => assertNoQuote(["a", "tail: 31337", "ALUE-3"], VALUE), /ALUE-3/);
  });
});

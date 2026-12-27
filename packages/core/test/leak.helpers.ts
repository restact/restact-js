// One scan for every test that plants a secret value: a short quote of it counts as a leak, wherever in the value it
// starts. Plant a value that holds no word the server writes itself, such as "secret".
import assert from "node:assert/strict";

const PLAIN = 6;
// An encoding is scanned in longer windows: six hex digits turn up by chance in ids and hashes.
const ENCODED = 8;

// The first run of the value, or of its base64, base64url or hex, that the text holds. A value shorter than a window is
// looked for whole.
export function quoteOf(text: string, value: string): string | undefined {
  assert.notEqual(value, "", "a scan for nothing finds nothing");
  const raw = Buffer.from(value);
  const forms: [string, number][] = [
    [value, PLAIN],
    [raw.toString("base64"), ENCODED],
    [raw.toString("base64url"), ENCODED],
    [raw.toString("hex"), ENCODED],
  ];
  for (const [form, size] of forms) {
    for (let i = 0; i === 0 || i + size <= form.length; i++) {
      const run = form.slice(i, i + size);
      if (text.includes(run)) return run;
    }
  }
  return undefined;
}

export function assertNoQuote(texts: Iterable<string>, value: string, what = "the secret value") {
  for (const text of texts) {
    const run = quoteOf(text, value);
    assert.equal(run, undefined, `${what} is quoted ("${run}") in ${text.slice(0, 200)}`);
  }
}

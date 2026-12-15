// Tests for reasonOf and scrubText of the hosted measurements (#624): what a failure may say about itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reasonOf, scrubText } from "./hosted/measure.ts";

const err = (message: string, extra: object = {}) => Object.assign(new Error(message), extra);

test("the class name and a short message are kept", () => {
  assert.equal(reasonOf(new TypeError("bad input")), "TypeError: bad input");
});

test("a long or odd name falls back to Error, and a name is scrubbed like a message", () => {
  assert.equal(reasonOf(err("m", { name: "A".repeat(60) })), "Error: m");
  assert.equal(reasonOf(err("m", { name: "https://example.com/x" })), "Error: m");
  assert.equal(reasonOf(err("m", { name: "x@example.com" })), "Error: m");
  // A name that fits the class-name pattern is still cut when it is a key.
  assert.equal(reasonOf(err("m", { name: "a" + "0123456789abcdef".repeat(2) })), "Error: m");
});

test("a message over 160 characters is cut, and the flags still follow it", () => {
  const out = reasonOf(err("word ".repeat(100), { remote: true, retryable: true }));
  assert.ok(out.endsWith(" [remote retryable]"), out);
  assert.ok(out.length <= "Error: ".length + 160 + " [remote retryable]".length);
});

test("a string, a number and null are reasons without a throw", () => {
  assert.equal(reasonOf("plain text"), "Error: plain text");
  assert.equal(reasonOf(42), "Error");
  assert.equal(reasonOf(null), "Error");
  assert.equal(reasonOf(undefined), "Error");
});

test("a throwing getter reads as absent and never throws", () => {
  const e = {
    get name(): string {
      throw new Error("no name");
    },
    get message(): string {
      throw new Error("no message");
    },
    get remote(): boolean {
      throw new Error("no flag");
    },
  };
  assert.equal(reasonOf(e), "Error");
  assert.doesNotThrow(() =>
    reasonOf(
      new Proxy(
        {},
        {
          get: () => {
            throw new Error("trap");
          },
        },
      ),
    ),
  );
});

test("a 100 KB input finishes fast, with nothing of it past the first 2 KB", () => {
  for (const big of [
    "a".repeat(100_000),
    "a.".repeat(50_000),
    "http".repeat(25_000),
    "a/".repeat(50_000),
    "x@".repeat(50_000),
    " ".repeat(100_000) + "tail",
  ]) {
    const t = performance.now();
    const out = reasonOf(err(big));
    assert.ok(performance.now() - t < 500, "slow on " + big.slice(0, 8));
    assert.ok(out.length < 400, "long output for " + big.slice(0, 8));
  }
});

test("URLs, scheme-less hosts, emails and base64 runs are cut out", () => {
  const cases: [string, string][] = [
    ["see https://acct.example.com/a?b=c now", "see [url] now"],
    ["see //acct.example.com/a now", "see [url] now"],
    ["to restact-w8-front.acct.workers.dev failed", "to [host] failed"],
    ["to restact-w8-front.acct.workers.dev/path", "to [host]"],
    ["host example.com:8443 down", "host [host] down"],
    ["host example.com/x down", "host [host] down"],
    ["mail a.b+c@example.com now", "mail [email] now"],
    ["key ab+cd/efghijklmnopqrst1uv== end", "key [token] end"],
    ["key abc+def/g end", "key abc+def/g end"],
    ["the request/response bodies and a/b/c.ts", "the request/response bodies and a/b/c.ts"],
    ["secret abc/DEF+ghi0JKL1mno2PQR3stu4VWX5yz6ABC7def8GHI9 end", "secret [token] end"],
  ];
  for (const [input, want] of cases) assert.equal(scrubText(input), want, input);
});

test("32 hex digits and long keys are cut by the token rule alone", () => {
  assert.equal(scrubText("acct 9f8e7d6c5b4a39281706f5e4d3c2b1a0 x"), "acct [token] x");
  assert.equal(scrubText("a " + "0123456789abcdef".repeat(4)), "a [token]");
  assert.equal(scrubText("w8-gate-" + "0123456789abcdef".repeat(3)), "[token]");
  assert.equal(scrubText("restact-budget"), "restact-budget");
});

test("nothing scrubbed here leaks through reasonOf either", () => {
  const out = reasonOf(
    err("x https://a.example.com/p 9f8e7d6c5b4a39281706f5e4d3c2b1a0 me@example.com"),
  );
  assert.equal(out, "Error: x [url] [token] [email]");
});

test("a name of 32 hex digits led by a letter is cut to Error", () => {
  assert.equal(reasonOf(err("m", { name: "a9f8e7d6c5b4a39281706f5e4d3c2b1a" })), "Error: m");
});

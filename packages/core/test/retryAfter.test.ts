// ADR 0023 section 5 and ruling R-b: Retry-After on a "nothing ran" unavailable, the remaining whole seconds a driver
// gives in `retryAfterMs`, rounded up, 1 to 30, and 1 where it gives none. HTTP only: /mcp and core.invoke carry the
// detail alone (R-c, in clientTexts.test.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  INTEGRITY_MESSAGE,
  MARK,
  minted,
  OPERATOR_MESSAGE,
  viaHttp,
} from "./clientTexts.helpers.ts";
import { act, composeRig, post, prog, put as putC } from "./compose.helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { put } from "./invoke.helpers.ts";

async function header(outcome: unknown) {
  const r = rig();
  await put(r, "a:v");
  r.stub.handler = () => outcome as never;
  const a = await viaHttp(r, "a:v");
  assert.equal(r.stub.calls.length, 1, "the runner was reached");
  return a;
}

describe("Retry-After on a nothing-ran unavailable", () => {
  const seconds: [unknown, string][] = [
    [1, "1"],
    [999, "1"],
    [1000, "1"],
    [1001, "2"],
    [2500, "3"],
    [30_000, "30"],
    [45_000, "30"],
    // Zero is a valid field and still at least a second.
    [0, "1"],
  ];
  for (const [ms, want] of seconds) {
    it(`retryAfterMs ${ms} is ${want}`, async () => {
      const a = await header(minted("unavailable", MARK, { retryAfterMs: ms }));
      assert.equal(a.status, 503);
      assert.equal(a.retryAfter, want);
    });
  }

  // Not a usable number: the core falls back to 1 rather than send junk or none.
  const unusable: [string, unknown][] = [
    ["absent", undefined],
    ["a string", "2500"],
    ["null", null],
    ["negative", -1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["an object", { valueOf: () => 5000 }],
  ];
  for (const [what, ms] of unusable) {
    it(`retryAfterMs ${what} is 1`, async () => {
      const a = await header(
        minted("unavailable", MARK, ms === undefined ? {} : { retryAfterMs: ms }),
      );
      assert.equal(a.status, 503);
      assert.equal(a.retryAfter, "1");
    });
  }

  it("the header is a bare integer of seconds", async () => {
    const a = await header(minted("unavailable", MARK, { retryAfterMs: 2500 }));
    assert.match(a.retryAfter ?? "", /^[1-9][0-9]?$/);
  });
});

// Negative: no code but a driver-minted nothing-ran unavailable may ask a client to come back.
describe("no Retry-After", () => {
  const planted = { retryAfterMs: 5000 };
  const none: [string, unknown, number][] = [
    ["a minted timeout", minted("timeout", MARK, planted), 504],
    ["a minted host-error", minted("host-error", MARK, planted), 500],
    ["the integrity failure", minted("host-error", INTEGRITY_MESSAGE, planted), 500],
    ["the operator case", minted("unavailable", OPERATOR_MESSAGE, planted), 503],
    [
      "an unminted unavailable a verb returned",
      { ok: false, error: { code: "unavailable", message: "x", minted: false, ...planted } },
      422,
    ],
  ];
  for (const [what, outcome, status] of none) {
    it(`${what} carries none`, async () => {
      const a = await header(outcome);
      assert.equal(a.status, status);
      assert.equal(a.retryAfter, null);
    });
  }

  it("a minted unavailable a parent passed up from its child carries none, whatever the outcome's field says", async () => {
    const r = composeRig();
    await putC(r, "c:v", { src: prog(["err", "unavailable", "child down", true]) });
    await act(r, "p:v", [["call", "c:v"]], ["c:v"]);
    const inner = r.stub.handler;
    // The parent's refusal reaches the core with a retryAfterMs, as a runner that forwards the field would send it.
    r.stub.handler = async (c) => {
      const o = await inner(c);
      return !o.ok && c.source.includes('"call"')
        ? ({ ok: false, error: { ...o.error, retryAfterMs: 5000 } } as never)
        : o;
    };
    const res = await post(r, "p:v");
    assert.equal(res.status, 503);
    assert.equal(r.stub.calls.length, 2, "the parent and the child both ran");
    assert.equal(res.headers.get("retry-after"), null);
  });

  it("a request-deadline 504 carries none", async () => {
    const a = await header(minted("timeout", MARK, planted));
    assert.equal(a.retryAfter, null);
  });
});

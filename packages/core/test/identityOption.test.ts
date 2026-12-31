// ADR 0028 section 1: the `identity` option is checked when the core is built, and a key is never made up.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import vm from "node:vm";
import type { CoreOptions } from "../src/index.ts";
import { makeCore } from "./helpers.ts";
import { KEY } from "./identity.helpers.ts";

const build = (identity: unknown) => makeCore({ identity } as Partial<CoreOptions>);
const refuses = (identity: unknown, member: RegExp, why: string) =>
  assert.throws(
    () => build(identity),
    (e: unknown) => e instanceof TypeError && member.test(e.message),
    why,
  );
const key = (n: number) => new Uint8Array(n).fill(7);

describe("identity option: what a host may configure", () => {
  it("accepts a 32-byte key, a longer key, and a Buffer", () => {
    build({ pairwiseKey: key(32) });
    build({ pairwiseKey: key(64) });
    build({ pairwiseKey: Buffer.alloc(32, 1) });
  });

  it("accepts disclosure without a key, and a key beside disclosure", () => {
    build({ discloseRealIdentity: true });
    build({ discloseRealIdentity: true, pairwiseKey: key(32) });
  });

  it("accepts an Uint8Array from another realm (matched by tag)", () => {
    const foreign = vm.runInNewContext("new Uint8Array(32).fill(9)") as Uint8Array;
    assert.ok(!(foreign instanceof Uint8Array), "the array really is from another realm");
    build({ pairwiseKey: foreign });
  });

  it("accepts a claims allowlist in pairwise mode", () => {
    build({ pairwiseKey: key(32), claims: ["tenant", "email"] });
    build({ pairwiseKey: key(32), claims: [] });
  });

  for (const [what, identity, member] of [
    ["null", null, /identity/],
    ["an array", [], /identity/],
    ["a string", "key", /identity/],
    ["a number", 5, /identity/],
    ["an empty object (no key, no disclosure)", {}, /pairwiseKey/],
    ["disclosure explicitly off and no key", { discloseRealIdentity: false }, /pairwiseKey/],
    ["a key of 31 bytes", { pairwiseKey: key(31) }, /pairwiseKey/],
    ["an empty key", { pairwiseKey: new Uint8Array(0) }, /pairwiseKey/],
    ["a key given as a string", { pairwiseKey: "k".repeat(40) }, /pairwiseKey/],
    ["a key given as an array of numbers", { pairwiseKey: Array(32).fill(1) }, /pairwiseKey/],
    ["a key given as an ArrayBuffer", { pairwiseKey: new ArrayBuffer(32) }, /pairwiseKey/],
    [
      "a key beside disclosure that is too short",
      { discloseRealIdentity: true, pairwiseKey: key(8) },
      /pairwiseKey/,
    ],
    ["an unknown key", { pairwiseKey: key(32), pairwiseKay: 1 }, /pairwiseKay/],
    [
      "discloseRealIdentity that is not a boolean",
      { pairwiseKey: key(32), discloseRealIdentity: "yes" },
      /discloseRealIdentity/,
    ],
    ["claims that is not an array", { pairwiseKey: key(32), claims: "tenant" }, /claims/],
    ["claims holding a non-string", { pairwiseKey: key(32), claims: ["tenant", 5] }, /claims/],
    ["claims holding an empty name", { pairwiseKey: key(32), claims: [""] }, /claims/],
    ["claims holding a duplicate", { pairwiseKey: key(32), claims: ["a", "a"] }, /claims/],
    // D3: the real subject must not reach a verb through claim().
    ["claims holding sub", { pairwiseKey: key(32), claims: ["tenant", "sub"] }, /claims|sub/],
    ["claims holding act", { pairwiseKey: key(32), claims: ["act"] }, /claims|act/],
    // The list would limit nothing under disclosure, so it is a mistake.
    [
      "a claims list beside disclosure",
      { discloseRealIdentity: true, claims: ["tenant"] },
      /claims/,
    ],
  ] as [string, unknown, RegExp][]) {
    it(`createCore throws a TypeError naming the member for ${what}`, () => {
      refuses(identity, member, what);
    });
  }

  it("leaves the host's key bytes alone", () => {
    const k = new Uint8Array(KEY);
    build({ pairwiseKey: k });
    assert.deepEqual(k, KEY);
  });
});

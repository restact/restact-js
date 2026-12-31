// ADR 0038 section 5: the per-tree identifier cache is keyed by the pair of principal subject and owner, so a tree whose
// frames run as different principals never reads one principal's identifier for another. Driven through frameView, the
// seam a host cannot reach over HTTP.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkIdentity, frameView, type PairwiseCache } from "../src/identity.ts";
import { expectedPairwise, KEY, principal } from "./identity.helpers.ts";

const ctx = () => {
  const id = checkIdentity({ pairwiseKey: KEY });
  assert.ok(id, "the identity option parsed");
  return id;
};

describe("frameView with one cache for a tree", () => {
  it("(bob, alice) then (alice, alice) are two values, each the draft's construction", async () => {
    const cache: PairwiseCache = new Map();
    const a = await frameView(ctx(), principal("bob"), "alice", cache);
    const b = await frameView(ctx(), principal("alice"), "alice", cache);
    assert.equal(a.subject, expectedPairwise("alice", "bob"));
    assert.equal(b.subject, expectedPairwise("alice", "alice"));
    assert.notEqual(a.subject, b.subject);
  });
  it("the reverse order gives the same two values", async () => {
    const cache: PairwiseCache = new Map();
    const b = await frameView(ctx(), principal("alice"), "alice", cache);
    const a = await frameView(ctx(), principal("bob"), "alice", cache);
    assert.equal(b.subject, expectedPairwise("alice", "alice"));
    assert.equal(a.subject, expectedPairwise("alice", "bob"));
  });
  it("two principals for a verb with no owner are two values", async () => {
    const cache: PairwiseCache = new Map();
    const a = await frameView(ctx(), principal("bob"), null, cache);
    const b = await frameView(ctx(), principal("alice"), null, cache);
    assert.equal(a.subject, expectedPairwise(null, "bob"));
    assert.equal(b.subject, expectedPairwise(null, "alice"));
  });
  // A key made by joining the two would give "abc" for both pairs, so the second read the first's value.
  it("pairs whose parts join to one string do not share an entry", async () => {
    const cache: PairwiseCache = new Map();
    const a = await frameView(ctx(), principal("a"), "bc", cache);
    const b = await frameView(ctx(), principal("ab"), "c", cache);
    assert.equal(a.subject, expectedPairwise("bc", "a"));
    assert.equal(b.subject, expectedPairwise("c", "ab"));
  });
  it("the same pair twice reuses one computation", async () => {
    const cache: PairwiseCache = new Map();
    await frameView(ctx(), principal("bob"), "alice", cache);
    const size = cache.size;
    const again = await frameView(ctx(), principal("bob"), "alice", cache);
    assert.equal(cache.size, size, "no second entry");
    assert.equal(again.subject, expectedPairwise("alice", "bob"));
  });
});

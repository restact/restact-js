// The tenant a call tree carries is cached per caller key (callTree.ts), so a repeat caller costs no digest while its call
// holds an admission slot, and the cache is bounded.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { tenantOf } from "../src/callTree.ts";

const digests = () => mock.method(crypto.subtle, "digest");
const TENANT = /^[0-9a-f]{32}$/;

describe("tenantOf's cache", () => {
  it("a repeat caller costs no digest, and the same tenant", async () => {
    const d = digests();
    try {
      const first = await tenantOf(true, "cache-repeat");
      assert.match(first ?? "", TENANT);
      assert.equal(d.mock.callCount(), 1);
      assert.equal(await tenantOf(true, "cache-repeat"), first);
      assert.equal(d.mock.callCount(), 1, "the repeat computed a digest");
    } finally {
      d.mock.restore();
    }
  });

  it("the anonymous bucket and a host with no provider need no digest", async () => {
    const d = digests();
    try {
      assert.equal(await tenantOf(true, null), "anon");
      assert.equal(await tenantOf(false, "x"), undefined);
      assert.equal(d.mock.callCount(), 0);
    } finally {
      d.mock.restore();
    }
  });

  it("holds at most 1024 callers and drops the oldest first", async () => {
    const N = 1024;
    for (let i = 0; i < N; i++) await tenantOf(true, `bound-a${i}`); // the cache now holds exactly these
    const d = digests();
    try {
      await tenantOf(true, "bound-b"); // a 1025th caller evicts bound-a0
      assert.equal(d.mock.callCount(), 1);
      await tenantOf(true, "bound-a1");
      assert.equal(d.mock.callCount(), 1, "a caller inside the bound was evicted");
      await tenantOf(true, "bound-a0");
      assert.equal(d.mock.callCount(), 2, "the oldest caller stayed past the bound");
    } finally {
      d.mock.restore();
    }
  });
});

// ADR 0028 slice 1 and section 3: the key cannot be read back, and a frame whose key or owner is unusable fails
// closed. Driven through the exported checkIdentity and frameView, the seam a host cannot reach over HTTP.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkIdentity, frameView, type PairwiseCache } from "../src/identity.ts";
import { rig } from "./dataPlane.helpers.ts";
import { KEY, principal } from "./identity.helpers.ts";

const pairwise = () => checkIdentity({ pairwiseKey: KEY });

describe("the imported key", () => {
  it("is non-extractable and refuses export", async () => {
    const id = pairwise();
    assert.ok(id?.key, "a key was imported");
    const key = await id.key;
    assert.equal(key.extractable, false);
    await assert.rejects(crypto.subtle.exportKey("raw", key));
  });
});

describe("a frame view when the key import failed", () => {
  // A rejected key stands for an import the platform refused; each view must then throw for a signed-in caller.
  const broken = () => {
    const key = Promise.reject(new Error("import refused"));
    key.catch(() => {}); // the anonymous case never reads it
    return { disclose: false, claims: new Set<string>(), key };
  };

  it("rejects for a signed-in caller, so no verb runs with a wrong or missing subject", async () => {
    await assert.rejects(frameView(broken(), principal("bob"), "alice", new Map()));
    await assert.rejects(frameView(broken(), principal("bob"), null, new Map()));
  });

  it("still answers for the anonymous caller, who needs no key", async () => {
    const v = await frameView(broken(), principal(null), "alice", new Map());
    assert.equal(v.anonymous, true);
    assert.equal(v.subject, undefined);
  });

  it("rejects when the option holds no key and does not disclose", async () => {
    const id = { disclose: false, claims: new Set<string>() };
    await assert.rejects(frameView(id, principal("bob"), "alice", new Map()));
  });
});

describe("a malformed stored owner", () => {
  const id = () => pairwise() as NonNullable<ReturnType<typeof pairwise>>;
  // A record the core did not write: an owner that is not a string must never share a cache entry with the string.
  for (const [what, bad, good] of [
    ["an array holding the name", ["alice"], "alice"],
    ["a number", 5, "5"],
    ["an object", { toString: () => "alice" }, "alice"],
  ] as const) {
    it(`${what} does not reuse the identifier cached for ${JSON.stringify(good)}`, async () => {
      const cache: PairwiseCache = new Map();
      const p = principal("bob");
      await frameView(id(), p, good, cache);
      await assert.rejects(frameView(id(), p, bad as unknown as string, cache));
    });
  }

  it("an array owner is refused with no earlier entry as well", async () => {
    await assert.rejects(frameView(id(), principal("bob"), ["alice"] as never, new Map()));
  });
});

describe("the identity option is read once and checked as copied", () => {
  it("a key whose length property is faked is refused, not imported at its real size", () => {
    const short = new Uint8Array(16);
    Object.defineProperty(short, "length", { value: 32 });
    assert.throws(() => rig({ identity: { pairwiseKey: short } }), TypeError);
  });

  it("a claims list whose element changes between reads is refused", () => {
    let reads = 0;
    const claims: string[] = [];
    Object.defineProperty(claims, "0", { get: () => (reads++ === 0 ? "tenant" : "") });
    claims.length = 1;
    assert.throws(() => rig({ identity: { pairwiseKey: KEY, claims } }), TypeError);
  });
});

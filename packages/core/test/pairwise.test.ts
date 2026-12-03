// ADR 0028 section 3: the pairwise derivation against the draft's appendix-pairwise values. The module is loaded
// inside each test so a missing implementation fails the test, not the file.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectedPairwise, KEY, PAIRWISE_RE, VECTORS } from "./identity.helpers.ts";

type Derive = (key: CryptoKey, owner: string | null, sub: string) => Promise<string>;
async function derive(): Promise<Derive> {
  const m = (await import(new URL("../src/identity.ts", import.meta.url).href)) as {
    pairwiseSubject?: Derive;
  };
  assert.equal(typeof m.pairwiseSubject, "function", "src/identity.ts must export pairwiseSubject");
  return m.pairwiseSubject as Derive;
}
const hmacKey = (bytes: Uint8Array = KEY) =>
  crypto.subtle.importKey("raw", new Uint8Array(bytes), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);

describe("the fixtures", () => {
  // Guards the helper the behaviour tests compare against: it must reproduce the published values.
  for (const v of VECTORS) {
    it(`the independent derivation gives the draft's value for owner ${JSON.stringify(v.owner)} and caller ${v.caller}`, () => {
      assert.equal(expectedPairwise(v.owner, v.caller), v.result);
    });
  }
});

describe("pairwiseSubject (appendix-pairwise, key 00 to 1f)", () => {
  for (const v of VECTORS) {
    it(`owner ${JSON.stringify(v.owner)}, caller ${v.caller}: ${v.result}`, async () => {
      assert.equal(await (await derive())(await hmacKey(), v.owner, v.caller), v.result);
    });
  }

  it("keeps alice+bob and alic+ebob apart (the length prefix)", async () => {
    const f = await derive();
    const k = await hmacKey();
    assert.notEqual(await f(k, "alice", "bob"), await f(k, "alic", "ebob"));
  });

  it("counts the owner's length in UTF-8 octets, not characters", async () => {
    const f = await derive();
    // U+00E9 is one character and two octets; a length of 1 gives a different value.
    assert.equal(await f(await hmacKey(), "é", "bob"), VECTORS[3]?.result);
  });

  it("separates an absent owner from an empty-string owner", async () => {
    const f = await derive();
    const k = await hmacKey();
    assert.notEqual(await f(k, null, "bob"), await f(k, "", "bob"));
  });

  it("gives 43 unpadded base64url characters, at most 64 as the draft allows", async () => {
    const f = await derive();
    const k = await hmacKey();
    for (const [o, s] of [
      ["alice", "bob"],
      [null, "x"],
      ["o".repeat(300), "s".repeat(300)],
    ] as const) {
      const out = await f(k, o, s);
      assert.match(out, PAIRWISE_RE);
      assert.equal(out.length, 43);
    }
  });

  it("is a function of the key, the owner and the caller, the same every time", async () => {
    const f = await derive();
    const a = await hmacKey();
    const b = await hmacKey(new Uint8Array(32).fill(1));
    assert.equal(await f(a, "alice", "bob"), await f(a, "alice", "bob"));
    assert.notEqual(await f(a, "alice", "bob"), await f(b, "alice", "bob"));
    assert.notEqual(await f(a, "alice", "bob"), await f(a, "alice", "carol"));
    assert.notEqual(await f(a, "alice", "bob"), await f(a, "bob", "bob"));
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ArtifactStore } from "../../src/index.ts";

type Factory = () => ArtifactStore | Promise<ArtifactStore>;

// A view into the middle of a larger buffer: the aliasing hazard of a pooled Node allocation, with no Node import.
function view(values: number[]): Uint8Array {
  const v = new Uint8Array(new ArrayBuffer(64), 8, values.length);
  v.set(values);
  return v;
}

// Runs against any ArtifactStore so a host's blob store is held to the same contract.
export function artifactStoreContract(name: string, make: Factory) {
  describe(`ArtifactStore contract: ${name}`, () => {
    it("answers undefined for a miss", async () => {
      assert.equal(await (await make()).get("k"), undefined);
    });

    it("round-trips bytes", async () => {
      const s = await make();
      await s.put("k", new Uint8Array([1, 2, 3]));
      assert.deepEqual(await s.get("k"), new Uint8Array([1, 2, 3]));
    });

    it("put on an existing key replaces it", async () => {
      const s = await make();
      await s.put("k", new Uint8Array([1, 2, 3]));
      await s.put("k", new Uint8Array([9]));
      assert.deepEqual(await s.get("k"), new Uint8Array([9]));
    });

    it("copies in and out: neither the input nor a result aliases the stored bytes", async () => {
      const s = await make();
      const input = view([1, 2, 3]);
      await s.put("k", input);
      input[0] = 9;
      const out = await s.get("k");
      assert.deepEqual([...(out ?? [])], [1, 2, 3], "mutating the input after put");
      if (out) out[1] = 9;
      assert.deepEqual([...((await s.get("k")) ?? [])], [1, 2, 3], "mutating a result");
    });

    it("round-trips 3 MiB byte for byte", async () => {
      const s = await make();
      const big = new Uint8Array(3 * 1024 * 1024);
      for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >> 8)) & 255;
      await s.put("big", big);
      const got = await s.get("big");
      assert.equal(got?.byteLength, big.byteLength);
      assert.ok(
        got?.every((b, i) => b === big[i]),
        "bytes differ",
      );
    });

    it("reads a zero-length artifact back as a Uint8Array of length 0", async () => {
      const s = await make();
      await s.put("empty", new Uint8Array(0));
      const got = await s.get("empty");
      assert.ok(got instanceof Uint8Array);
      assert.equal(got.length, 0);
    });
  });
}

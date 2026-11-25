import assert from "node:assert/strict";
import type { ArtifactStore } from "../index.ts";
import type { TestApi } from "./index.ts";

type Factory = () => ArtifactStore | Promise<ArtifactStore>;

// A view into the middle of a larger buffer: the aliasing hazard of a pooled Node allocation, with no Node import.
function view(values: number[]): Uint8Array {
  const v = new Uint8Array(new ArrayBuffer(64), 8, values.length);
  v.set(values);
  return v;
}

// Any Uint8Array passes, a Node subclass included; deepEqual would compare prototypes.
function assertBytes(got: Uint8Array | undefined, want: number[], msg?: string) {
  assert.ok(got instanceof Uint8Array, msg ?? "bytes come back as a Uint8Array");
  assert.deepEqual([...got], want, msg);
}

// Runs against any ArtifactStore so a host's blob store is held to the same contract.
export function artifactStoreContract(t: TestApi, name: string, make: Factory) {
  t.describe(`ArtifactStore contract: ${name}`, () => {
    t.it("answers undefined for a miss", async () => {
      assert.equal(await (await make()).get("k"), undefined);
    });

    t.it("round-trips bytes", async () => {
      const s = await make();
      await s.put("k", new Uint8Array([1, 2, 3]));
      assertBytes(await s.get("k"), [1, 2, 3]);
    });

    t.it("put on an existing key replaces it", async () => {
      const s = await make();
      await s.put("k", new Uint8Array([1, 2, 3]));
      await s.put("k", new Uint8Array([9]));
      assertBytes(await s.get("k"), [9]);
    });

    t.it("copies in and out: neither the input nor a result aliases the stored bytes", async () => {
      const s = await make();
      const input = view([1, 2, 3]);
      await s.put("k", input);
      input[0] = 9;
      const out = await s.get("k");
      assert.deepEqual([...(out ?? [])], [1, 2, 3], "mutating the input after put");
      if (out) out[1] = 9;
      assert.deepEqual([...((await s.get("k")) ?? [])], [1, 2, 3], "mutating a result");
    });

    t.it("round-trips 3 MiB byte for byte", async () => {
      const s = await make();
      const big = new Uint8Array(3 * 1024 * 1024);
      // Every 4-byte word holds its own offset, so no chunk of the artifact equals another.
      const dv = new DataView(big.buffer);
      for (let i = 0; i < big.length; i += 4) dv.setUint32(i, i);
      await s.put("big", big);
      const got = await s.get("big");
      assert.equal(got?.byteLength, big.byteLength);
      assert.ok(
        got?.every((b, i) => b === big[i]),
        "bytes differ",
      );
    });

    t.it("reads a zero-length artifact back as a Uint8Array of length 0", async () => {
      const s = await make();
      await s.put("empty", new Uint8Array(0));
      const got = await s.get("empty");
      assert.ok(got instanceof Uint8Array);
      assert.equal(got.length, 0);
    });

    // The request deadline (#240): see the object contract. A trailing unaborted `{ signal }` changes no answer.
    t.it(
      "accepts a trailing unaborted { signal } on get and put and answers as without one",
      async () => {
        const s = await make();
        const o = { signal: new AbortController().signal };
        const get = s.get as (
          k: string,
          opts: typeof o,
        ) => Promise<Uint8Array | undefined> | Uint8Array | undefined;
        const put = s.put as (k: string, b: Uint8Array, opts: typeof o) => Promise<void> | void;
        assert.equal(await get.call(s, "k", o), undefined);
        await put.call(s, "k", new Uint8Array([1, 2, 3]), o);
        assertBytes(await get.call(s, "k", o), [1, 2, 3]);
        assertBytes(await s.get("k"), [1, 2, 3]);
      },
    );
  });
}

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { artifactStoreContract, verbStoreContract } from "../src/contract/index.ts";
import { memoryStore } from "../src/index.ts";

// A Buffer copy, which Node pools for small sizes (its .buffer is larger than the bytes), as node-postgres returns:
// a Buffer is a Uint8Array, so a store that returns one is correct.
const asBuffer = (u: Uint8Array) => Buffer.from(u);

artifactStoreContract({ describe, it }, "a store that returns Buffers", () => {
  const { artifacts } = memoryStore();
  return {
    put: artifacts.put,
    get: async (k) => {
      const b = await artifacts.get(k);
      return b && asBuffer(b);
    },
  };
});
verbStoreContract({ describe, it }, "a store that returns Buffers", () => {
  const { verbs } = memoryStore();
  return {
    ...verbs,
    get: async (p, n) => {
      const r = await verbs.get(p, n);
      return r && { ...r, code: asBuffer(r.code) };
    },
  };
});

// The suite's own cases are callable through the injected TestApi, so a bad store can be shown to fail one.
describe("the artifact suite rejects a store that repeats a chunk", () => {
  it("fails the 3 MiB case for a store that returns its first MiB three times", async () => {
    const cases = new Map<string, () => unknown>();
    artifactStoreContract(
      { describe: (_n, fn) => fn(), it: (n, fn) => cases.set(n, fn) },
      "repeats",
      () => {
        const { artifacts } = memoryStore();
        return {
          put: artifacts.put,
          get: async (k) => {
            const b = await artifacts.get(k);
            if (!b || b.length < 3 << 20) return b;
            const out = new Uint8Array(b.length);
            for (let c = 0; c < 3; c++) out.set(b.subarray(0, 1 << 20), c << 20);
            return out;
          },
        };
      },
    );
    const big = cases.get("round-trips 3 MiB byte for byte");
    assert.ok(big, "the suite still has the 3 MiB case");
    await assert.rejects(async () => big(), /bytes differ/);
  });
});

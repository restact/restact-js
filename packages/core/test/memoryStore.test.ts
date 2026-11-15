import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import { objectStoreContract } from "./contract/objectStore.ts";
import { verbStoreContract } from "./contract/verbStore.ts";

objectStoreContract("memoryStore().objects", () => memoryStore().objects, { children: true });
verbStoreContract("memoryStore().verbs", () => memoryStore().verbs);

describe("memoryStore()", () => {
  it("is writable with atomic conditional writes, so the core serves writes on it", () => {
    const { objects, verbs } = memoryStore();
    assert.equal(objects.atomicConditional, true);
    assert.equal(verbs.atomicConditional, true);
  });

  it("is synchronous: composed children read it in process", () => {
    const { objects, verbs, artifacts } = memoryStore();
    assert.equal(objects.sync, true);
    assert.equal(verbs.sync, true);
    assert.equal(artifacts.sync, true);
    const r = objects.putObject?.("/a", { owner: "a", members: {} }, null);
    assert.equal(r instanceof Promise, false);
  });

  it("implements getAccess so a non-reader's refusal does not scale with object size", () => {
    assert.equal(typeof memoryStore().objects.getAccess, "function");
  });

  it("children: every direct child in one page with no next, sorted by code unit", async () => {
    const { objects } = memoryStore();
    assert.equal(typeof objects.children, "function");
    // Inserted out of order; "B" < "a" < "é" by code unit, not by locale.
    for (const k of ["/p/é", "/p/a", "/p/B", "/p/a/deep", "/q/z"]) {
      await objects.putObject?.(k, { owner: "a", members: {} }, null);
    }
    assert.deepEqual(await objects.children?.("/p"), { items: ["/p/B", "/p/a", "/p/é"] });
  });

  it("keeps stores independent between calls", async () => {
    const a = memoryStore();
    const b = memoryStore();
    await a.objects.putObject?.("/a", { owner: "a", members: {} }, null);
    assert.equal(await b.objects.getObject("/a"), undefined);
  });

  it("round-trips artifacts and answers undefined for a miss", async () => {
    const { artifacts } = memoryStore();
    assert.equal(await artifacts.get("k"), undefined);
    await artifacts.put("k", new Uint8Array([1, 2, 3]));
    assert.deepEqual(await artifacts.get("k"), new Uint8Array([1, 2, 3]));
  });

  it("artifacts are copied both ways, including from a Node Buffer", async () => {
    const { artifacts } = memoryStore();
    // Buffer.slice is a view, not a copy, so a Buffer is the input that exposes aliasing.
    const input = Buffer.from([1, 2, 3]);
    await artifacts.put("k", input);
    input[0] = 9;
    const out = await artifacts.get("k");
    assert.deepEqual([...(out ?? [])], [1, 2, 3], "mutating the input after put");
    if (out) out[1] = 9;
    assert.deepEqual([...((await artifacts.get("k")) ?? [])], [1, 2, 3], "mutating a result");
  });
});

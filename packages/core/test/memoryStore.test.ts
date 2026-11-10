import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import { objectStoreContract } from "./contract/objectStore.ts";
import { verbStoreContract } from "./contract/verbStore.ts";

objectStoreContract("memoryStore().objects", () => memoryStore().objects);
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
});

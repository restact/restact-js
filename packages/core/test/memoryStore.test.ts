import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/index.ts";
import { artifactStoreContract } from "./contract/artifactStore.ts";
import { objectStoreContract } from "./contract/objectStore.ts";
import { verbStoreContract } from "./contract/verbStore.ts";

objectStoreContract("memoryStore().objects", () => memoryStore().objects);
verbStoreContract("memoryStore().verbs", () => memoryStore().verbs);
artifactStoreContract("memoryStore().artifacts", () => memoryStore().artifacts);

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
});

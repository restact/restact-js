import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  artifactStoreContract,
  objectStoreContract,
  verbStoreContract,
} from "../src/contract/index.ts";
import { memoryStore, type ObjectStore } from "../src/index.ts";

objectStoreContract({ describe, it }, "memoryStore().objects", () => memoryStore().objects);
// memoryStore answers one page; this re-pages children one key at a time, as a database store does, so the paging
// cases really send cursors. `offset` makes a probe store that pages by position instead of by key.
function pagedObjects(inner: ObjectStore, offset = false): ObjectStore {
  return {
    ...inner,
    children: async (path, cursor) => {
      const all = [...((await inner.children?.(path))?.items ?? [])].sort();
      const rest = offset
        ? all.slice(cursor === undefined ? 0 : Number(cursor))
        : all.filter((k) => cursor === undefined || k > cursor);
      const items = rest.slice(0, 1);
      const last = items[0];
      const pos = (cursor === undefined ? 0 : Number(cursor)) + 1;
      return rest.length > 1 && last ? { items, next: offset ? String(pos) : last } : { items };
    },
  };
}
objectStoreContract({ describe, it }, "memoryStore().objects re-paged", () =>
  pagedObjects(memoryStore().objects),
);

describe("the object suite rejects a store that pages children by offset", () => {
  it("fails the key-paging case for it", async () => {
    const cases = new Map<string, () => unknown>();
    objectStoreContract(
      { describe: (_n, fn) => fn(), it: (n, fn) => cases.set(n, fn as () => unknown) },
      "offset",
      () => pagedObjects(memoryStore().objects, true),
    );
    const c = [...cases].find(([n]) => n.startsWith("children pages by key"));
    assert.ok(c, "the suite has the key-paging case");
    await assert.rejects(async () => c[1]());
  });
});
verbStoreContract({ describe, it }, "memoryStore().verbs", () => memoryStore().verbs);
artifactStoreContract({ describe, it }, "memoryStore().artifacts", () => memoryStore().artifacts);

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

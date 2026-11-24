import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  artifactStoreContract,
  objectStoreContract,
  verbStoreContract,
} from "../src/contract/index.ts";
import { memoryStore, type ObjectStore } from "../src/index.ts";
import { syncVerbs } from "./candidates.helpers.ts";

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
      return rest.length > 1 && last
        ? { items, next: offset ? String(Number(cursor ?? 0) + 1) : last }
        : { items };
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

// #241: the in-memory answer is exactly the matching headers, so a core built on it reads nothing else.
describe("memoryStore().verbs.candidates", () => {
  const enc = (t: string) => new TextEncoder().encode(t);
  const put = (
    v: ReturnType<typeof memoryStore>["verbs"],
    pattern: string,
    name: string,
    owner = "alice",
  ) => {
    const r = v.put?.(
      {
        pattern,
        name,
        declarations: { kind: "function" },
        owner,
        lang: "javascript",
        code: enc("x"),
      },
      null,
    );
    assert.equal(typeof r, "string", `put ${pattern}:${name}`);
    return r as string;
  };
  const segs = (p: string) => (p === "" ? [] : p.split("/"));
  const matches = (pattern: string, path: string) => {
    const ps = segs(pattern);
    const xs = segs(path);
    return ps.length <= xs.length && ps.every((s, i) => s === "{id}" || s === xs[i]);
  };
  const route = (h: { pattern: string; name: string }) => `${h.pattern}:${h.name}`;
  const grow = (alpha: string[], max: number) => {
    let level: string[][] = [[]];
    const all: string[][] = [[]];
    for (let d = 0; d < max; d++) {
      level = level.flatMap((p) => alpha.map((a) => [...p, a]));
      all.push(...level);
    }
    return all.map((p) => p.join("/"));
  };

  it("is a function on the store", () => {
    assert.equal(typeof memoryStore().verbs.candidates, "function");
  });

  it("answers exactly the matching headers for every path over a dense catalog: no extras, none missing", () => {
    const verbs = syncVerbs(memoryStore().verbs);
    const patterns = grow(["a", "b", "{id}"], 3);
    for (const p of patterns) for (const n of ["v", "w"]) put(verbs, p, n);
    const all = verbs.list().items;
    assert.equal(all.length, patterns.length * 2);
    const checked: string[] = [];
    for (const path of grow(["a", "b", "c", "{id}"], 4)) {
      for (const name of [undefined, "v", "w"]) {
        const want = all
          .filter((h) => matches(h.pattern, path) && (name === undefined || h.name === name))
          .map(route)
          .sort();
        const got = (
          name === undefined ? verbs.candidates(path) : verbs.candidates(path, name)
        ) as {
          pattern: string;
          name: string;
        }[];
        assert.deepEqual(got.map(route).sort(), want, `path ${JSON.stringify(path)} name ${name}`);
      }
      checked.push(path);
    }
    assert.ok(checked.length > 300, "the walk covered the paths");
  });

  it("does not answer a sibling that only shares a prefix, a deeper pattern, or another name", () => {
    const verbs = syncVerbs(memoryStore().verbs);
    for (const [p, n] of [
      ["a/b/c", "v"],
      ["a/b-x", "v"],
      ["a/bc", "v"],
      ["a/b/c/d", "v"],
      ["a/b", "w"],
      ["a/b", "v"],
    ] as const) {
      put(verbs, p, n);
    }
    const got = verbs.candidates("a/b/c", "v") as { pattern: string; name: string }[];
    assert.deepEqual(got.map(route).sort(), ["a/b/c:v", "a/b:v"]);
  });

  it("answers a path segment that is literally {id} once", () => {
    const verbs = syncVerbs(memoryStore().verbs);
    put(verbs, "a/{id}", "v");
    put(verbs, "{id}", "v");
    const got = verbs.candidates("a/{id}", "v") as { pattern: string; name: string }[];
    assert.deepEqual(got.map(route).sort(), ["a/{id}:v", "{id}:v"].sort());
  });

  it("is synchronous: an array comes back, not a promise, named or not", () => {
    const verbs = syncVerbs(memoryStore().verbs);
    put(verbs, "a", "v");
    for (const got of [verbs.candidates("a/b", "v"), verbs.candidates("a/b")]) {
      assert.equal(got instanceof Promise, false);
      assert.equal(Array.isArray(got), true);
    }
  });

  it("carries no code, and each answer is a copy the caller may edit", () => {
    const verbs = syncVerbs(memoryStore().verbs);
    put(verbs, "a", "v");
    const first = verbs.candidates("a", "v") as Record<string, unknown>[];
    assert.equal("code" in (first[0] ?? {}), false);
    (first[0] as Record<string, unknown>).owner = "mallory";
    first.length = 0;
    const again = verbs.candidates("a", "v") as { owner: string }[];
    assert.equal(again.length, 1);
    assert.equal(again[0]?.owner, "alice");
  });

  it("a delete removes the header from every answer, and a deleted branch can be built again", () => {
    const verbs = syncVerbs(memoryStore().verbs);
    const deep = "a/b/c/d/e";
    const v1 = put(verbs, deep, "v");
    put(verbs, "a", "v");
    assert.equal(verbs.delete?.(deep, "v", v1), true);
    assert.deepEqual(
      (verbs.candidates(`${deep}/f`, "v") as { pattern: string }[]).map((h) => h.pattern),
      ["a"],
    );
    assert.deepEqual(
      verbs.candidates("a/b/c/d/e").map((h) => route(h)),
      ["a:v"],
    );
    const v2 = put(verbs, deep, "v", "bob");
    const got = verbs.candidates(deep, "v") as {
      pattern: string;
      owner: string;
      version: string;
    }[];
    assert.deepEqual(
      got.map((h) => [h.pattern, h.owner]).sort(),
      [
        [deep, "bob"],
        ["a", "alice"],
      ].sort(),
    );
    assert.equal(got.find((h) => h.pattern === deep)?.version, v2);
  });

  it("deleting every header leaves nothing to answer, and many delete-and-create rounds stay exact", () => {
    const verbs = syncVerbs(memoryStore().verbs);
    for (let round = 0; round < 50; round++) {
      const vs = ["x/y/z", "x/y", "x", ""].map((p) => [p, put(verbs, p, "v")] as const);
      assert.equal(verbs.candidates("x/y/z/w", "v").length, 4);
      for (const [p, ver] of vs) assert.equal(verbs.delete?.(p, "v", ver), true);
      assert.deepEqual(verbs.candidates("x/y/z/w", "v"), []);
      assert.deepEqual(verbs.candidates("x/y/z/w"), []);
    }
  });

  it("a header at a replaced version answers once, with the new version", () => {
    const verbs = syncVerbs(memoryStore().verbs);
    const v1 = put(verbs, "a/b", "v");
    const v2 = verbs.put?.(
      {
        pattern: "a/b",
        name: "v",
        declarations: { kind: "function" },
        owner: "bob",
        lang: "javascript",
        code: enc("y"),
      },
      v1,
    ) as string;
    const got = verbs.candidates("a/b/c", "v") as { version: string; owner: string }[];
    assert.deepEqual(
      got.map((h) => [h.version, h.owner]),
      [[v2, "bob"]],
    );
  });
});

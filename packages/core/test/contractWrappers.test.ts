import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { artifactStoreContract, verbStoreContract } from "../src/contract/index.ts";
import { memoryStore, type VerbRecord, type VerbStore } from "../src/index.ts";
import { syncVerbs } from "./candidates.helpers.ts";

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

// #241: the suite must fail a candidates that loses a match, repeats one, or leaks the record, and nothing else.
describe("the verb suite rejects a store whose candidates is wrong", () => {
  // This case also asks candidates, so a store whose candidates is broken in any way fails it too.
  const HASHES_CASE = "round-trips artifactHashes in order, and keeps them off the list headers";
  // Likewise: the nested-JSON case reads the declarations back through candidates (ADR 0041).
  const NESTED_CASE =
    "round-trips nested JSON declarations, __proto__ and constructor members included, in get, list and candidates";
  type Bad = (v: VerbStore) => VerbStore["candidates"];
  const failures = async (bad: Bad) => {
    const cases = new Map<string, () => unknown>();
    verbStoreContract(
      { describe: (_n, fn) => fn(), it: (n, fn) => cases.set(n, fn as () => unknown) },
      "bad candidates",
      () => {
        const v = memoryStore().verbs;
        return { ...v, candidates: bad(v) };
      },
    );
    const failed: string[] = [];
    for (const [name, run] of cases) {
      try {
        await run();
      } catch {
        failed.push(name);
      }
    }
    return failed;
  };
  const segs = (p: string) => (p === "" ? [] : p.split("/"));
  const ancestors = (pattern: string, path: string) => {
    const ps = segs(pattern);
    const xs = segs(path);
    return ps.length <= xs.length && ps.every((s, i) => s === "{id}" || s === xs[i]);
  };

  const sabotage: [string, Bad][] = [
    [
      "drops every wildcard match",
      (v) => (path) =>
        syncVerbs(v)
          .list()
          .items.filter((h) => ancestors(h.pattern, path) && !h.pattern.includes("{id}")),
    ],
    [
      "answers only the pattern equal to the path",
      (v) => (path) =>
        syncVerbs(v)
          .list()
          .items.filter((h) => h.pattern === path),
    ],
    ["answers nothing", () => () => []],
    ["answers a page object", (v) => (() => ({ items: syncVerbs(v).list().items })) as never],
    [
      "answers a header twice when the path has a {id} segment",
      (v) => (path) => {
        const all = syncVerbs(v)
          .list()
          .items.filter((h) => ancestors(h.pattern, path));
        return path.includes("{id}") ? [...all, ...all] : all;
      },
    ],
    [
      "carries the record's code",
      (v) => (path) =>
        syncVerbs(v)
          .list()
          .items.filter((h) => ancestors(h.pattern, path))
          .map((h) => ({ ...h, code: new Uint8Array(1) })) as never,
    ],
  ];
  // The core calls `candidates(path, undefined, { signal })` on every request; a store that reads its arguments by count
  // treats the third as a name filter.
  sabotage.push([
    "misreads a trailing opts argument",
    (v) =>
      ((path: string, name?: string, o?: unknown) =>
        o === undefined ? syncVerbs(v).candidates(path, name) : []) as VerbStore["candidates"],
  ]);
  sabotage.push([
    "carries the record's lang",
    (v) => (path) =>
      syncVerbs(v)
        .list()
        .items.filter((h) => ancestors(h.pattern, path))
        .map((h) => ({ ...h, lang: "javascript" })) as never,
  ]);
  for (const [what, bad] of sabotage) {
    it(`a candidates that ${what} fails a candidates case, and no other case`, async () => {
      const failed = await failures(bad);
      assert.ok(failed.length > 0, "the suite caught it");
      assert.ok(
        failed.every((n) => n.startsWith("candidates:") || n === HASHES_CASE || n === NESTED_CASE),
        `only candidates cases fail: ${failed.join("; ")}`,
      );
    });
  }

  // The leak shows only for a record that has hashes, so the one case that stores hashes is the one that must catch it.
  it("a candidates that leaks artifactHashes fails the artifactHashes round-trip case", async () => {
    let leaked = 0;
    const failed = await failures(
      (v) => (path) =>
        syncVerbs(v)
          .list()
          .items.filter((h) => ancestors(h.pattern, path))
          .map((h) => {
            const artifactHashes = (syncVerbs(v).get(h.pattern, h.name) as VerbRecord | undefined)
              ?.artifactHashes;
            if (!artifactHashes) return h;
            leaked++;
            return { ...h, artifactHashes };
          }),
    );
    assert.ok(leaked > 0, "the sabotage fired");
    assert.deepEqual(failed, [HASHES_CASE]);
  });

  it("a candidates that hands back the stored header objects fails the copy case", async () => {
    const failed = await failures((v) => {
      const kept = new Map<string, unknown>();
      return (path) =>
        syncVerbs(v)
          .list()
          .items.filter((h) => ancestors(h.pattern, path))
          .map((h) => {
            const k = `${h.pattern}:${h.name}:${h.version}`;
            if (!kept.has(k)) kept.set(k, h);
            return kept.get(k) as typeof h;
          });
    });
    assert.deepEqual(failed, ["candidates: returned headers are copies, and so is the array"]);
  });
});

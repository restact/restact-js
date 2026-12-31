import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import {
  artifactStoreContract,
  objectStoreContract,
  verbStoreContract,
} from "../src/contract/index.ts";
import { memoryStore, type ObjectStore, type VerbStore } from "../src/index.ts";
import { syncVerbs } from "./candidates.helpers.ts";

objectStoreContract({ describe, it }, "memoryStore().objects", () => memoryStore().objects, {
  scan: true,
  scanDescending: true,
});
objectStoreContract({ describe, it }, "memoryStore().objects, guard", () => memoryStore().objects, {
  guard: true,
});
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
verbStoreContract(
  { describe, it },
  "memoryStore().verbs",
  () => memoryStore().verbs,
  () => memoryStore(),
);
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

  it("defines scan, so the core can serve verb-object-query on it (ADR 0031)", () => {
    assert.equal(typeof (memoryStore().objects as { scan?: unknown }).scan, "function");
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

// #241 review: patterns deeper than the trie keeps are still matched exactly, and a deployer's deep patterns cost
// a lookup nothing like their depth.
describe("memoryStore().verbs.candidates with deep patterns", () => {
  type Verbs = ReturnType<typeof syncVerbs>;
  const enc = (t: string) => new TextEncoder().encode(t);
  const put = (
    v: Verbs,
    pattern: string,
    name: string,
    owner = "alice",
    ifVersion: string | null = null,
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
      ifVersion,
    );
    assert.equal(typeof r, "string", `put ${pattern.slice(0, 20)}:${name}`);
    return r as string;
  };
  const segs = (p: string) => (p === "" ? [] : p.split("/"));
  const matches = (pattern: string, path: string) => {
    const ps = segs(pattern);
    const xs = segs(path);
    return ps.length <= xs.length && ps.every((s, i) => s === "{id}" || s === xs[i]);
  };
  const lit = (d: number) => Array.from({ length: d }, (_, i) => `s${i}`).join("/");
  // The literal pattern of depth d with {id} at the given indexes.
  const wild = (d: number, at: number[]) =>
    lit(d)
      .split("/")
      .map((s, i) => (at.includes(i) ? "{id}" : s))
      .join("/");
  const swap = (p: string, i: number, to: string) =>
    segs(p)
      .map((s, j) => (j === i ? to : s))
      .join("/");

  const DEPTHS = [7, 8, 9, 12, 300, 512];
  const catalog = (): [string, string][] => {
    const out: [string, string][] = [];
    for (const d of DEPTHS) {
      out.push([lit(d), "v"], [lit(d), "w"]);
      // Wildcards on both sides of the eighth segment, and mixed with literals.
      for (const at of [[0], [d - 1], [6, 8], [7], [8], [3, 9], [7, 8, 9]]) {
        if (at.every((i) => i < d)) out.push([wild(d, at), "v"]);
      }
    }
    // Siblings that share their first eight segments and differ after, or at the eighth.
    out.push([swap(lit(12), 11, "other"), "v"], [swap(lit(12), 8, "other"), "v"]);
    out.push([swap(lit(9), 8, "other"), "v"], [swap(lit(9), 7, "other"), "v"]);
    out.push(["", "v"], ["s0", "v"], [lit(8).replace(/s7$/, "{id}"), "w"]);
    // Some index sets coincide at small depths.
    return [...new Map(out.map((e) => [e.join(":"), e])).values()];
  };
  // Instantiations, near misses and prefixes of every stored pattern.
  const pathsFor = (entries: readonly [string, string][]) => {
    const paths = new Set<string>(["", "s0", "q", lit(8), lit(9), lit(12), lit(300), lit(512)]);
    for (const [p] of entries) {
      const n = segs(p).length;
      paths.add(p.replaceAll("{id}", "x"));
      paths.add(`${p.replaceAll("{id}", "x")}/more/tail`);
      paths.add(
        segs(p)
          .slice(0, n - 1)
          .join("/"),
      );
      for (const i of [0, 6, 7, 8, 9, n - 1])
        if (i >= 0 && i < n) paths.add(swap(p.replaceAll("{id}", "x"), i, "miss"));
    }
    return [...paths];
  };
  const route = (h: { pattern: string; name: string }) => `${h.pattern}:${h.name}`;
  const assertExact = (v: Verbs, entries: readonly [string, string][], label: string) => {
    for (const path of pathsFor(entries)) {
      for (const name of [undefined, "v", "w"]) {
        const want = entries
          .filter(([p, n]) => matches(p, path) && (name === undefined || n === name))
          .map(([p, n]) => `${p}:${n}`)
          .sort();
        const got = (name === undefined ? v.candidates(path) : v.candidates(path, name))
          .map(route)
          .sort();
        assert.deepEqual(
          got,
          want,
          `${label}: path of ${segs(path).length} segments, name ${name}`,
        );
      }
    }
  };

  it("answers exactly the matching headers for patterns at depths 7, 8, 9, 12, 300 and 512", () => {
    const v = syncVerbs(memoryStore().verbs);
    const entries = catalog();
    for (const [p, n] of entries) put(v, p, n);
    assert.ok(entries.length > 40, `${entries.length} entries`);
    assertExact(v, entries, "catalog");
  });

  it("a delete and a replace below the eighth segment take effect, and siblings are untouched", () => {
    const v = syncVerbs(memoryStore().verbs);
    const entries = catalog();
    const versions = new Map(entries.map(([p, n]) => [`${p}:${n}`, put(v, p, n)] as const));
    let live = entries;
    for (const [p, n] of [
      [lit(12), "v"],
      [lit(300), "w"],
      [swap(lit(9), 8, "other"), "v"],
      [lit(512), "v"],
    ] as const) {
      assert.equal(v.delete?.(p, n, versions.get(`${p}:${n}`) as string), true);
      live = live.filter(([lp, ln]) => lp !== p || ln !== n);
      assertExact(v, live, `after deleting ${p.slice(-12)}:${n}`);
    }
    // A replace answers once, with the new owner and version.
    const at = wild(12, [8]);
    const old = versions.get(`${at}:v`) as string;
    const fresh = put(v, at, "v", "bob", old);
    const got = v.candidates(lit(12), "v").filter((h) => h.pattern === at);
    assert.deepEqual(
      got.map((h) => [h.owner, h.version]),
      [["bob", fresh]],
    );
    assertExact(v, live, "after the replace");
    // A stale version changes nothing.
    assert.equal(v.delete?.(at, "v", old), false);
    assert.equal(
      v.candidates(lit(12), "v").some((h) => h.pattern === at),
      true,
    );
  });

  it("deleting every pattern leaves nothing behind, and a later put answers alone", () => {
    const v = syncVerbs(memoryStore().verbs);
    const entries = catalog();
    for (const [p, n] of entries) put(v, p, n);
    for (const h of v.list().items) assert.equal(v.delete?.(h.pattern, h.name, h.version), true);
    for (const path of pathsFor(entries)) {
      assert.deepEqual(v.candidates(path), [], path.slice(0, 20));
      assert.deepEqual(v.candidates(path, "v"), []);
    }
    put(v, lit(512), "v");
    assert.deepEqual(v.candidates(lit(512)).map(route), [`${lit(512)}:v`]);
    assert.deepEqual(v.candidates(lit(300)), []);
  });

  // Counted on Map.prototype, which the store builds its index from: a put and a lookup cost a constant number of
  // map operations, whatever depth a deployer's pattern has.
  it("1,000 patterns of 512 segments cost a bounded number of map operations to store and to look up", () => {
    const v = syncVerbs(memoryStore().verbs);
    const realSet = Map.prototype.set;
    const realGet = Map.prototype.get;
    let sets = 0;
    let gets = 0;
    const patterns = Array.from({ length: 1000 }, (_, i) => `u${i}/${lit(511)}`);
    Map.prototype.set = function (this: Map<unknown, unknown>, k: unknown, val: unknown) {
      sets++;
      return realSet.call(this, k, val);
    } as typeof realSet;
    try {
      for (const p of patterns) put(v, p, "v");
    } finally {
      Map.prototype.set = realSet;
    }
    assert.ok(sets > 0, "the spy saw the writes");
    assert.ok(sets <= 1000 * 40, `${sets} map writes for 1,000 puts`);
    Map.prototype.get = function (this: Map<unknown, unknown>, k: unknown) {
      gets++;
      return realGet.call(this, k);
    } as typeof realGet;
    let got: { pattern: string }[];
    try {
      got = v.candidates(`u7/${lit(511)}/tail`, "v");
    } finally {
      Map.prototype.get = realGet;
    }
    assert.deepEqual(
      got.map((h) => h.pattern),
      [patterns[7]],
    );
    assert.ok(gets > 0, "the spy saw the reads");
    assert.ok(gets <= 64, `${gets} map reads for one lookup`);
  });
});

// #241 review: a named lookup of a deep pattern reads the one name it was asked for, not every name kept beside it.
describe("memoryStore().verbs.candidates named lookup of deep patterns", () => {
  it("does not iterate 2,000 other names that share the eighth segment", () => {
    const v = syncVerbs(memoryStore().verbs);
    const shared = Array.from({ length: 8 }, (_, i) => `s${i}`).join("/");
    const deep = (n: string) => `${shared}/${n}/tail`;
    for (let i = 0; i < 2000; i++) {
      const name = `n${i}`;
      const r = v.put?.(
        {
          pattern: deep("x"),
          name,
          declarations: { kind: "function" },
          owner: "alice",
          lang: "javascript",
          code: new Uint8Array(1),
        },
        null,
      );
      assert.equal(typeof r, "string");
    }
    const want = v.put?.(
      {
        pattern: deep("x"),
        name: "want",
        declarations: { kind: "function" },
        owner: "alice",
        lang: "javascript",
        code: new Uint8Array(1),
      },
      null,
    );
    assert.equal(typeof want, "string");
    // Every way to walk a Map counts the entries it hands out.
    const proto = Map.prototype as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>;
    const keys: PropertyKey[] = ["entries", "values", "keys", Symbol.iterator, "forEach"];
    const saved = keys.map((k) => [k, proto[k]] as const);
    let steps = 0;
    const counted = (it: Iterator<unknown>) => ({
      [Symbol.iterator]() {
        return this;
      },
      next() {
        const x = it.next();
        if (!x.done) steps++;
        return x;
      },
    });
    for (const [k, f] of saved) {
      proto[k] =
        k === "forEach"
          ? (function (this: Map<unknown, unknown>, cb: (...a: unknown[]) => void, t?: unknown) {
              (f as typeof Map.prototype.forEach).call(this, (...a: unknown[]) => {
                steps++;
                cb.apply(t, a);
              });
            } as never)
          : function (this: Map<unknown, unknown>) {
              return counted((f as () => Iterator<unknown>).call(this));
            };
    }
    let got: { name: string }[];
    try {
      got = v.candidates(`${deep("x")}/more`, "want");
    } finally {
      for (const [k, f] of saved) proto[k] = f as never;
    }
    assert.deepEqual(
      got.map((h) => h.name),
      ["want"],
    );
    assert.ok(steps <= 64, `${steps} map entries visited for one named lookup`);
  });
});

// The deleteBound contract cases return early on a store without it, so each shipped store must have it.
it("memoryStore: verbs has deleteBound", () => {
  assert.equal(typeof memoryStore().verbs.deleteBound, "function");
});

// memoryStore keeps per-owner figures, so a host can cap on it (ADR 0033).
describe("memoryStore() usage", () => {
  it("objects and verbs each have a usage method", () => {
    const { objects, verbs } = memoryStore();
    assert.equal(typeof (objects as { usage?: unknown }).usage, "function");
    assert.equal(typeof (verbs as { usage?: unknown }).usage, "function");
  });

  it("one owner's objects and verbs are counted apart, and so are two stores", async () => {
    const { objects, verbs } = memoryStore();
    const other = memoryStore();
    const of = async (s = { objects, verbs }) => [
      await s.objects.usage?.("alice"),
      await s.verbs.usage?.("alice"),
    ];
    const none = [
      { objects: 0, bytes: 0 },
      { verbs: 0, bytes: 0 },
    ];
    const v = (await objects.putObject?.(
      "/a",
      { owner: "alice", members: { n: 1 } },
      null,
    )) as string;
    assert.deepEqual(await of(), [{ objects: 1, bytes: 7 }, none[1]]);
    const verb = {
      pattern: "a",
      name: "v",
      lang: "js",
      code: new Uint8Array(3),
      declarations: {},
      owner: "alice",
    } as unknown as Parameters<NonNullable<VerbStore["put"]>>[0];
    const w = (await verbs.put?.(verb, null)) as string;
    assert.deepEqual(await of(), [
      { objects: 1, bytes: 7 },
      { verbs: 1, bytes: 3 },
    ]);
    assert.deepEqual(await of(other), none);
    assert.equal(await objects.deleteObject?.("/a", v), true);
    assert.deepEqual(await of(), [none[0], { verbs: 1, bytes: 3 }]);
    assert.equal(await verbs.delete?.("a", "v", w), true);
    assert.deepEqual(await of(), none);
  });
});

// The usage contract cases are held to the measure by a reference store that counts as ADR 0033 says, and a store
// that counts UTF-16 units must fail them, so the cases do not pass whatever a store reports.
describe("the usage contract cases", () => {
  type Bytes = (s: string) => number;
  const utf8: Bytes = (s) => new TextEncoder().encode(s).length;
  const units: Bytes = (s) => s.length;
  const SHARED = (k: string) => k === "/@shared" || k.startsWith("/@shared/");

  function objectsWithUsage(measure: Bytes): ObjectStore {
    const inner = memoryStore().objects;
    const held = new Map<string, { owner: string | null; bytes: number }>();
    return Object.assign(Object.create(inner), {
      putObject: async (
        k: string,
        b: { owner: string | null; members: object },
        v: string | null,
      ) => {
        const r = await inner.putObject?.(k, b as never, v);
        if (r !== false && !(b.owner === null && SHARED(k))) {
          held.set(k, { owner: b.owner, bytes: measure(JSON.stringify(b.members)) });
        }
        return r;
      },
      deleteObject: async (k: string, v: string) => {
        const r = await inner.deleteObject?.(k, v);
        if (r === true) held.delete(k);
        return r;
      },
      usage: async (owner: string | null) => {
        const mine = [...held.values()].filter((h) => h.owner === owner);
        return { objects: mine.length, bytes: mine.reduce((n, h) => n + h.bytes, 0) };
      },
    });
  }
  function verbsWithUsage(base = memoryStore().verbs): VerbStore {
    const inner = base;
    const held = new Map<string, { owner: string | null; bytes: number }>();
    type R = { pattern: string; name: string; owner: string | null; code: Uint8Array };
    const note = (r: R) =>
      held.set(`${r.pattern}:${r.name}`, { owner: r.owner, bytes: r.code.length });
    return Object.assign(Object.create(inner), {
      put: async (r: R, v: string | null) => {
        const out = await inner.put?.(r as never, v);
        if (out !== false) note(r);
        return out;
      },
      putBound: async (r: R, v: string | null, a: { path: string; version: string }) => {
        const out = await inner.putBound?.(r as never, v, a);
        if (out !== false) note(r);
        return out;
      },
      delete: async (pattern: string, name: string, v: string) => {
        const out = await inner.delete?.(pattern, name, v);
        if (out === true) held.delete(`${pattern}:${name}`);
        return out;
      },
      deleteBound: async (a: { path: string; version: string }) => {
        const gone = (await inner.anchored?.(a.path.slice(1)))?.items ?? [];
        const out = await inner.deleteBound?.(a);
        if (out === true) for (const h of gone) held.delete(`${h.pattern}:${h.name}`);
        return out;
      },
      usage: async (owner: string | null) => {
        const mine = [...held.values()].filter((h) => h.owner === owner);
        return { verbs: mine.length, bytes: mine.reduce((n, h) => n + h.bytes, 0) };
      },
    });
  }

  const collect = (run: (t: Parameters<typeof objectStoreContract>[0]) => void, min = 10) => {
    const cases = new Map<string, () => Promise<void>>();
    run({ describe: (_n, fn) => fn(), it: (n, fn) => cases.set(n, fn) });
    const usage = [...cases].filter(([n]) => n.startsWith("usage:"));
    assert.ok(usage.length >= min, "the suite has the usage cases");
    return usage;
  };

  it("the object cases pass for a store that counts UTF-8 bytes of the members", async () => {
    for (const [n, f] of collect((t) =>
      objectStoreContract(t, "ref", () => objectsWithUsage(utf8)),
    )) {
      await f().catch((e) => assert.fail(`${n}: ${e instanceof Error ? e.message : e}`));
    }
  });

  it("the object bytes case fails for a store that counts UTF-16 units", async () => {
    const cases = collect((t) => objectStoreContract(t, "units", () => objectsWithUsage(units)));
    const c = cases.find(([n]) => n.includes("UTF-8 bytes"));
    assert.ok(c, "the suite has the UTF-8 bytes case");
    await assert.rejects(async () => c[1]());
  });

  it("the verb cases pass for a store that counts the code length", async () => {
    const pair = () => {
      const { verbs, objects } = memoryStore();
      return { verbs: verbsWithUsage(verbs), objects };
    };
    for (const [n, f] of collect(
      (t) => verbStoreContract(t, "ref", () => verbsWithUsage(), pair),
      9,
    )) {
      await f().catch((e) => assert.fail(`${n}: ${e instanceof Error ? e.message : e}`));
    }
  });
});

// A shared store can hold a record the route parser refuses; anchored must not list it for a neighbouring anchor.
describe("memoryStore().verbs anchored ignores look-alike patterns (M5)", () => {
  const rec = (pattern: string) => ({
    pattern,
    name: "v",
    declarations: { kind: "action" },
    owner: "alice",
    lang: "text/javascript",
    code: new Uint8Array([1]),
  });
  for (const depth of [1, 2, 7, 8, 9, 12]) {
    it(`at depth ${depth}: only the anchor's own patterns are listed`, async () => {
      const { verbs } = memoryStore();
      const at = Array.from({ length: depth }, (_, i) => `s${i}`).join("/");
      const own = [at, `${at}/{id}`, `${at}/{id}/k`];
      const decoys = [`${at}/{id}x/k`, `${at}/{id}x`, `${at}c`];
      for (const p of [...own, ...decoys])
        assert.equal(typeof (await verbs.put?.(rec(p), null)), "string");
      const got = ((await verbs.anchored?.(at))?.items ?? []).map((h) => h.pattern).sort();
      assert.deepEqual(got, [...own].sort());
    });
  }
});

describe("memoryStore().verbs putBound does not call the public put (M7)", () => {
  it("replacing put after construction does not redirect a bound write", async () => {
    const { verbs, objects } = memoryStore();
    assert.equal(
      typeof (await objects.putObject?.("/pets", { owner: "alice", members: {} } as never, null)),
      "string",
    );
    const acc = await objects.getAccess?.("/pets");
    assert.ok(acc);
    const hijack = mock.fn(() => false as const);
    verbs.put = hijack;
    const version = await verbs.putBound?.(
      {
        pattern: "pets",
        name: "feed",
        declarations: { kind: "action" },
        owner: "alice",
        lang: "text/javascript",
        code: new Uint8Array([1]),
      },
      null,
      { path: "/pets", version: acc.version },
    );
    assert.equal(hijack.mock.callCount(), 0, "the bound write ignores a swapped public put");
    assert.equal(typeof version, "string");
    assert.equal((await verbs.get("pets", "feed"))?.owner, "alice");
  });
});

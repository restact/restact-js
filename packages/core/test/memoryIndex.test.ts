// memoryStore's reads below a path cost the objects below it, not the store (#304). Cost is counted in Map and Set
// iterator steps, never in time.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore, type ObjectStore } from "../src/index.ts";

const OBJ = (owner: string | null) => ({ owner, members: { value: 1 } }) as never;

// memoryStore has every optional member.
const store = () => memoryStore().objects as Required<ObjectStore>;

// Runs `f` and returns the entries it drew from Maps and Sets.
function steps(f: () => unknown): number {
  let n = 0;
  const protos = [new Map().entries(), new Set().values()].map((i) => Object.getPrototypeOf(i));
  const real = protos.map((p) => p.next);
  protos.forEach((p, i) => {
    p.next = function (this: unknown) {
      n++;
      return real[i].call(this);
    };
  });
  try {
    f();
  } finally {
    protos.forEach((p, i) => {
      p.next = real[i];
    });
  }
  return n;
}

function filled(elsewhere: number, below: readonly string[]) {
  const s = store();
  for (let i = 0; i < elsewhere; i++) s.putObject(`/other/x${i}`, OBJ("bob"), null);
  for (const p of below) s.putObject(p, OBJ("alice"), null);
  return s;
}
const reads = (s: ReturnType<typeof filled>, path: string): [string, () => unknown][] => [
  ["foreignBelow", () => s.foreignBelow(path, "alice", 1000)],
  ["scan", () => s.scan(`${path}/`, undefined, 10)],
  ["children", () => s.children(path)],
];

describe("memoryStore: a read below a path does not grow with the rest of the store", () => {
  // "/a/…/j" is deeper than the index, so its reads start at an ancestor.
  for (const path of ["/a", "/a/b", "/a/b/c/d/e/f/g/h/i/j"])
    for (const verb of ["foreignBelow", "scan", "children"])
      it(`${verb} below ${path}`, () => {
        const cost = (elsewhere: number) => {
          const s = filled(elsewhere, [path, `${path}/1`, `${path}/2`, `${path}/2/3`]);
          const read = reads(s, path).find(([n]) => n === verb)?.[1];
          assert.ok(read);
          return steps(read);
        };
        const few = cost(10);
        assert.ok(few > 0, "the read drew nothing: the count proves nothing");
        assert.equal(cost(2000), few);
      });

  it("foreignBelow stops at its bound", () => {
    const s = filled(
      0,
      Array.from({ length: 500 }, (_, i) => `/a/${i}`),
    );
    assert.ok(steps(() => assert.equal(s.foreignBelow("/a", "alice", 5), "bound")) <= 6);
  });

  it("a deleted object leaves nothing to read at any level above it", () => {
    const s = filled(0, []);
    for (let i = 0; i < 200; i++) {
      const v = s.putObject(`/a/b/c/${i}`, OBJ("alice"), null);
      s.deleteObject(`/a/b/c/${i}`, v as string);
    }
    for (const path of ["/a", "/a/b", "/a/b/c"])
      for (const [name, read] of reads(s, path)) assert.ok(steps(read) <= 1, name + " " + path);
  });
});

// Runs `f` and returns how many Map entries it wrote, and by how many entries all Maps grew.
function mapWrites(f: () => void): { sets: number; grew: number } {
  const out = { sets: 0, grew: 0 };
  const { set, delete: del } = Map.prototype;
  Map.prototype.set = function (k, v) {
    out.sets++;
    if (!this.has(k)) out.grew++;
    return set.call(this, k, v);
  };
  Map.prototype.delete = function (k) {
    const had = del.call(this, k);
    if (had) out.grew--;
    return had;
  };
  try {
    f();
  } finally {
    Map.prototype.set = set;
    Map.prototype.delete = del;
  }
  return out;
}

describe("memoryStore: what the index may cost a write", () => {
  it("a path of hundreds of segments is indexed under eight ancestors, no more", () => {
    const s = store();
    const cost = (segments: number) =>
      mapWrites(() => void s.putObject("/s".repeat(segments), OBJ("alice"), null)).sets;
    const nine = cost(9);
    assert.ok(nine >= 8, "eight new ancestors were indexed: " + nine);
    const t = store();
    const deep = mapWrites(() => void t.putObject("/s".repeat(400), OBJ("alice"), null)).sets;
    assert.equal(deep, nine);
  });

  it("the eighth ancestor is indexed: its siblings are not read", () => {
    const cost = (siblings: number) => {
      const s = store();
      for (let i = 0; i < siblings; i++) s.putObject(`/a/b/c/d/e/f/g/x${i}/1`, OBJ("bob"), null);
      s.putObject("/a/b/c/d/e/f/g/h/1", OBJ("alice"), null);
      return steps(() => s.foreignBelow("/a/b/c/d/e/f/g/h", "alice", 10));
    };
    assert.equal(cost(500), cost(1));
  });

  it("creating and deleting an object leaves no entry behind", () => {
    const s = store();
    const { sets, grew } = mapWrites(() => {
      for (let i = 0; i < 5; i++) {
        const path = `/u${i}/b/c/d/e/f/g/h/i`;
        const v = s.putObject(path, OBJ("alice"), null);
        assert.equal(s.deleteObject(path, v as string), true);
      }
    });
    assert.ok(sets >= 40);
    assert.equal(grew, 0);
  });
});

describe("memoryStore: the index answers as a pass over every key does", () => {
  it("over random puts, deletes and reads", () => {
    let seed = 7;
    const pick = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return Math.floor((seed / 2 ** 31) * n);
    };
    const SEGS = ["a", "b", "ab", "__proto__", "é", ""];
    const pathOf = () =>
      Array.from({ length: 1 + pick(12) }, () => "/" + SEGS[pick(pick(3) ? 2 : SEGS.length)]).join(
        "",
      );
    const s = store();
    const all = new Map<string, { owner: string | null; version: string }>();
    const seen = { none: 0, found: 0, bound: 0 };
    for (let i = 0; i < 6000; i++) {
      const p = pathOf();
      const was = all.get(p);
      if (was && pick(3) > 0) {
        assert.equal(s.deleteObject(p, was.version), true);
        all.delete(p);
      } else {
        const owner = pick(8) ? "alice" : pick(2) ? "bob" : null;
        const version = s.putObject(p, OBJ(owner), was?.version ?? null) as string;
        all.set(p, { owner, version });
      }
      const at = pathOf();
      const below = [...all].filter(([k]) => k.startsWith(`${at}/`));
      const limit = 1 + pick(4);
      const stop = below.findIndex(([, o], n) => o.owner !== "alice" || n + 1 > limit);
      const want = stop < 0 ? "none" : below[stop]?.[1].owner !== "alice" ? "found" : "bound";
      seen[want]++;
      assert.equal(s.foreignBelow(at, "alice", limit), want, at);
      assert.deepEqual(
        (s.children(at) as { items: string[] }).items,
        below
          .map(([k]) => k)
          .filter((k) => !k.includes("/", at.length + 1))
          .sort(),
        at,
      );
      const page = s.scan(`${at}/`, undefined, 1000) as { items: { path: string }[] };
      assert.deepEqual(page.items.map((x) => x.path).sort(), below.map(([k]) => k).sort(), at);
    }
    for (const [k, n] of Object.entries(seen)) assert.ok(n > 50, `too few "${k}" answers: ${n}`);
  });

  it("scan from the root and children of the root read every object", () => {
    const s = filled(3, ["/a", "/a/1"]);
    const page = s.scan("/", undefined, 100) as { items: unknown[] };
    assert.equal(page.items.length, 5);
    assert.deepEqual(s.children(""), { items: ["/a"] });
  });
});

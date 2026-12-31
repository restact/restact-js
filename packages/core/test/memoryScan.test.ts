// The memory store's scan picks one page without sorting every key below the prefix. The comparisons are counted, and
// the pages are checked against a sort of the whole store.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore } from "../src/memory.ts";
import type { ObjectStore, Stored } from "../src/types.ts";

type Page = { items: { path: string; object: Stored }[]; more: boolean };
const store = () => memoryStore().objects;
const put = (s: ObjectStore, path: string, n = 0) => {
  const was = s.getObject(path) as Stored | undefined;
  const next = { owner: "alice", policy: null, members: { n } } as unknown as Stored;
  assert.ok(s.putObject?.(path, next, was?.version ?? null));
};
const drop = (s: ObjectStore, path: string) =>
  s.deleteObject?.(path, (s.getObject(path) as Stored).version);
const scan = (s: ObjectStore, prefix: string, after: string | undefined, n: number, down = false) =>
  s.scan?.(prefix, after, n, { descending: down }) as Page;

// Mulberry32, so a failing order repeats.
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffled<T>(xs: T[], next: () => number): T[] {
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [xs[i], xs[j]] = [xs[j] as T, xs[i] as T];
  }
  return xs;
}
const names = (n: number) =>
  Array.from({ length: n }, (_, i) => `/p/${String(i).padStart(6, "0")}`);

// How many pairs of keys `fn` compares: each comparison walks two strings by code point.
function compared(fn: () => void): number {
  const real = String.prototype[Symbol.iterator];
  let n = 0;
  String.prototype[Symbol.iterator] = function (this: string) {
    n++;
    return real.call(this);
  } as typeof real;
  try {
    fn();
  } finally {
    String.prototype[Symbol.iterator] = real;
  }
  return n / 2;
}
function walk(s: ObjectStore, prefix: string, size: number, down = false, pages = Infinity) {
  const out: string[] = [];
  let after: string | undefined;
  for (let i = 0; i < pages; i++) {
    const page = scan(s, prefix, after, size, down);
    out.push(...page.items.map((x) => x.path));
    if (!page.more) break;
    after = out.at(-1);
  }
  return out;
}

describe("the comparisons of a scan", () => {
  const N = 10_000;
  // The third is how many comparisons a key may cost: a list that is in order already is walked once.
  const orders: [string, string[], number][] = [
    ["written in no order", shuffled(names(N), rng(1)), 2.5],
    ["written in key order", names(N), 1.1],
    ["written in reverse", names(N).reverse(), 1.1],
  ];
  for (const [what, keys, most] of orders) {
    for (const down of [false, true]) {
      it(`${down ? "descending" : "ascending"} over keys ${what}: a small page compares each key a few times`, () => {
        const s = store();
        for (const k of keys) put(s, k);
        const n = compared(() => void walk(s, "/p/", 20, down, 1));
        assert.ok(n <= most * N, `${n} comparisons for ${N} keys`);
      });
    }
  }

  it("a full traversal compares each key a few times for each page", () => {
    const s = store();
    for (const k of orders[0]?.[1] ?? []) put(s, k);
    let got: string[] = [];
    const n = compared(() => {
      got = walk(s, "/p/", 256);
    });
    assert.deepEqual(got, names(N));
    // 40 pages: each compares every key with the cursor, and the remaining ones with its last key so far.
    assert.ok(n <= 40 * N * 3.5, `${n} comparisons`);
  });

  it("a page that holds every key is one sort", () => {
    const s = store();
    for (const k of names(N)) put(s, k);
    const n = compared(() => void scan(s, "/p/", undefined, N));
    assert.ok(n <= N, `${n} comparisons over sorted keys`);
  });
});

describe("the pages of a scan against a sort of the whole store", () => {
  // UTF-8 byte order is the order of the code points.
  const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  const parts = ["a", "b", "ab", "é", "\u{ff5e}", "\u{1f600}", "z", "0", "-"];

  it("agrees at every page size, in both directions, with writes between the pages", () => {
    const next = rng(7);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] as T;
    const path = () =>
      `/${Array.from({ length: 1 + Math.floor(next() * 11) }, () => pick(parts)).join("/")}`;
    let empty = 0;
    let full = 0;
    for (let round = 0; round < 150; round++) {
      const s = store();
      const model = new Map<string, number>();
      const write = () => {
        const p = path();
        model.set(p, round);
        put(s, p, round);
      };
      for (let i = Math.floor(next() * 60); i > 0; i--) write();
      for (let q = 0; q < 6; q++) {
        const down = next() < 0.5;
        const size = pick([1, 2, 3, 7, 20, 1000, Number.MAX_SAFE_INTEGER]);
        const prefix = pick(["/", "/a/", "/a/b/", "/\u{1f600}/", "/none/", `${path()}/`]);
        let after = next() < 0.3 ? path() : undefined;
        for (let page = 0; page < 5; page++) {
          const cut = after;
          const want = [...model.keys()]
            .filter((k) => k.startsWith(prefix))
            .filter((k) => cut === undefined || (down ? byBytes(k, cut) < 0 : byBytes(k, cut) > 0))
            .sort((a, b) => (down ? byBytes(b, a) : byBytes(a, b)));
          const got = scan(s, prefix, after, size, down);
          assert.deepEqual(
            got.items.map((x) => [x.path, x.object.members.n]),
            want.slice(0, size).map((k) => [k, model.get(k)]),
          );
          assert.equal(got.more, want.length > size);
          if (got.items.length === 0) empty++;
          if (got.more) full++;
          after = got.items.at(-1)?.path ?? after;
          // A write, a replacement and a delete that the next page must show.
          write();
          const some = pick([...model.keys()]);
          if (next() < 0.5) {
            drop(s, some);
            model.delete(some);
          } else {
            model.set(some, -page);
            put(s, some, -page);
          }
        }
      }
    }
    assert.ok(empty > 50 && full > 200, `coverage: ${empty} empty pages, ${full} with more`);
  });

  it("agrees where the keys are many times the page, in both directions", () => {
    const next = rng(23);
    const s = store();
    const keys = new Set<string>();
    while (keys.size < 6000) {
      const segs = Array.from({ length: 6 }, () => parts[Math.floor(next() * parts.length)]);
      keys.add(`/a/${segs.join("/")}`);
    }
    for (const k of keys) put(s, k);
    const want = [...keys].sort(byBytes);
    for (const size of [40, 256, 1023, 1024, 5999, 6000]) {
      assert.deepEqual(walk(s, "/a/", size), want, `${size} ascending`);
      assert.deepEqual(walk(s, "/a/", size, true), want.toReversed(), `${size} descending`);
    }
  });

  it("shows a key that comes late, wherever in the page it belongs", () => {
    const keys = names(2048);
    for (let late = 1; late < 50; late += 2) {
      const s = store();
      for (let i = 0; i < keys.length; i += 2) put(s, keys[i] as string);
      put(s, keys[late] as string);
      const want = keys.filter((_, i) => i % 2 === 0 || i === late).slice(0, 20);
      const got = scan(s, "/p/", undefined, 20).items.map((x) => x.path);
      assert.deepEqual(got, want, `key ${late}`);
    }
  });

  it("answers copies", () => {
    const s = store();
    for (const k of names(5)) put(s, k, 1);
    const first = scan(s, "/p/", undefined, 2).items[0] as Page["items"][0];
    first.object.members.n = 9;
    assert.equal((s.getObject(first.path) as Stored).members.n, 1);
  });
});

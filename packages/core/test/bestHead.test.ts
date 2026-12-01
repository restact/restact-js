// bestHead against an independent reference: the deepest matching pattern, the literal over {id} where two of one
// depth differ. The work bound counts String.prototype.split calls, which do not depend on the machine's speed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bestHead } from "../src/path.ts";

type H = { pattern: string; name: string; tag?: number };

const segs = (p: string) => (p === "" ? [] : p.split("/"));
// Written as a sort over every match, so it shares no loop structure with the implementation.
function reference(heads: readonly H[], path: string, name: string): string | undefined {
  const xs = segs(path);
  const hits = heads
    .filter((h) => h.name === name)
    .map((h) => segs(h.pattern))
    .filter((ps) => ps.length <= xs.length && ps.every((s, i) => s === "{id}" || s === xs[i]));
  hits.sort((a, b) => {
    if (a.length !== b.length) return b.length - a.length;
    const i = a.findIndex((s, j) => s !== b[j]);
    if (i < 0) return 0;
    return a[i] === "{id}" ? 1 : -1;
  });
  return hits[0]?.join("/");
}

// Mulberry32, so a failing catalog repeats.
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("bestHead against a reference", () => {
  it("agrees on seeded random catalogs: deep, shallow, ties, duplicates, root and wrong names", () => {
    const next = rng(9137);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] as T;
    let hits = 0;
    let misses = 0;
    let ties = 0;
    for (let round = 0; round < 400; round++) {
      const heads: H[] = [];
      const count = 1 + Math.floor(next() * 40);
      for (let i = 0; i < count; i++) {
        const depth = Math.floor(next() * 7);
        const pattern = Array.from({ length: depth }, () => pick(["a", "b", "c", "{id}"])).join(
          "/",
        );
        heads.push({ pattern, name: pick(["v", "v", "w"]), tag: i });
        if (next() < 0.15) heads.push({ pattern, name: "v", tag: -i - 1 });
      }
      for (let k = 0; k < 12; k++) {
        const depth = Math.floor(next() * 10);
        const path = Array.from({ length: depth }, () => pick(["a", "b", "c", "d", "{id}"])).join(
          "/",
        );
        for (const name of ["v", "w", "nope"]) {
          const want = reference(heads, path, name);
          const got = bestHead(heads, path, name);
          assert.equal(
            got?.pattern,
            want,
            `round ${round} path ${JSON.stringify(path)} name ${name}`,
          );
          if (got) {
            assert.ok(heads.includes(got as H), "an element of the list comes back, not a copy");
            assert.equal(got.name, name);
          }
          if (name === "v") {
            if (want === undefined) misses++;
            else hits++;
            if (heads.filter((h) => h.name === "v" && h.pattern === want).length > 1) ties++;
          }
        }
      }
    }
    assert.ok(
      hits > 200 && misses > 50 && ties > 5,
      `coverage: ${hits} hits, ${misses} misses, ${ties} duplicates`,
    );
  });

  it("agrees on deep paths over a shallow catalog and on the root", () => {
    const heads: H[] = [
      { pattern: "", name: "v" },
      { pattern: "a", name: "v" },
      { pattern: "a/{id}", name: "v" },
      { pattern: "a/b/{id}/d", name: "v" },
    ];
    const long = ["a", "b", "c", "d", ...Array.from({ length: 500 }, () => "z")].join("/");
    for (const path of [
      "",
      "a",
      "a/b",
      "a/b/c",
      "a/b/c/d",
      "a/b/c/e",
      long,
      `${"q/".repeat(300)}q`,
    ]) {
      assert.equal(
        bestHead(heads, path, "v")?.pattern,
        reference(heads, path, "v"),
        path.slice(0, 30),
      );
    }
    assert.equal(bestHead(heads, "", "v")?.pattern, "");
    assert.equal(bestHead([], "a", "v"), undefined);
  });

  it("keeps the extra fields of a generic header, as props.ts passes its own records", () => {
    const heads = [
      { pattern: "a", name: "v", owner: "alice", extra: { n: 1 } },
      { pattern: "a/{id}", name: "v", owner: "bob", extra: { n: 2 } },
    ];
    const got = bestHead(heads, "a/x", "v");
    assert.equal(got, heads[1]);
    assert.equal(got?.owner, "bob");
  });
});

describe("bestHead work is linear in the size of the headers", () => {
  // 1,000 same-name patterns of about 1,000 bytes and up to 512 segments, against a path of 512 segments.
  const next = rng(4242);
  const heads: H[] = Array.from({ length: 1000 }, (_, i) => {
    const depth = 256 + Math.floor(next() * 257);
    const parts = Array.from({ length: depth }, () => "a");
    // A mismatch near the end keeps most of them from matching without making them cheap to reject.
    if (next() < 0.9) parts[depth - 1 - Math.floor(next() * 4)] = "b";
    return { pattern: parts.join("/"), name: "v", tag: i };
  });
  heads.push({ pattern: `${"a/".repeat(299)}a`, name: "v", tag: -1 });
  const path = Array.from({ length: 512 }, () => "a").join("/");

  it("splits each header at most once and the path once", () => {
    const want = reference(heads, path, "v");
    assert.ok(want !== undefined, "the catalog has a match, so the pass cannot stop early");
    const real = String.prototype.split;
    let splits = 0;
    let got: H | undefined;
    const started = performance.now();
    String.prototype.split = function (this: string, ...a: Parameters<typeof real>) {
      splits++;
      return real.apply(this, a);
    } as typeof real;
    try {
      got = bestHead(heads, path, "v");
    } finally {
      String.prototype.split = real;
    }
    const ms = performance.now() - started;
    assert.equal(got?.pattern, want);
    assert.ok(splits > 0, "the spy saw the splits");
    assert.ok(
      splits <= heads.length + 1,
      `${splits} splits for ${heads.length} headers and one path`,
    );
    // A generous fallback for an implementation that does its work another way.
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
  });
});

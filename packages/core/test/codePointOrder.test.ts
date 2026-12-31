// The two code-point orders: memoryStore's, seen through its scan, and the query's. They are one order on well-formed text,
// that of the UTF-8 bytes, and two on text with a lone surrogate, so neither can stand in for the other.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryStore, type ObjectStore } from "../src/index.ts";
import { byCodePoint } from "../src/objectQuery.ts";
import { as, HOSTS, mk, PUB, seed, walk } from "./objectQuery.helpers.ts";

// The edges of UTF-8's lengths and of the surrogate range, a combining mark, and characters outside the BMP.
const CHARS = [
  0x2e, 0x30, 0x61, 0x7f, 0x80, 0xe9, 0x301, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xfffd, 0xffff, 0x10000,
  0x103ff, 0x10400, 0x1f600, 0x10ffff,
].map((c) => String.fromCodePoint(c));
// Every string of up to two of them, so each is beside its prefixes; "e" with a mark is beside the composed letter.
const TEXTS = ["", "e\u{301}", ...CHARS, ...CHARS.flatMap((a) => CHARS.map((b) => a + b))];
const HIGH = "\u{d800}";
const LOW = "\u{dc00}";

const bytes = (s: string) => new TextEncoder().encode(s);
const byBytes = (a: string, b: string) => Buffer.compare(bytes(a), bytes(b));
const lib = (s: string) => `/k/${s}`;

async function stored(texts: readonly string[]): Promise<ObjectStore> {
  const { objects } = memoryStore();
  for (const t of texts) await seed(objects, lib(t), { owner: null, members: {} });
  return objects;
}
async function scanned(s: ObjectStore, limit: number, descending: boolean) {
  const out: string[] = [];
  for (let after: string | undefined; ; after = out.at(-1)) {
    const p = await s.scan?.("/k/", after, limit, { descending });
    assert.ok(p);
    out.push(...p.items.map((x) => x.path));
    if (!p.more) return out;
    assert.ok(out.length < 1000, "the pages do not end");
  }
}
// A small deterministic generator.
function rng(seed: number) {
  let x = seed;
  return (n: number) => {
    x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
    return (x >>> 8) % n;
  };
}

describe("the code-point orders on well-formed text", () => {
  it("the query's has the sign of the byte order for every pair", () => {
    for (const a of TEXTS) {
      for (const b of TEXTS) {
        if (Math.sign(byCodePoint(a, b)) !== byBytes(a, b)) assert.fail(JSON.stringify([a, b]));
      }
    }
  });

  it("memoryStore's is the same order, in either direction and at any page size", async () => {
    const s = await stored(TEXTS);
    const up = TEXTS.map(lib).sort(byCodePoint);
    assert.deepEqual(up, TEXTS.map(lib).sort(byBytes));
    for (const limit of [1, 2, 7, 1000]) {
      assert.deepEqual(await scanned(s, limit, false), up, `up, ${limit}`);
      assert.deepEqual(await scanned(s, limit, true), up.toReversed(), `down, ${limit}`);
    }
  });

  it("random strings with long shared starts: one order", async () => {
    const r = rng(1085);
    const some = (n: number) => Array.from({ length: r(n) }, () => CHARS[r(CHARS.length)]).join("");
    for (let round = 0; round < 40; round++) {
      const start = some(12);
      const texts = [...new Set(Array.from({ length: 60 }, () => start + some(5)))];
      const up = texts.map(lib).sort(byCodePoint);
      assert.deepEqual(up, texts.map(lib).sort(byBytes));
      const s = await stored(texts);
      assert.deepEqual(await scanned(s, 7, false), up);
      assert.deepEqual(await scanned(s, 7, true), up.toReversed());
    }
  });

  it("a query by path or by property, and the names of a row, follow it page by page", async () => {
    const r = await mk(HOSTS[0] as (typeof HOSTS)[number]);
    const texts = ["e\u{301}", ...CHARS.filter((c) => c !== ".")];
    // Two objects for each value, so the path breaks the tie.
    for (const t of texts) {
      for (const n of ["1", "2"]) {
        await seed(r.inner, `/o/${t}/${n}`, {
          owner: "alice",
          policy: PUB,
          members: { v: t, ...Object.fromEntries(texts.map((x) => [x, 1])) },
        });
      }
    }
    const up = texts.toSorted(byBytes).flatMap((t) => [`o/${t}/1`, `o/${t}/2`]);
    const names = [...texts, "v"].sort(byBytes);
    for (const orderBy of [undefined, "v"]) {
      for (const descending of [false, true]) {
        for (const limit of [1, 5, 100]) {
          const { rows } = await as<Awaited<ReturnType<typeof walk>>>(r, "alice", (o) =>
            walk(o, { prefix: "o/", descending, limit, ...(orderBy ? { orderBy } : {}) }),
          );
          const what = `${orderBy ?? "path"}, descending ${descending}, ${limit}`;
          assert.deepEqual(
            rows.map((x) => x.path),
            descending ? up.toReversed() : up,
            what,
          );
          for (const x of rows)
            assert.deepEqual(
              x.properties.map(([n]) => n),
              names,
              what,
            );
        }
      }
    }
  });
});

describe("the code-point orders on text with a lone surrogate", () => {
  for (const [what, a, b, sign] of [
    ["a lone high surrogate and U+E000", HIGH, "\u{e000}", -1],
    ["a lone low surrogate and U+FFFD", LOW, "\u{fffd}", -1],
    ["a pair and a lone high surrogate after its first unit", "\u{10000}", "\u{d801}", 1],
  ] as const) {
    it(`${what}: the orders differ`, async () => {
      const s = await stored([a, b]);
      const memory = (await scanned(s, 10, false))[0] === lib(a) ? -1 : 1;
      assert.equal(memory, sign);
      assert.equal(Math.sign(byCodePoint(a, b)), -sign);
    });
  }

  it("the query's is still a total order", () => {
    const odd = [...CHARS, HIGH, LOW, `${LOW}${HIGH}`, `a${HIGH}`, `${HIGH}a`, ""];
    const up = odd.toSorted(byCodePoint);
    for (const [i, a] of up.entries()) {
      for (const [j, b] of up.entries()) {
        assert.equal(Math.sign(byCodePoint(a, b)), Math.sign(i - j), JSON.stringify([a, b]));
      }
    }
  });
});

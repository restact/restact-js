// The rules of a path are resolved from patterns that were split once, when the host started, and one split of the path.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bestHead } from "../src/path.ts";
import { type Decl, makeProps, type Pair, parseDecls, type Rule } from "../src/props.ts";

const parse = (list: object[]) => parseDecls(list, 1024, 255);
const at = (p: { decls: readonly Decl[]; pairs: readonly Pair[] }) => makeProps(p.decls, p.pairs);

// How many strings `fn` splits, and into how many parts.
function split(fn: () => void) {
  const real = String.prototype.split;
  const n = { calls: 0, parts: 0 };
  String.prototype.split = function (this: string, ...a: Parameters<typeof real>) {
    const r = real.apply(this, a);
    n.calls++;
    n.parts += r.length;
    return r;
  } as typeof real;
  try {
    fn();
  } finally {
    String.prototype.split = real;
  }
  return n;
}

describe("the splits of a lookup", () => {
  const acl = { read: ["public"] };
  const decls = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ pattern: "p/{id}", name: `n${i}`, acl }));

  it("is one for each path, however many names are declared", () => {
    const props = at(parse(decls(100)));
    const n = split(() => {
      for (let i = 0; i < 1000; i++) assert.equal(props.at(`/p/${i}`).size, 100);
    });
    assert.equal(n.calls, 1000);
  });

  it("is one for each path where declarations overlap", () => {
    const props = at(
      parse(["a/{id}/c", "a/b/{id}", "{id}/b/c"].map((pattern) => ({ pattern, name: "x", acl }))),
    );
    let rule: Rule | undefined;
    const n = split(() => {
      rule = props.at("/a/b/c").get("x");
    });
    assert.equal(rule?.read.length, 3);
    assert.equal(n.calls, 1);
  });

  it("is one for each pattern at the start, however many overlap", () => {
    const many = Array.from({ length: 30 }, (_, i) => [`a${i}/{id}`, `{id}/b${i}`]).flat();
    const parsed = parse(many.map((pattern) => ({ pattern, name: "x", acl })));
    assert.equal(parsed.pairs.length, 900);
    assert.equal(split(() => at(parsed)).calls, many.length);
  });

  it("goes no deeper than the deepest declaration", () => {
    const props = at(parse(decls(3)));
    const long = `/p/x${"/y".repeat(100_000)}`;
    const n = split(() => assert.equal(props.at(long).size, 3));
    assert.ok(n.parts <= 2, `${n.parts} parts`);
  });

  it("is none at the root or where nothing is declared", () => {
    assert.equal(
      split(() => at(parse(decls(3))).at("/")).calls - split(() => at(parse(decls(3)))).calls,
      0,
    );
    assert.ok(split(() => at(parse([])).at("/a/b")).parts === 0);
  });
});

// The rules as the declarations define them, written with one lookup for each question.
function reference(decls: readonly Decl[], path: string): Map<string, Rule> {
  const pattern = path.slice(1);
  const out = new Map<string, Rule>();
  for (const name of new Set(decls.map((d) => d.name))) {
    const best = bestHead(decls, pattern, name);
    if (!best) continue;
    const depth = (d: Decl) => (d.pattern === "" ? 0 : d.pattern.split("/").length);
    const rest = decls.filter(
      (d) =>
        d !== best && d.name === name && depth(d) === depth(best) && bestHead([d], pattern, name),
    );
    const all = [best, ...rest];
    const { owner: _, ...head } = best;
    out.set(name, {
      ...head,
      final: all.some((d) => d.final),
      read: all.map((d) => d.read),
      write: all.map((d) => d.write),
    });
  }
  return out;
}

describe("the rules of a path against the declarations", () => {
  it("agree for overlapping, tied, inherited and shared declarations in any order", () => {
    let a = 11;
    const next = () => {
      a = (Math.imul(a, 1103515245) + 12345) & 0x7fffffff;
      return a / 0x80000000;
    };
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] as T;
    const segs = (max: number, from: readonly string[]) =>
      Array.from({ length: Math.floor(next() * (max + 1)) }, () => pick(from)).join("/");
    let several = 0;
    let none = 0;
    for (let round = 0; round < 400; round++) {
      const seen = new Set<string>();
      const list: object[] = [];
      for (let i = 0; i < 14; i++) {
        const pattern = segs(4, ["a", "b", "{id}"]);
        const name = pick(["x", "y", "z", "shared"]);
        if (seen.has(`${pattern}:${name}`)) continue;
        seen.add(`${pattern}:${name}`);
        const shared = name === "shared";
        // An overlap with a shared declaration is refused at the start, so those are literal.
        if (shared && pattern.includes("{id}")) continue;
        const inherit = !shared && next() < 0.4;
        list.push({
          pattern,
          name,
          acl: { read: [`sub:r${i}`], write: [`sub:w${i}`] },
          final: next() < 0.3,
          inherit,
          ...(shared ? { scope: "shared" } : {}),
          ...(inherit && next() < 0.5 ? { default: { i } } : {}),
        });
      }
      const parsed = parse(list);
      const props = at(parsed);
      for (const path of [
        "/",
        ...Array.from({ length: 12 }, () => `/${segs(7, ["a", "b", "c"])}`),
      ]) {
        const got = props.at(path);
        const want = reference(parsed.decls, path);
        assert.deepEqual([...got.keys()], [...want.keys()], path);
        for (const [name, rule] of want) {
          const { read, write, ...rest } = got.get(name) as Rule;
          const { read: r, write: w, ...others } = rule;
          assert.deepEqual(rest, others, `${path} ${name}`);
          // Every list must admit the caller, so the order after the first is of no meaning.
          assert.deepEqual(read[0], r[0]);
          assert.deepEqual(new Set(read), new Set(r));
          assert.deepEqual(new Set(write), new Set(w));
          if (r.length > 1) several++;
        }
        if (want.size === 0) none++;
      }
    }
    assert.ok(several > 100 && none > 20, `coverage: ${several} overlaps, ${none} without a rule`);
  });
});

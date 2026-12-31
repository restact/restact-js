// ADR 0040: how the registry groups the native verbs, the order it lists them in, and what building and reading it cost.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Deadline } from "../src/deadline.ts";
import { checkNativeVerbs, type NativeRegistry } from "../src/native.ts";
import type { VerbHeader, VerbRecord, VerbStore } from "../src/types.ts";
import { allHeaders } from "../src/verbList.ts";

const entry = (route: string, more: object = {}) => ({
  route,
  kind: "function",
  owner: "host",
  policy: { execute: ["public"] },
  handler: () => new Uint8Array(),
  ...more,
});
const registry = (...entries: object[]) => checkNativeVerbs(entries, 1024) as NativeRegistry;
const routes = (rs: readonly VerbRecord[]) => rs.map((r) => `${r.pattern}:${r.name}`);

// Runs `fn` and counts the native records that array iteration, a spread included, or concat copies.
function copies(fn: () => void): number {
  const real = Array.prototype[Symbol.iterator];
  const concat = Array.prototype.concat;
  let n = 0;
  Array.prototype.concat = function (this: unknown[], ...more: unknown[]) {
    const out = concat.apply(this, more);
    for (let i = 0; i < out.length; i++) if (out[i]?.version === "native") n++;
    return out;
  };
  // biome-ignore lint/suspicious/noExplicitAny: it stands in for the array iterator of every element type.
  Array.prototype[Symbol.iterator] = function* (this: any[]): any {
    for (let i = 0; i < this.length; i++) {
      if (this[i]?.version === "native") n++;
      yield this[i];
    }
  } as typeof real;
  try {
    fn();
  } finally {
    Array.prototype[Symbol.iterator] = real;
    Array.prototype.concat = concat;
  }
  return n;
}

describe("the native registry", () => {
  it("groups by name in the order each name first appears, and keeps the host's order in a group", () => {
    const r = registry(...["a:x", "b:y", "c:x", "d:z", "e:y", "f:x"].map((s) => entry(s)));
    assert.deepEqual(routes(r.named("x")), ["a:x", "c:x", "f:x"]);
    assert.deepEqual(routes(r.named("y")), ["b:y", "e:y"]);
    assert.deepEqual(routes(r.named("none")), []);
    assert.deepEqual(routes(r.all()), ["a:x", "c:x", "f:x", "b:y", "e:y", "d:z"]);
  });

  it("hands out the same record from both lists, and knows it", () => {
    const r = registry(entry("a:x"), entry("b:y"), entry("c:x"));
    const both = [...r.named("x"), ...r.named("y")];
    r.all().forEach((rec, i) => {
      assert.equal(rec, both[i]);
      assert.equal(r.entryOf(rec)?.record, rec);
    });
  });

  it("answers has and shadows for many patterns of one name", () => {
    const n = 200;
    const r = registry(
      ...Array.from({ length: n }, (_, i) =>
        entry(`p${i}/{id}:show`, i === 7 ? { shadow: "allow" } : {}),
      ),
    );
    assert.equal(r.named("show").length, n);
    assert.equal(r.has(`p${n - 1}/{id}`, "show"), true);
    assert.equal(r.has(`p${n}/{id}`, "show"), false);
    assert.equal(r.shadows("p0/one", "show"), true);
    assert.equal(r.shadows("p7/one", "show"), false);
    assert.equal(r.shadows("p0/one", "other"), false);
  });

  it("follows the stored headers in a listing, with or without a name", () => {
    const r = registry(entry("a:x"), entry("b:y"), entry("c:x"));
    const stored = ["z:x", "c:x", "a:y"].map((s) => {
      const [pattern, name] = s.split(":");
      return { pattern, name, version: "v" } as unknown as VerbHeader;
    });
    const store = {
      list: (verb?: string) => ({
        items: stored.filter((h) => verb === undefined || h.name === verb),
      }),
    } as unknown as VerbStore;
    const dl = { gate: (f: (o: object) => unknown) => f({}) } as unknown as Deadline;
    const list = (verb?: string) => routes(allHeaders(store, verb, dl, r) as VerbRecord[]);
    assert.deepEqual(list(), ["z:x", "a:y", "a:x", "c:x", "b:y"]);
    assert.deepEqual(list("x"), ["z:x", "a:x", "c:x"]);
    assert.deepEqual(list("none"), []);
  });

  it("names the repeated route's own entry, before it checks that entry's other members", () => {
    assert.throws(
      () => registry(entry("a:x"), entry("b:x"), entry("a:x", { kind: "neither" }), entry("bad")),
      { name: "TypeError", message: "createCore: nativeVerbs[2].route repeats the route a:x" },
    );
  });

  it("copies no earlier record when a name gains one", () => {
    for (const n of [250, 1000]) {
      const entries = Array.from({ length: n }, (_, i) => entry(`p${i}:show`));
      let r: NativeRegistry | undefined;
      const copied = copies(() => {
        r = registry(...entries);
      });
      assert.equal(r?.named("show").length, n);
      assert.equal(copied, 0, `${n} verbs of one name`);
    }
  });

  it("builds the full list once, and no caller can change a list it gets", () => {
    const r = registry(entry("a:x"), entry("b:y"), entry("c:x"));
    assert.equal(r.all(), r.all());
    for (const list of [r.all(), r.named("x")]) {
      assert.throws(() => (list as VerbRecord[]).push(list[0] as VerbRecord), TypeError);
      assert.throws(() => (list as VerbRecord[]).reverse(), TypeError);
    }
    assert.deepEqual(routes(r.all()), ["a:x", "c:x", "b:y"]);
    assert.deepEqual(routes(r.named("x")), ["a:x", "c:x"]);
  });
});

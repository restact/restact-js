// memoryStore copies plain JSON-shaped records by hand, so what counts as one has to be exact: anything else must
// stay with structuredClone.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { copyTree, isTree } from "../src/copy.ts";

const nest = (containers: number) => {
  let v: unknown = 1;
  for (let i = 0; i < containers; i++) v = i % 2 ? { v } : [v];
  return v;
};

describe("isTree", () => {
  const shared = { n: 1 };
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const arrayCycle: unknown[] = [];
  arrayCycle.push([arrayCycle]);

  for (const [what, v] of [
    ["a string", "s"],
    ["a number", -0],
    ["NaN", Number.NaN],
    ["null", null],
    ["undefined", undefined],
    ["a boolean", false],
    ["an empty object", {}],
    ["nested plain data", { a: [1, { b: null, c: undefined }], d: [] }],
    ["a __proto__ member", JSON.parse('{"__proto__":{"a":1}}')],
    ["equal but distinct objects", [{ n: 1 }, { n: 1 }]],
    ["128 containers", nest(128)],
  ] as const) {
    it(`accepts ${what}`, () => assert.equal(isTree(v), true));
  }

  for (const [what, v] of [
    ["a Date", new Date(0)],
    ["a nested Map", { m: new Map() }],
    ["a Set", [new Set()]],
    ["a typed array", { b: new Uint8Array(1) }],
    ["a class instance", new (class A {})()],
    ["a null-prototype object", Object.create(null)],
    ["an object reached twice", { a: shared, b: shared }],
    ["an array reached twice", ((x: unknown[]) => [x, x])([])],
    ["a cycle", cycle],
    ["a cycle through arrays", arrayCycle],
    // biome-ignore lint/suspicious/noSparseArray: a hole is what is under test
    ["a sparse array", [1, , 2]],
    ["a trailing hole", new Array(1)],
    ["an array with an extra property", Object.assign([1], { x: 2 })],
    // As many own names as its length says, yet not dense.
    ["a hole made up for by a property", Object.assign(new Array(2), { 0: 1, x: 2 })],
    ["a function", { f: () => 0 }],
    ["129 containers", nest(129)],
    ["far too deep, without overflowing the stack", nest(200_000)],
  ] as const) {
    it(`refuses ${what}`, () => assert.equal(isTree(v), false));
  }
});

describe("copyTree", () => {
  it("copies every container, keeping order, undefined members and -0", () => {
    const v = { z: 1, a: [{ u: undefined, n: -0 }], m: {} };
    const out = copyTree(v);
    assert.deepStrictEqual(out, v);
    assert.deepEqual(Object.keys(out), ["z", "a", "m"]);
    assert.deepEqual(Object.keys(out.a[0] as object), ["u", "n"]);
    assert.notEqual(out, v);
    assert.notEqual(out.a, v.a);
    assert.notEqual(out.a[0], v.a[0]);
    assert.notEqual(out.m, v.m);
  });

  it("keeps __proto__ an own member", () => {
    const v = JSON.parse('{"__proto__":{"polluted":true},"b":1}') as Record<string, unknown>;
    const out = copyTree(v);
    assert.equal(Object.getPrototypeOf(out), Object.prototype);
    assert.deepEqual(Object.keys(out), ["__proto__", "b"]);
    assert.deepStrictEqual(out, v);
    const own = (o: object) => Object.getOwnPropertyDescriptor(o, "__proto__")?.value;
    assert.notEqual(own(out), own(v));
    assert.equal((out as { polluted?: unknown }).polluted, undefined);
  });

  it("returns primitives as they are and copies the deepest tree", () => {
    for (const v of ["s", 0, null, undefined, true]) assert.equal(copyTree(v), v);
    assert.deepStrictEqual(copyTree(nest(128)), nest(128));
  });
});

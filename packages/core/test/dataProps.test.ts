// ADR 0018 sections 1, 2 and 10: construction, which declaration governs a name, discovery tokens.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CoreOptions, ObjectStore } from "../src/index.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { discovery } from "./deploy.helpers.ts";
import { makeCore } from "./helpers.ts";

const build = (dataProperties: unknown, over: Partial<CoreOptions> = {}) =>
  makeCore({ dataProperties, ...over } as Partial<CoreOptions>);

const nest = (n: number) => {
  let v: unknown = 1;
  for (let i = 0; i < n; i++) v = [v];
  return v;
};
const ok = { pattern: "a", name: "good" };

// The entry sits at index 1 so a message that names the index cannot be satisfied by a stray "0".
const refuses = (bad: unknown, over: Partial<CoreOptions> = {}) =>
  assert.throws(
    () => build([ok, bad], over),
    (e: unknown) => e instanceof TypeError && /\[1\]/.test(e.message),
    JSON.stringify(bad),
  );

describe("dataProperties: construction (ADR 0018 section 1)", () => {
  it("a valid list constructs, and so does no list", () => {
    assert.doesNotThrow(() => build(undefined));
    assert.doesNotThrow(() => build([]));
    assert.doesNotThrow(() =>
      build([
        { pattern: "", name: "root" },
        {
          pattern: "pets/{id}",
          name: "color",
          scope: "instance",
          final: true,
          inherit: true,
          default: { k: [1, "x", true] },
          type: "anything-advisory",
          acl: { read: ["public", "sub:alice"], write: "owner" },
        },
        { pattern: "pets", name: "count", scope: "shared", acl: { write: ["role:admin"] } },
      ]),
    );
  });

  it("refuses a list that is not an array, and an entry that is not an object", () => {
    assert.throws(() => build({}), TypeError);
    assert.throws(() => build("x"), TypeError);
    for (const bad of [null, 5, "x", []]) refuses(bad);
  });

  it("refuses a pattern the verb grammar refuses, a non-string one, and one over maxPathBytes", () => {
    for (const pattern of ["/a", "a//b", "a/", 5, undefined]) refuses({ pattern, name: "n" });
    refuses({ pattern: "a/bbbbbbbbbb", name: "n" }, { maxPathBytes: 8 });
  });

  it("refuses a name that is empty, begins with $ or @, is not a string, or is over maxObjectBytes", () => {
    for (const name of ["", "$x", "@x", 5, undefined]) refuses({ pattern: "a", name });
    refuses({ pattern: "a", name: "n".repeat(17) }, { maxObjectBytes: 16 });
  });

  it("refuses a default holding a value JSON cannot carry (code review)", () => {
    for (const v of [{ f: () => 1 }, [Symbol("s")], { u: undefined }]) {
      refuses({ pattern: "a", name: "d", inherit: true, default: v });
    }
  });

  it("refuses a member other than the declaration's, so a misspelt acl or final cannot go public", () => {
    refuses({ ...ok, name: "other", Acl: { read: ["owner"] } });
    refuses({ ...ok, name: "other", finall: true });
  });

  it("refuses a name or a default holding a lone surrogate", () => {
    refuses({ pattern: "a", name: "n\uD800" });
    refuses({ pattern: "a", name: "d", inherit: true, default: "\uD800" });
    refuses({ pattern: "a", name: "d", inherit: true, default: { k: ["x\uDC00"] } });
  });

  it("refuses a scope other than instance and shared", () => {
    for (const scope of ["global", "", 1, null]) refuses({ ...ok, name: "s", scope });
  });

  it("refuses a final or inherit that is not a boolean", () => {
    for (const final of ["yes", 1, null]) refuses({ pattern: "a", name: "f", final });
    for (const inherit of ["yes", 1, null]) refuses({ pattern: "a", name: "i", inherit });
  });

  it("refuses inherit on a shared declaration; inherit: false stays legal", () => {
    refuses({ pattern: "a", name: "s", scope: "shared", inherit: true });
    assert.doesNotThrow(() =>
      build([{ pattern: "a", name: "s", scope: "shared", inherit: false }]),
    );
  });

  it("refuses a default that is null, breaks the number rule (json.ts norm) or nests past depth 64", () => {
    for (const d of [
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 53,
      { a: [2 ** 53] },
      nest(70),
    ]) {
      refuses({ pattern: "a", name: "d", inherit: true, default: d });
    }
  });

  it("accepts a default holding a non-integer number", () => {
    for (const d of [1.5, { a: [1.5] }]) {
      assert.doesNotThrow(() => build([{ pattern: "a", name: "d", inherit: true, default: d }]));
    }
  });

  it("refuses a default without inherit (Q9), and accepts one with it", () => {
    refuses({ pattern: "a", name: "d", default: "x" });
    refuses({ pattern: "a", name: "d", inherit: false, default: "x" });
    assert.doesNotThrow(() => build([{ pattern: "a", name: "d", inherit: true, default: "x" }]));
  });

  it("refuses an acl member other than read and write, and an acl that is not an object", () => {
    refuses({ pattern: "a", name: "m", acl: { delete: ["owner"] } });
    refuses({ pattern: "a", name: "m", acl: { read: ["public"], bogus: [] } });
    for (const acl of ["public", ["public"], 5]) refuses({ pattern: "a", name: "m", acl });
  });

  it("refuses an empty acl list", () => {
    refuses({ pattern: "a", name: "m", acl: { read: [] } });
    refuses({ pattern: "a", name: "m", acl: { read: ["public"], write: [] } });
  });

  it("refuses an acl list the object-policy parser refuses, and one holding readers: or prop:", () => {
    for (const read of [
      "bogus:x",
      ["bogus:x"],
      [5],
      [""],
      "sub:",
      ["readers:x"],
      ["prop:x=y"],
      {},
    ]) {
      refuses({ pattern: "a", name: "m", acl: { read } });
    }
    for (const write of ["readers:x", ["owner", "prop:x"]]) {
      refuses({ pattern: "a", name: "m", acl: { write } });
    }
  });

  it("refuses a type that is not a string, and does not check a string one", () => {
    for (const type of [5, null, {}]) refuses({ pattern: "a", name: "t", type });
    assert.doesNotThrow(() => build([{ pattern: "a", name: "t", type: "no-such-type" }]));
  });

  it("refuses two entries with one pattern and name, and allows one name under two patterns", () => {
    assert.throws(
      () => build([ok, { pattern: "b", name: "n" }, { pattern: "b", name: "n", final: true }]),
      (e: unknown) => e instanceof TypeError && /\[2\]/.test(e.message),
    );
    assert.doesNotThrow(() => build([ok, { pattern: "b", name: "good" }]));
  });

  it("freezes the parsed list: mutating the caller's array and entries afterwards changes nothing", async () => {
    const entry = { pattern: "pets", name: "x", acl: { read: ["sub:alice"] } };
    const list = [entry];
    const r = rig({ dataProperties: list });
    await seed(r.inner, "/pets/fido", { members: { x: 1 } });
    entry.acl = { read: ["public"] };
    entry.name = "y";
    list.length = 0;
    const res = await r.call("GET", "/pets/fido", { as: "bob" });
    assert.deepEqual(await res.json(), {}, "x is still hidden from bob");
  });
});

// A declaration of `x` is told apart by what bob sees: "hide" admits only alice, "show" is public.
const hide = (pattern: string) => ({ pattern, name: "x", acl: { read: ["sub:alice"] } });
const show = (pattern: string) => ({ pattern, name: "x", acl: { read: ["public"] } });
const bobSees = async (decls: unknown, path: string) => {
  const r = rig({ dataProperties: decls });
  await seed(r.inner, path, { members: { x: 1, y: 2 } });
  const body = (await (await r.call("GET", path, { as: "bob" })).json()) as Record<string, unknown>;
  assert.equal(body.y, 2, "an undeclared member is untouched");
  return "x" in body;
};

// `winner` must govern `path` over `loser`, whichever order the host lists them in. With the roles swapped
// (winner hides, then winner shows) a leak from the loser would flip the result, so both are asserted.
async function governs(winner: string, loser: string, path: string) {
  for (const flip of [false, true]) {
    const order = (a: unknown, b: unknown) => (flip ? [b, a] : [a, b]);
    assert.equal(
      await bobSees(order(hide(winner), show(loser)), path),
      false,
      `${winner} hides over ${loser} (flip ${flip})`,
    );
    assert.equal(
      await bobSees(order(show(winner), hide(loser)), path),
      true,
      `${winner} shows over ${loser} (flip ${flip})`,
    );
  }
}

describe("dataProperties: which declaration governs (ADR 0018 section 2)", () => {
  it("the deepest level that declares the name governs: a/b over a, for a/b/c", async () => {
    await governs("a/b", "a", "/a/b/c");
  });

  it("the path's own level governs over every ancestor", async () => {
    await governs("a/b/c", "a/b", "/a/b/c");
  });

  it("a declaration on an ancestor governs a deeper path that nothing declares", async () => {
    assert.equal(await bobSees([hide("a")], "/a/b/c"), false);
  });

  it("a declaration deeper than the path, or on a sibling, does not apply", async () => {
    assert.equal(await bobSees([hide("a/b/c"), hide("a/z")], "/a/b"), true);
  });

  // At one level every acl applies (dataPropsCombined.test.ts); the most specific entry gives the default.
  const givesDefault = async (winner: string, loser: string, path: string) => {
    const entry = (pattern: string) => ({ pattern, name: "x", inherit: true, default: pattern });
    for (const decls of [
      [entry(winner), entry(loser)],
      [entry(loser), entry(winner)],
    ]) {
      const r = rig({ dataProperties: decls });
      await seed(r.inner, path);
      const body = await (await r.call("GET", path, { as: "bob" })).json();
      assert.equal(body.x, winner);
    }
  };

  it("a literal segment beats {id} at the same level, whatever the configuration order", async () => {
    await givesDefault("a/b", "a/{id}", "/a/b");
  });

  it("{id}/b against a/{id} picks a/{id}: the first differing segment decides", async () => {
    await givesDefault("a/{id}", "{id}/b", "/a/b");
  });

  it("a root declaration governs a path nothing deeper declares, and loses to a deeper one", async () => {
    assert.equal(await bobSees([hide("")], "/pets/fido"), false);
    await governs("pets", "", "/pets/fido");
  });

  it("names are independent: a deeper declaration of another name leaves this name to the ancestor", async () => {
    const decls = [hide("a"), { pattern: "a/b", name: "other", acl: { read: ["public"] } }];
    assert.equal(await bobSees(decls, "/a/b"), false);
  });
});

describe("dataProperties: discovery (ADR 0018 section 10, Q6)", () => {
  const features = async (r: ReturnType<typeof rig>) =>
    ((await (await discovery(r, "alice")).json()) as { service: { features: string[] } }).service
      .features;
  const readOnly = (o: ObjectStore): ObjectStore => ({
    consistency: o.consistency,
    atomicConditional: o.atomicConditional,
    getObject: o.getObject.bind(o),
  });

  it("a writable store advertises data-properties, put-null-removes and property-inheritance, not property-defaults", async () => {
    for (const dataProperties of [
      undefined,
      [{ pattern: "a", name: "d", inherit: true, default: 1 }],
    ]) {
      const f = await features(rig({ dataProperties }));
      for (const t of ["data-properties", "put-null-removes", "property-inheritance"]) {
        assert.ok(f.includes(t), t);
      }
      assert.ok(!f.includes("property-defaults"), "waits for spec question 2");
    }
  });

  it("a read-only store advertises none of the four, yet still applies a declaration to GET", async () => {
    const r = rig({ objects: readOnly, dataProperties: [hide("pets")] });
    const f = await features(r);
    for (const t of [
      "data-properties",
      "put-null-removes",
      "property-inheritance",
      "property-defaults",
    ]) {
      assert.ok(!f.includes(t), t);
    }
    await seed(r.inner, "/pets/fido", { members: { x: 1, y: 2 } });
    assert.deepEqual(await (await r.call("GET", "/pets/fido", { as: "bob" })).json(), { y: 2 });
  });
});

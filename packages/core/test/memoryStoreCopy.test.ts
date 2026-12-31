// What memoryStore hands out is the caller's own: plain data is copied without structuredClone, everything else reads
// back as structuredClone gives it, and no edit of a result or of a written value reaches the store.
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { memoryStore } from "../src/index.ts";
import type { Json, ObjectPolicy, Stored, VerbRecord } from "../src/types.ts";

type NewObject = Omit<Stored, "version">;
type NewRecord = Omit<VerbRecord, "version">;

const policy = (): ObjectPolicy => ({ read: ["public"], write: ["owner"] });
const object = (): NewObject => ({
  owner: "alice",
  policy: policy(),
  members: { z: 1, deep: { list: [{ k: "v" }] }, a: "x" },
});
const record = (): NewRecord => ({
  pattern: "a/{id}",
  name: "v",
  owner: "alice",
  policy: policy(),
  declarations: { kind: "action", deep: { list: [{ k: "v" }] } },
  lang: "text/javascript",
  code: new TextEncoder().encode("source"),
});

function filled(obj: NewObject = object(), rec: NewRecord = record()) {
  const { objects, verbs } = memoryStore();
  assert.equal(typeof objects.putObject?.("/a/b", obj, null), "string");
  assert.equal(typeof verbs.put?.(rec, null), "string");
  return { objects, verbs };
}
type Stores = ReturnType<typeof filled>;
const held = (s: Stores) => s.objects.getObject("/a/b") as Stored;
const scanned = (s: Stores) => {
  const page = s.objects.scan?.("/a/", undefined, 1) as { items: { object: Stored }[] };
  return page.items[0]?.object as Stored;
};
const listed = (s: Stores) => (s.verbs.list() as { items: VerbRecord[] }).items[0] as VerbRecord;
const verb = (s: Stores) => s.verbs.get?.("a/{id}", "v") as VerbRecord;

// One entry per read, each giving a fresh result of the same stored state.
const READS: Record<string, (s: Stores) => unknown> = {
  getObject: (s) => s.objects.getObject("/a/b"),
  getAccess: (s) => s.objects.getAccess?.("/a/b"),
  scan: (s) => s.objects.scan?.("/a/", undefined, 10),
  "verbs.get": (s) => s.verbs.get?.("a/{id}", "v"),
  candidates: (s) => s.verbs.candidates?.("a/b", "v"),
  list: (s) => s.verbs.list(),
  anchored: (s) => s.verbs.anchored?.("a"),
};

// Edits every container of `v` and every byte, in place.
function vandalise(v: unknown) {
  if (v instanceof Uint8Array) {
    v.fill(0);
    return;
  }
  if (!v || typeof v !== "object") return;
  for (const x of Object.values(v)) vandalise(x);
  if (Array.isArray(v)) v.push("edited");
  else {
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o)) if (typeof o[k] !== "object") o[k] = "edited";
    o.added = true;
  }
}

const spy = (t: TestContext) => t.mock.method(globalThis, "structuredClone");

describe("memoryStore reads plain data without structuredClone", () => {
  for (const [name, read] of Object.entries(READS)) {
    it(name, (t) => {
      const clone = spy(t);
      const s = filled();
      assert.ok(clone.mock.callCount() > 0, "a write still goes through structuredClone");
      clone.mock.resetCalls();
      assert.ok(read(s), `${name} found the record`);
      assert.equal(clone.mock.callCount(), 0);
    });
  }
});

describe("memoryStore keeps a caller's edits out", () => {
  for (const [name, read] of Object.entries(READS)) {
    it(`of a result of ${name}`, () => {
      const s = filled();
      const first = read(s);
      const want = structuredClone(first);
      const other = read(s);
      vandalise(first);
      assert.deepStrictEqual(other, want, "another read's result");
      assert.deepStrictEqual(read(s), want, "the stored value");
    });
  }

  it("of the values that were written", () => {
    const obj = object();
    const rec = record();
    const s = filled(obj, rec);
    const before = [s.objects.getObject("/a/b"), s.verbs.get?.("a/{id}", "v")];
    vandalise(obj);
    vandalise(rec);
    assert.deepStrictEqual([s.objects.getObject("/a/b"), s.verbs.get?.("a/{id}", "v")], before);
  });
});

describe("memoryStore keeps the shape of what it was given", () => {
  it("member order, undefined members and an own __proto__ member", () => {
    const members = JSON.parse('{"z":1,"__proto__":{"p":1},"a":2}') as Record<string, unknown>;
    members.u = undefined;
    const s = filled({ ...object(), members: members as Record<string, Json> });
    for (const got of [held(s), scanned(s)]) {
      assert.deepEqual(Object.keys(got.members), ["z", "__proto__", "a", "u"]);
      assert.equal(Object.getPrototypeOf(got.members), Object.prototype);
      assert.deepStrictEqual(got.members, members);
    }
  });

  it("a record without a policy gives an access without one", () => {
    const s = filled({ owner: null, members: {} });
    assert.deepEqual(Object.keys(s.objects.getAccess?.("/a/b") as object), ["owner", "version"]);
  });

  it("code as a fresh Uint8Array on its own buffer", () => {
    // Buffer.from a short string is a view into Node's shared pool.
    const code = Buffer.from("source");
    const s = filled(object(), { ...record(), code });
    const a = verb(s);
    const b = verb(s);
    for (const got of [a, b]) {
      assert.equal(got.code.constructor, Uint8Array);
      assert.equal(got.code.byteOffset, 0);
      assert.equal(got.code.buffer.byteLength, code.length);
      assert.equal(Buffer.from(got.code).toString(), "source");
    }
    assert.notEqual(a.code.buffer, b.code.buffer);
  });
});

// Values no JSON request can write but a host's own code can; the record is still copied faithfully.
const ODD: Record<string, () => unknown> = {
  "a Date": () => ({ at: new Date(0) }),
  "a Map": () => ({ m: new Map([["k", { n: 1 }]]) }),
  "a cycle": () => {
    const c: Record<string, unknown> = { n: 1 };
    c.self = c;
    return c;
  },
  "a shared reference": () => {
    const one = { n: 1 };
    return { a: one, b: one };
  },
  "a sparse array": () => ({ list: Object.assign(new Array(3), { 0: 1, 2: 3 }) }),
};

describe("memoryStore reads other data as structuredClone gives it", () => {
  for (const [what, make] of Object.entries(ODD)) {
    it(`${what}, isolated`, () => {
      const odd = make() as Json;
      // memoryStore sizes members as JSON, so a cycle can only be stored in a policy.
      const inMembers = what !== "a cycle";
      const s = filled(
        inMembers
          ? { ...object(), members: { odd } }
          : { ...object(), policy: { odd } as unknown as ObjectPolicy },
        { ...record(), declarations: { odd } },
      );
      const stored = (o: Stored) => (inMembers ? o.members : o.policy);
      for (const read of [
        () => stored(held(s)),
        () => stored(scanned(s)),
        () => verb(s).declarations,
        () => listed(s).declarations,
      ]) {
        const out = read() as unknown as { odd: unknown };
        assert.deepStrictEqual(out, { odd: structuredClone(odd) });
        vandaliseFlat(out.odd);
      }
      assert.deepStrictEqual(stored(held(s)), { odd: make() });
      assert.deepStrictEqual(verb(s).declarations, { odd: make() });
    });
  }

  it("a shared reference stays one object within the copy, and not the stored one", () => {
    const s = filled({
      ...object(),
      members: ODD["a shared reference"]?.() as Record<string, Json>,
    });
    const a = held(s).members;
    const b = held(s).members;
    assert.equal(a.a, a.b);
    assert.notEqual(a.a, b.a);
  });

  it("an access whose policy shares a list", () => {
    const list = ["public"];
    const s = filled({ ...object(), policy: { read: list, write: list } });
    const got = s.objects.getAccess?.("/a/b") as unknown as {
      policy: { read: string[]; write: string[] };
    };
    assert.equal(got.policy.read, got.policy.write);
    got.policy.read.push("edited");
    assert.deepEqual(s.objects.getAccess?.("/a/b"), {
      owner: "alice",
      policy: { read: ["public"], write: ["public"] },
      version: "v1",
    });
  });
});

// Edits one level of each kind of value above, without walking a cycle.
function vandaliseFlat(v: unknown) {
  const o = v as Record<string, unknown>;
  if (o.at instanceof Date) o.at.setTime(1);
  if (o.m instanceof Map) o.m.set("added", 1);
  if (Array.isArray(o.list)) o.list[1] = 2;
  if (o.a) (o.a as Record<string, unknown>).n = 2;
  o.added = true;
}

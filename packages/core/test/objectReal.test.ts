// ADR 0013 D1 against the real, vendored js_runner.wasm: `obj.path`, `obj.get` and `obj.getAt` in deployed JavaScript
// on the Node pool and in process, the supply condition, and the functions that still refuse. Kept apart from the
// stub tests (objectRead.test.ts) so those stay fast.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeRunner, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { ObjectStore } from "../src/index.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { put, putFn, verbProblem } from "./invoke.helpers.ts";
import { asyncStore, run } from "./object.helpers.ts";

type Pool = Awaited<ReturnType<typeof makePool>>;
type Runner = Awaited<ReturnType<typeof makeRunner>>;
const delayed = (i: ObjectStore): ObjectStore => {
  const a = asyncStore(i);
  return {
    ...a,
    getObject: (p) => new Promise((r) => setTimeout(r, 20)).then(() => i.getObject(p)),
  };
};
// A store that says it is sync and answers with a promise: the in-process runner cannot await it.
const lying = (i: ObjectStore): ObjectStore => ({
  ...i,
  getObject: (p) => Promise.resolve(i.getObject(p)),
});
const failing = (i: ObjectStore): ObjectStore => ({
  ...i,
  getObject: () => {
    throw new Error("db down");
  },
});

const PROBE = verb(
  "return JSON.stringify([obj.path(), obj.get('s'), obj.get('n'), obj.get('o'), obj.get('u'), obj.getAt('/a/b', 's'), obj.getAt('a%2Fb', 's')]);",
);
const MEMBERS = { s: "hi", n: 5, o: { b: 1, a: 2 } };
// The guest's bindings decode the interface's property-value: plain strings and parsed json, undefined for none.
const SEEN = [
  "a/b",
  "hi",
  5,
  { a: 2, b: 1 },
  null,
  "hi",
  null, // /a%2Fb holds no object: the path is never decoded
];

// What a verb sees, as the same cases run on each driver.
function reads(name: string, mk: () => { runner: () => Runner | Pool }) {
  describe(`reads on ${name}`, () => {
    for (const [label, objects] of [
      ["memoryStore", undefined],
      ["an async store (pool only)", delayed],
    ] as const) {
      if (objects && !name.includes("pool")) continue;
      it(`path, get and getAt on ${label}`, async () => {
        const r = rig({ runner: mk().runner() as never, ...(objects ? { objects } : {}) });
        await seed(r.inner, "/a/b", { members: MEMBERS });
        await put(r, "a/b:v", { src: PROBE });
        const res = await run(r, "a/b:v");
        assert.deepEqual([res.status, res.out], [200, SEEN]);
      });
    }

    it("a non-reader reads none of the same object, and a function may read", async () => {
      const r = rig({ runner: mk().runner() as never });
      await seed(r.inner, "/a/b", {
        owner: "alice",
        policy: { read: ["owner"] },
        members: MEMBERS,
      });
      await putFn(r, "a/b:f", { src: PROBE });
      const bob = await run(r, "a/b:f", "bob", "GET");
      assert.deepEqual([bob.status, bob.out], [200, ["a/b", null, null, null, null, null, null]]);
      assert.deepEqual((await run(r, "a/b:f", "alice", "GET")).out, SEEN);
    });

    it("a get the verb wraps in try still ends 503 when the store fails, and the host answers the next call", async () => {
      const r = rig({ runner: mk().runner() as never, objects: failing });
      await put(r, "a/b:v", {
        src: verb("try { return String(obj.get('n')); } catch (e) { return 'caught'; }"),
      });
      await put(r, "ok:v", { src: verb("return 'up'") });
      await verbProblem(
        await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
        503,
        "unavailable",
      );
      assert.equal((await run(r, "ok:v")).out, "up");
    });

    for (const f of ["shape()", "shapeAt('/p')", "query({})", "getBytes()", "getBytesAt('/p')"]) {
      // Guards: these refuse today and must keep refusing until their own record (ADR 0013 section 1).
      it(`obj.${f} still ends 501 unsupported-feature`, async () => {
        const r = rig({ runner: mk().runner() as never });
        await put(r, "a/b:v", { src: verb(`try { obj.${f}; } catch (e) {} return 'x'`) });
        await verbProblem(
          await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
          501,
          "unsupported-feature",
        );
      });
    }
  });
}

describe("object imports on the Node pool", () => {
  let pool: Pool;
  before(async () => {
    pool = await makePool();
  });
  after(() => pool.close());
  reads("the pool", () => ({ runner: () => pool }));

  it("a get on a delaying store does not block the host: other calls are answered meanwhile", async () => {
    const r = rig({ runner: pool as never, objects: delayed });
    await seed(r.inner, "/a/b", { members: MEMBERS });
    await put(r, "a/b:v", { src: PROBE });
    await put(r, "ok:v", { src: verb("return 'up'") });
    const slow = run(r, "a/b:v");
    assert.equal((await run(r, "ok:v")).out, "up");
    assert.equal((await slow).status, 200);
  });
});

describe("object imports in process", () => {
  let runner: Runner;
  before(async () => {
    runner = await makeRunner();
  });
  after(() => runner.close());
  // The in-process runner is not an `asyncImports` runner, so a sync store is what carries the import.
  reads("in process", () => ({ runner: () => runner }));

  it("on a store that is not sync, path works and get ends 501 unsupported-feature", async () => {
    const r = rig({ runner: runner as never, objects: asyncStore });
    await put(r, "a/b:p", { src: verb("return obj.path()") });
    await put(r, "a/b:g", { src: verb("return String(obj.get('n'))") });
    assert.deepEqual((await run(r, "a/b:p")).out, "a/b");
    await verbProblem(
      await r.call("POST", "/a/b:g", { as: "alice", body: "x" }),
      501,
      "unsupported-feature",
      ":g",
    );
  });

  it("a sync store that returns a promise answers 500, and the host answers the next call", async () => {
    const r = rig({ runner: runner as never, objects: lying });
    await seed(r.inner, "/a/b", { members: MEMBERS });
    await put(r, "a/b:v", { src: verb("return String(obj.get('n'))") });
    await put(r, "ok:v", { src: verb("return 'up'") });
    assert.equal((await run(r, "a/b:v")).status, 500);
    assert.equal((await run(r, "ok:v")).out, "up");
  });
});

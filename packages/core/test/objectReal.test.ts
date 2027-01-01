// ADR 0013 against the real, vendored js_runner.wasm: `obj.path`, `obj.get` and `obj.getAt` in deployed JavaScript
// on the Node pool and in process, the supply condition, and the functions that still refuse. Kept apart from the
// stub tests (objectRead.test.ts) so those stay fast.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import type { ObjectStore } from "../src/index.ts";
import { calls } from "./compose.helpers.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { noScan } from "./grants.helpers.ts";
import { put, putFnPublic, putPublic, verbProblem } from "./invoke.helpers.ts";
import { asyncStore, keepEvidence, run, tracedPool, tracedRunner } from "./object.helpers.ts";
import { refusedPrefix } from "./objectQuery.helpers.ts";

keepEvidence();

type Pool = Awaited<ReturnType<typeof tracedPool>>;
type Runner = Awaited<ReturnType<typeof tracedRunner>>;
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

const SHAPES = verb("return JSON.stringify([obj.shape(), obj.shapeAt('/p')]);");
const PUB = { read: ["public"] };
// A tree for `a/b:v` to describe: its own object and child, and /p with a child alice alone may read.
async function tree(r: ReturnType<typeof rig>) {
  await seed(r.inner, "/a/b", { policy: PUB, members: MEMBERS });
  await seed(r.inner, "/a/b/c", { policy: PUB });
  await seed(r.inner, "/p", { policy: PUB, members: { x: 1, y: 2 } });
  await seed(r.inner, "/p/q", { policy: PUB });
  await seed(r.inner, "/p/r", { owner: "alice", policy: { read: ["owner"] } });
  await putPublic(r, "a/b:v", { src: SHAPES });
  await putPublic(r, "p:x");
}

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
      await putFnPublic(r, "a/b:f", { src: PROBE });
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

    for (const [label, objects] of [
      ["memoryStore", undefined],
      ["an async store (pool only)", delayed],
    ] as const) {
      if (objects && !name.includes("pool")) continue;
      // The guest sees the record as plain {properties, children, verbs} arrays of strings.
      it(`shape and shapeAt return {properties, children, verbs} on ${label}, filtered for the caller`, async () => {
        const r = rig({ runner: mk().runner() as never, ...(objects ? { objects } : {}) });
        await tree(r);
        const alice = await run(r, "a/b:v");
        assert.deepEqual(
          [alice.status, alice.out],
          [
            200,
            [
              { properties: ["s", "n", "o"], children: ["a/b/c"], verbs: ["v"] },
              { properties: ["x", "y"], children: ["p/q", "p/r"], verbs: ["x"] },
            ],
          ],
        );
        const bob = (await run(r, "a/b:v", "bob")).out as { children: string[] }[];
        assert.deepEqual(bob[1]?.children, ["p/q"], "bob may not read /p/r");
      });
    }

    it("a shape the verb wraps in try still ends 503 when the store fails, and the host answers the next call", async () => {
      const r = rig({ runner: mk().runner() as never, objects: failing });
      await put(r, "a/b:v", {
        src: verb("try { return JSON.stringify(obj.shape()); } catch (e) { return 'caught'; }"),
      });
      await put(r, "ok:v", { src: verb("return 'up'") });
      await verbProblem(
        await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
        503,
        "unavailable",
      );
      assert.equal((await run(r, "ok:v")).out, "up");
    });

    it("a script can catch the new path refusal or let it out as 422", async () => {
      const r = rig({ runner: mk().runner() as never });
      const write = "obj.setAt('x\\u200by', 'n', 1)";
      await put(r, "a/b:v", {
        src: verb(`try { ${write}; } catch (e) { return e.message.split('\\x01')[2]; }`),
      });
      assert.equal((await run(r, "a/b:v")).out, "invalid-input");
      await put(r, "a/b:write", { src: verb(write) });
      const body = await verbProblem(
        (await run(r, "a/b:write")).res,
        422,
        "invalid-input",
        ":write",
      );
      assert.match(String(body.detail), /blank character/);
      assert.equal(await r.inner.getObject("/x\u200by"), undefined);
    });

    // The runner's bridge carries the refusal out of the guest, where catching it does not help.
    for (const [label, body] of [
      ["uncaught", "obj.query({ prefix: 'ws' }); return 'x'"],
      ["caught", "try { obj.query({ prefix: 'ws' }); } catch (e) {} return 'x'"],
    ] as const) {
      it(`obj.query with a malformed prefix, ${label}, ends 422 invalid-input`, async () => {
        const r = rig({ runner: mk().runner() as never });
        await put(r, "a/b:v", { src: verb(body) });
        await put(r, "ok:v", { src: verb("return 'up'") });
        await refusedPrefix(await r.call("POST", "/a/b:v", { as: "alice", body: "x" }));
        assert.equal((await run(r, "ok:v")).out, "up");
      });
    }

    // shape and shapeAt are supplied (ADR 0014), getBytes and getBytesAt answer none (ADR 0031 section 1), and query
    // is supplied where the store has scan (section 7). Unsupplied, the runner ends the invocation even when the verb
    // catches the call.
    it("obj.query({}) over a store without scan ends 501 unsupported-feature", async () => {
      const r = rig({ runner: mk().runner() as never, objects: noScan });
      await put(r, "a/b:v", { src: verb("try { obj.query({}); } catch (e) {} return 'x'") });
      await verbProblem(
        await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
        501,
        "unsupported-feature",
      );
    });

    it("obj.query({}) over a store with scan is supplied, so the same verb finishes", async () => {
      const r = rig({ runner: mk().runner() as never });
      await put(r, "a/b:v", { src: verb("try { obj.query({}); } catch (e) {} return 'x'") });
      const res = await run(r, "a/b:v");
      assert.deepEqual([res.status, res.out], [200, "x"]);
    });
  });
}

describe("object imports on the Node pool", () => {
  let pool: Pool;
  before(async () => {
    pool = await tracedPool();
  });
  after(() => pool.close());
  reads("the pool", () => ({ runner: () => pool }));

  it("a composed child's shape() describes its own path", async () => {
    const r = rig({ runner: pool as never });
    await seed(r.inner, "/p/q", { policy: PUB, members: { parent: 1 } });
    await seed(r.inner, "/c/d", { policy: PUB, members: { child: 1 } });
    await put(r, "c/d:v", { src: verb("return JSON.stringify(obj.shape().properties)") });
    await put(r, "p/q:v", {
      src: verb(
        "return JSON.stringify([obj.shape().properties, JSON.parse(compose('c/d:v', ''))])",
      ),
      query: calls("c/d:v"),
    });
    assert.deepEqual((await run(r, "p/q:v")).out, [["parent"], ["child"]]);
  });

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
    runner = await tracedRunner({ asyncImports: false });
  });
  after(() => runner.close());
  // The synchronous build is not an `asyncImports` runner, so a sync store is what carries the import.
  reads("in process", () => ({ runner: () => runner }));

  // ADR 0025 row B11: where reads cannot bind the host grants no object token, so `path` is the runner's stand-in too.
  it("on a store that is not sync, path and get both end 501 unsupported-feature", async () => {
    const r = rig({ runner: runner as never, objects: asyncStore });
    await put(r, "a/b:p", { src: verb("return obj.path()") });
    await put(r, "a/b:g", { src: verb("return String(obj.get('n'))") });
    await verbProblem(
      await r.call("POST", "/a/b:p", { as: "alice", body: "x" }),
      501,
      "unsupported-feature",
      ":p",
    );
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

// ADR 0018 section 8, Q8: shared state on the real runner. A read-modify-write of one counter is optimistic.
describe("a shared counter on the Node pool", () => {
  let p: Pool;
  before(async () => {
    p = await tracedPool();
  });
  after(() => p.close());
  const OPEN = { read: ["public"], write: ["public"] };
  const decl = [{ pattern: "a/{id}", name: "count", scope: "shared", acl: OPEN }];
  const BUMP = verb(
    "var n = obj.get('count') || 0; obj.set('count', n + 1); return String(n + 1);",
  );
  // Holds the first write of the shared record until two frames have read it (or 5 s pass), so a cold worker
  // cannot make the race flaky.
  const barrier = (i: ObjectStore): ObjectStore => {
    let reads = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    return {
      ...asyncStore(i),
      getObject: async (k) => {
        const o = await i.getObject(k);
        if (k === "/@shared/a/{id}" && ++reads >= 2) open();
        return o;
      },
      putObject: async (k, n, v) => {
        let t: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([gate, new Promise((r) => (t = setTimeout(r, 5000)))]);
        clearTimeout(t);
        return i.putObject?.(k, n, v) ?? false;
      },
    };
  };

  it("two sequential bumps through two instances give 1, then 2", async () => {
    const r = rig({ runner: p as never, dataProperties: decl });
    await seed(r.inner, "/a/1", { policy: OPEN });
    await seed(r.inner, "/a/2", { policy: OPEN });
    await put(r, "a/1:v", { src: BUMP });
    await put(r, "a/2:v", { src: BUMP });
    assert.equal((await run(r, "a/1:v")).out, 1);
    assert.equal((await run(r, "a/2:v")).out, 2);
    assert.deepEqual((await r.inner.getObject("/@shared/a/{id}"))?.members, { count: 2 });
  });

  it("two concurrent bumps: one commits and the other is 409 conflict, and no update is lost", async () => {
    // the barrier lets both frames read the record before either commits
    const r = rig({ runner: p as never, objects: barrier, dataProperties: decl });
    await seed(r.inner, "/a/1", { policy: OPEN });
    await putPublic(r, "a/1:v", { src: BUMP });
    const out = await Promise.all([run(r, "a/1:v", "alice"), run(r, "a/1:v", "bob")]);
    assert.deepEqual(out.map((x) => x.status).sort(), [200, 409]);
    await verbProblem(out.find((x) => x.status === 409)?.res as Response, 409, "conflict");
    assert.deepEqual((await r.inner.getObject("/@shared/a/{id}"))?.members, { count: 1 });
  });
});

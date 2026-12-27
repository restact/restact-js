// A held delete in the quota answer of a caller who may neither read nor write the object (#703, ADR 0033 section 8).
// The two-core form of heldNonReader.test.ts: the same steps over a hidden object and over a free path, with the whole
// answers compared. The verb is bob's run of alice's HTTP verb, so every write and delete is held for the commit.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { snapshot } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putRaw } from "./invoke.helpers.ts";
import { run as invoke, type Obj, objectRig, refusal, seed, text } from "./object.helpers.ts";
import { code, DELETED, del, delAt, exists, OPEN, replace, SHOWN } from "./objectDelete.helpers.ts";
import { backendOf, MOUNTS } from "./secrets.helpers.ts";

const HIDDEN = { read: ["owner"], write: ["owner"] };
type Opts = NonNullable<Parameters<typeof objectRig>[0]>;
type Rig = ReturnType<typeof objectRig>;
type Steps = (o: Obj, r: Rig) => unknown;
type Plant = (r: Rig) => unknown;

// The hidden path: another path, written with setAt, or the verb's bound object, written with set.
const OTHER = { at: "/hid/x", write: (o: Obj) => o.setAt?.("hid/x", "v", text("1")) };
const BOUND = { at: "/a/b", write: (o: Obj) => o.set?.("v", text("1")) };
type Target = typeof OTHER;

// {"v":"1"} is 9 bytes and {"v":"123456789"} is 17.
const NINE = { v: "1" };
const SEVENTEEN = { v: "123456789" };
const owned =
  (path: string, members: Record<string, string> = NINE, owner = "bob"): Plant =>
  (r) =>
    seed(r.inner, path, { owner, members, ...(owner === "bob" ? {} : { policy: OPEN }) });
const planted =
  (...plants: Plant[]): Plant =>
  async (r) => {
    for (const p of plants) await p(r);
  };

async function answer(
  f: Target,
  hidden: boolean,
  opts: Opts,
  steps: Steps,
  plant: Plant = () => {},
) {
  const r = objectRig({ objectBinding: "strict", http: true, ...opts });
  await seed(r.inner, "/a", { owner: "alice", policy: OPEN });
  if (hidden) await seed(r.inner, f.at, { owner: "alice", policy: HIDDEN });
  await plant(r);
  await putRaw(r, "a:v", {
    policy: { execute: ["public"] },
    declarations: {
      kind: "action",
      httpVerb: { requestHeaders: [], produces: [], redirects: "none" },
    },
  });
  r.use(async (o, c) => {
    const out = await steps(o, r);
    (c.opts.imports as { response: { setStatus(n: number): unknown } }).response.setStatus(200);
    return out ?? "done";
  });
  const before = await r.inner.getObject(f.at);
  const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
  assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  if (hidden) assert.deepEqual(await r.inner.getObject(f.at), before, "the object is untouched");
  return { res, r };
}

const both = async (f: Target, opts: Opts, steps: Steps, plant?: Plant) => ({
  free: (await answer(f, false, opts, steps, plant)).res,
  hidden: (await answer(f, true, opts, steps, plant)).res,
});
type Pair = Awaited<ReturnType<typeof both>>;
// The baseline is asserted first, so two equal wrong answers do not pass.
const isQuota = async ({ free, hidden }: Pair) => {
  await assertProblem(free.clone(), 429, "quota");
  assert.deepEqual(await snapshot(hidden), await snapshot(free));
};
const succeedsOr404 = async ({ free, hidden }: Pair) => {
  assert.equal(free.status, 200);
  await assertProblem(hidden, 404, "not-found");
};

// Each call must be taken, so a delete the core refused cannot be mistaken for one that was counted.
const taken = async (call: () => unknown) => assert.equal((await refusal(call)).code, "ok");
const steps =
  (...calls: ((o: Obj) => unknown)[]): Steps =>
  async (o) => {
    for (const call of calls) await taken(() => call(o));
  };
const thenWrite =
  (f: Target, ...calls: ((o: Obj) => unknown)[]): Steps =>
  async (o, r) => {
    await steps(...calls)(o, r);
    await f.write(o);
  };
const setA =
  (path: string, v = "1") =>
  (o: Obj) =>
    o.setAt?.(path, "v", text(v));
const delA = (path: string) => (o: Obj) => o.deleteAt?.(path);
const setBound = (o: Obj) => o.set?.("v", text("1"));
const delBound = (o: Obj) => o.delete?.();

describe("a held delete drops the writes held before it from the check", () => {
  const forms = [
    { name: "a new path set and then deleted", calls: [setA("new/a"), delA("new/a")] },
    { name: "the bound object set and then deleted", calls: [setBound, delBound] },
  ];
  for (const form of forms) {
    const run = thenWrite(OTHER, ...form.calls);
    it(`${form.name}, in the object count`, async () => {
      await succeedsOr404(await both(OTHER, { ownerQuota: { objects: 1 } }, run));
    });
    it(`${form.name}, in the bytes`, async () => {
      await succeedsOr404(await both(OTHER, { ownerQuota: { objectBytes: 9 } }, run));
    });
  }

  it("the growth of a stored object set and then deleted", async () => {
    const run = thenWrite(OTHER, setA("own/x", "123456789"), delA("own/x"));
    await succeedsOr404(await both(OTHER, { ownerQuota: { objects: 1 } }, run, owned("/own/x")));
  });
});

describe("a held delete of the caller's own stored object frees its room", () => {
  // bob holds own/x (17 bytes) and own/keep (9): without own/x the new write makes 18.
  const two = planted(owned("/own/x", SEVENTEEN), owned("/own/keep"));
  const bound = planted(owned("/a/b", SEVENTEEN), owned("/own/keep"));
  const forms = [
    { name: "deleteAt", run: thenWrite(OTHER, delA("own/x")), plant: two },
    { name: "delete of the bound object", run: thenWrite(OTHER, delBound), plant: bound },
  ];
  for (const { name, run, plant } of forms) {
    it(`${name}: one object of a full count`, async () => {
      await succeedsOr404(await both(OTHER, { ownerQuota: { objects: 2 } }, run, plant));
    });
    it(`${name}: its stored size`, async () => {
      await succeedsOr404(await both(OTHER, { ownerQuota: { objectBytes: 18 } }, run, plant));
    });
    it(`${name}: both, under both caps`, async () => {
      const ownerQuota = { objects: 2, objectBytes: 18 };
      await succeedsOr404(await both(OTHER, { ownerQuota }, run, plant));
    });
    it(`${name}: and no more than its stored size`, async () => {
      await isQuota(await both(OTHER, { ownerQuota: { objectBytes: 17 } }, run, plant));
    });
  }

  it("a refused delete at a secrets mount frees nothing", async () => {
    const secrets = { mounts: MOUNTS, backend: backendOf() };
    const codes: string[] = [];
    const run: Steps = async (o) => {
      codes.push((await refusal(() => o.deleteAt?.("vault/x"))).code);
      await OTHER.write(o);
    };
    const plant = planted(owned("/vault/x", SEVENTEEN), owned("/own/keep"));
    for (const ownerQuota of [{ objects: 2 }, { objectBytes: 26 }]) {
      const pair = await both(OTHER, { ownerQuota, secrets }, run, plant);
      assert.deepEqual(codes.splice(0), ["forbidden", "forbidden"]);
      await isQuota(pair);
    }
  });
});

describe("a held delete of another owner's object frees nothing of the caller's", () => {
  const run = thenWrite(OTHER, delA("other/x"));
  const plant = planted(owned("/other/x", SEVENTEEN, "carol"), owned("/own/keep"));

  it("in the object count", async () => {
    await isQuota(await both(OTHER, { ownerQuota: { objects: 1 } }, run, plant));
  });
  it("in the bytes", async () => {
    await isQuota(await both(OTHER, { ownerQuota: { objectBytes: 17 } }, run, plant));
  });
});

describe("a delete frees its room at its own place in commit order", () => {
  const own = owned("/own/x");

  it("a write held before the delete still meets the full quota", async () => {
    // The hidden write is called first.
    const first: Steps = async (o) => {
      await OTHER.write(o);
      await o.deleteAt?.("own/x");
    };
    await isQuota(await both(OTHER, { ownerQuota: { objects: 1 } }, first, own));
    // A new path written before the delete is refused at its own write.
    const between: Steps = async (o) => {
      await setA("new/a")(o);
      await o.deleteAt?.("own/x");
      await OTHER.write(o);
    };
    await isQuota(await both(OTHER, { ownerQuota: { objects: 1 } }, between, own));
  });

  it("the bound object commits first, so a later delete frees nothing for it", async () => {
    const run = thenWrite(BOUND, delA("own/x"));
    await isQuota(await both(BOUND, { ownerQuota: { objects: 1 } }, run, own));
  });

  it("a deleted path keeps the place of its first held write", async () => {
    // Commit order: own/x (deleted), new/a, hid/x. One object is free for new/a and one for hid/x.
    const run = thenWrite(OTHER, setA("own/x"), setA("new/a"), delA("own/x"));
    await succeedsOr404(await both(OTHER, { ownerQuota: { objects: 2 } }, run, own));
    // With one object the second path is refused at its own write, so the calls are not required to be taken.
    const refused: Steps = async (o) => {
      await setA("own/x")(o);
      await setA("new/a")(o);
    };
    await isQuota(await both(OTHER, { ownerQuota: { objects: 1 } }, refused, own));
  });
});

describe("what a held delete reads", () => {
  // Counts the reads of /own/x, and runs `onMembers` in place of each member read.
  const watched = (onMembers: (i: ObjectStore, nth: number) => void = () => {}) => {
    const reads = { access: 0, members: 0 };
    const objects = (i: ObjectStore): ObjectStore => ({
      ...i,
      getAccess: (p) => {
        if (p === "/own/x") reads.access++;
        return (i.getAccess ?? i.getObject).call(i, p);
      },
      getObject: (p) => {
        if (p === "/own/x") onMembers(i, ++reads.members);
        return i.getObject(p);
      },
    });
    return { reads, objects };
  };

  it("no members without a byte cap", async () => {
    for (const ownerQuota of [undefined, { objects: 2 }]) {
      const { reads, objects } = watched();
      const opts = { objects, ...(ownerQuota ? { ownerQuota } : {}) };
      // The reads are counted inside the verb, before the test's own reads of the store.
      let inVerb: typeof reads | undefined;
      const run: Steps = async (o) => {
        await taken(() => o.deleteAt?.("own/x"));
        inVerb = { ...reads };
      };
      const { res, r } = await answer(OTHER, false, opts, run, owned("/own/x"));
      assert.equal(res.status, 200);
      assert.ok((inVerb?.access ?? 0) > 0, "the delete was decided (the intercept fired)");
      assert.equal(inVerb?.members, 0);
      assert.equal(await exists(r, "/own/x"), false);
    }
  });

  it("a failing member read under a byte cap is unavailable and holds nothing", async () => {
    let failing = false;
    const { reads, objects } = watched(() => {
      if (failing) throw new Error("store down");
    });
    const run: Steps = async (o) => {
      failing = true;
      const first = await delAt(o, "own/x");
      failing = false;
      return first;
    };
    const opts = { objects, ownerQuota: { objectBytes: 100 } };
    const { res, r } = await answer(OTHER, false, opts, run, owned("/own/x"));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '"unavailable"');
    assert.ok(reads.members > 0, "the members were read (the intercept fired)");
    assert.equal(await exists(r, "/own/x"), true);
  });

  it("an object that grew between the reads is sized again", async () => {
    // It grows from 9 bytes to 17 under the first member read; own/keep holds 9.
    for (const hidden of [false, true]) {
      const { reads, objects } = watched((i, nth) => {
        if (nth === 1) replace(i, "/own/x", { members: SEVENTEEN });
      });
      const run = thenWrite(OTHER, delA("own/x"));
      const plant = planted(owned("/own/x"), owned("/own/keep"));
      const opts = { objects, ownerQuota: { objectBytes: 18 } };
      const { res } = await answer(OTHER, hidden, opts, run, plant);
      assert.ok(reads.members > 0, "the members were read (the intercept fired)");
      if (hidden) await assertProblem(res, 404, "not-found");
      else assert.equal(res.status, 200);
    }
  });

  it("an object that moves at every read is a conflict after the third", async () => {
    const { reads, objects } = watched((i) => replace(i, "/own/x", { members: NINE }));
    let inVerb = 0;
    const run: Steps = async (o) => {
      const first = await delAt(o, "own/x");
      inVerb = reads.members;
      return first;
    };
    const opts = { objects, ownerQuota: { objectBytes: 100 } };
    const { res, r } = await answer(OTHER, false, opts, run, owned("/own/x"));
    assert.equal(await res.text(), '"conflict"');
    assert.equal(inVerb, 3);
    assert.equal(await exists(r, "/own/x"), true);
  });

  it("an object that became another's between the reads is refused", async () => {
    const { reads, objects } = watched((i, nth) => {
      if (nth === 1) replace(i, "/own/x", { owner: "carol", policy: SHOWN });
    });
    const run: Steps = (o) => delAt(o, "own/x");
    const opts = { objects, ownerQuota: { objectBytes: 100 } };
    const { res, r } = await answer(OTHER, false, opts, run, owned("/own/x"));
    assert.ok(reads.members > 0, "the members were read (the intercept fired)");
    assert.equal(await res.text(), '"forbidden"');
    assert.equal(await exists(r, "/own/x"), true);
  });
});

describe("a write in flight when a held delete of its path is recorded", () => {
  // An asynchronous store whose first member read of `path` waits until the verb releases it.
  const stalled = (path: string) => {
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const state = { held: false };
    const objects = (i: ObjectStore): ObjectStore => ({
      ...i,
      getAccess: async (p) => (i.getAccess ?? i.getObject).call(i, p),
      getObject: async (p) => {
        if (p === path && !state.held) {
          state.held = true;
          await gate;
        }
        return i.getObject(p);
      },
    });
    return { state, objects, release: () => open() };
  };

  const cases = [
    {
      name: "a setAt is a conflict",
      path: "/own/x",
      write: setA("own/x", "2"),
      remove: (o: Obj) => delAt(o, "own/x"),
      want: { code: "conflict", message: DELETED },
    },
    {
      name: "a bound set is a conflict",
      path: "/a/b",
      write: setBound,
      remove: del,
      want: { code: "conflict", message: DELETED },
    },
    {
      name: "a removeAt is not-found",
      path: "/own/x",
      write: (o: Obj) => o.removeAt?.("own/x", "v"),
      remove: (o: Obj) => delAt(o, "own/x"),
      want: { code: "not-found" },
    },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      const { state, objects, release } = stalled(c.path);
      const got: { write?: { code: string; message: string }; del?: string } = {};
      const run: Steps = async (o) => {
        const writing = refusal(() => c.write(o));
        got.del = await c.remove(o);
        release();
        got.write = await writing;
      };
      const { res, r } = await answer(OTHER, false, { objects }, run, owned(c.path));
      assert.equal(res.status, 200);
      assert.ok(state.held, "the write's read was in flight (the intercept fired)");
      assert.equal(got.del, "ok");
      assert.equal(code(got.write), c.want.code);
      if (c.want.message) assert.equal(got.write?.message, c.want.message);
      assert.equal(await exists(r, c.path), false);
    });
  }

  it("a setAt whose put is in flight at an at-call deleteAt is a conflict", async () => {
    // Not an HTTP frame: both calls act on the store at once, and the write's put arrives after the delete.
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let held = false;
    const objects = (i: ObjectStore): ObjectStore => ({
      ...i,
      putObject: async (p, next, v) => {
        if (p === "/own/x" && !held) {
          held = true;
          await gate;
        }
        return i.putObject?.(p, next, v) ?? false;
      },
    });
    const r = objectRig({ objects });
    await seed(r.inner, "/own/x", { owner: "alice", members: NINE });
    const got: { write?: { code: string; message: string }; del?: string } = {};
    r.use(async (o) => {
      const writing = refusal(() => setA("own/x", "2")(o));
      got.del = await delAt(o, "own/x");
      open();
      got.write = await writing;
      return "done";
    });
    await put(r, "z:v");
    assert.equal((await invoke(r, "z:v")).status, 200);
    assert.ok(held, "the write's put was in flight (the intercept fired)");
    assert.equal(got.del, "ok");
    assert.deepEqual(got.write, { code: "conflict", message: DELETED });
    assert.equal(await exists(r, "/own/x"), false);
  });
});

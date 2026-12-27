// A held write by a caller who may neither read nor write the object runs the ancestor guard and the owner quota at the
// call, as a write applied at once does (ADR 0033 section 8). Each case runs on two cores that differ only in the
// stored object and compares the whole answer.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { snapshot } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { type Obj, objectRig, refusal, seed, text } from "./object.helpers.ts";
import { backendOf, MOUNTS } from "./secrets.helpers.ts";

const OPEN = { read: ["public"], write: ["public"] };
const HIDDEN = { read: ["owner"], write: ["owner"] };
type Opts = NonNullable<Parameters<typeof objectRig>[0]>;
type Rig = ReturnType<typeof objectRig>;
type Steps = (o: Obj, r: Rig, hidden: boolean) => unknown;

// The two held forms: a bound `set`, and an HTTP verb's `setAt` of another path.
const FORMS = [
  { form: "a bound set", at: "/a/b", http: false, write: (o: Obj) => o.set?.("v", text("1")) },
  {
    form: "an HTTP verb's setAt",
    at: "/hid/x",
    http: true,
    write: (o: Obj) => o.setAt?.("hid/x", "v", text("1")),
  },
] as const;
// Every method of the store answers with a promise.
const slow = (s: ObjectStore) =>
  Object.fromEntries(
    Object.entries(s).map(([k, v]) => [
      k,
      typeof v === "function" ? async (...a: unknown[]) => v(...a) : v,
    ]),
  ) as unknown as ObjectStore;

type Form = { at: string; http: boolean; write: (o: Obj) => unknown };

// bob runs alice's verb; the object at `f.at` is stored when `hidden`.
async function answer(
  f: Form,
  hidden: boolean,
  opts: Opts,
  steps: Steps,
  plant: (r: Rig) => unknown = () => {},
) {
  const r = objectRig({
    objectBinding: "strict",
    ...(f.http ? { http: true as const } : {}),
    ...opts,
  });
  await seed(r.inner, "/a", { owner: "alice", policy: OPEN });
  if (hidden) await seed(r.inner, f.at, { owner: "alice", policy: HIDDEN });
  await plant(r);
  await putRaw(r, "a:v", {
    policy: { execute: ["public"] },
    ...(f.http
      ? {
          declarations: {
            kind: "action",
            httpVerb: { requestHeaders: [], produces: [], redirects: "none" },
          },
        }
      : {}),
  });
  r.use(async (o, c) => {
    const out = await steps(o, r, hidden);
    if (f.http) {
      (c.opts.imports as { response: { setStatus(n: number): unknown } }).response.setStatus(200);
    }
    return out ?? "done";
  });
  const before = await r.inner.getObject(f.at);
  const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
  assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  if (hidden) assert.deepEqual(await r.inner.getObject(f.at), before, "the object is untouched");
  return { res, r };
}

const both = async (f: Form, opts: Opts, steps: Steps, plant?: Parameters<typeof answer>[4]) => ({
  free: (await answer(f, false, opts, steps, plant)).res,
  hidden: (await answer(f, true, opts, steps, plant)).res,
});
const alike = async (
  { free, hidden }: { free: Response; hidden: Response },
  status: number,
  code: string,
) => {
  // The baseline first, so two equal wrong answers do not pass.
  await assertProblem(free.clone(), status, code);
  assert.deepEqual(await snapshot(hidden), await snapshot(free));
};
const succeedsOr404 = async ({ free, hidden }: { free: Response; hidden: Response }) => {
  assert.equal(free.status, 200);
  await assertProblem(hidden, 404, "not-found");
};

for (const f of FORMS) {
  describe(`${f.form} by a caller who may neither read nor write the object`, () => {
    it("is quota when the caller's object count is full", async () => {
      await alike(await both(f, { ownerQuota: { objects: 0 } }, f.write), 429, "quota");
    });

    it("is quota when the write alone passes the caller's byte cap, and not-found when it fits", async () => {
      // {"v":"1"} is 9 bytes.
      await alike(await both(f, { ownerQuota: { objectBytes: 8 } }, f.write), 429, "quota");
      await succeedsOr404(await both(f, { ownerQuota: { objectBytes: 9 } }, f.write));
    });

    it("is not-found without a cap and with room under one", async () => {
      await succeedsOr404(await both(f, {}, f.write));
      await succeedsOr404(await both(f, { ownerQuota: { objects: 1 } }, f.write));
    });

    for (const ownerQuota of [undefined, { objects: 0 }]) {
      it(`is ancestor-claim above another owner's object, ${ownerQuota ? "before a full quota" : "without a quota"}`, async () => {
        const below = (r: Rig) => seed(r.inner, `${f.at}/kid`, { owner: "carol" });
        const opts = ownerQuota ? { ownerQuota } : {};
        await alike(await both(f, opts, f.write, below), 409, "ancestor-claim");
      });
    }

    it("is unavailable when the usage read fails", async () => {
      const objects = (s: ObjectStore): ObjectStore => ({
        ...s,
        usage: () => {
          throw new Error("store down");
        },
      });
      await alike(
        await both(f, { ownerQuota: { objects: 9 }, objects }, f.write),
        503,
        "unavailable",
      );
    });

    it("lets the verb catch the refusal and answer", async () => {
      const { res } = await answer(f, true, { ownerQuota: { objects: 0 } }, async (o) => {
        const { code } = await refusal(() => f.write(o));
        return code;
      });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), '"quota"');
    });

    it("stays not-found for a removal, whatever the quota", async () => {
      const { res } = await answer(f, true, { ownerQuota: { objects: 0 } }, (o) =>
        f.http ? o.removeAt?.("hid/x", "v") : o.remove?.("v"),
      );
      await assertProblem(res, 404, "not-found");
    });
  });
}

describe("the check counts the objects the same run has yet to create", () => {
  const f = FORMS[1];
  const after = (first: (o: Obj) => unknown) => async (o: Obj) => {
    await first(o);
    await f.write(o);
  };
  const made = after((o) => o.setAt?.("new/a", "v", text("1")));

  it("in the object count", async () => {
    await alike(await both(f, { ownerQuota: { objects: 1 } }, made), 429, "quota");
    await succeedsOr404(await both(f, { ownerQuota: { objects: 2 } }, made));
  });

  it("in the bytes", async () => {
    await alike(await both(f, { ownerQuota: { objectBytes: 17 } }, made), 429, "quota");
    await succeedsOr404(await both(f, { ownerQuota: { objectBytes: 18 } }, made));
  });

  it("the bound object among them", async () => {
    const bound = after((o) => o.set?.("v", text("1")));
    await alike(await both(f, { ownerQuota: { objects: 1 } }, bound), 429, "quota");
    await succeedsOr404(await both(f, { ownerQuota: { objects: 2 } }, bound));
  });

  it("but not one it has emptied again", async () => {
    const emptied = after(async (o) => {
      await o.setAt?.("new/a", "v", text("1"));
      await o.removeAt?.("new/a", "v");
    });
    await succeedsOr404(await both(f, { ownerQuota: { objects: 1, objectBytes: 9 } }, emptied));
  });

  it("nor a held write to an object that is stored, which adds none", async () => {
    const stored = after((o) => o.setAt?.("open/x", "v", text("1")));
    const plant = (r: Rig) => seed(r.inner, "/open/x", { owner: "alice", policy: OPEN });
    await succeedsOr404(await both(f, { ownerQuota: { objects: 1 } }, stored, plant));
  });

  // The commit makes the held writes one at a time, the bound object first; the check follows it.
  const own = (v: string) => (r: Rig) => seed(r.inner, "/own/x", { owner: "bob", members: { v } });

  it("and the growth of the caller's own stored objects", async () => {
    // 9 bytes grow to 17, and the new object adds 9.
    const grown = after((o) => o.setAt?.("own/x", "v", text("123456789")));
    await alike(await both(f, { ownerQuota: { objectBytes: 25 } }, grown, own("1")), 429, "quota");
    await succeedsOr404(await both(f, { ownerQuota: { objectBytes: 26 } }, grown, own("1")));
  });

  it("and the room an earlier write makes", async () => {
    const shrunk = after((o) => o.setAt?.("own/x", "v", text("1")));
    await succeedsOr404(
      await both(f, { ownerQuota: { objectBytes: 18 } }, shrunk, own("123456789")),
    );
    const emptied = after((o) => o.removeAt?.("own/x", "v"));
    // {} is 2 bytes.
    await succeedsOr404(
      await both(f, { ownerQuota: { objectBytes: 11 } }, emptied, own("123456789")),
    );
  });

  it("and names only the caps the first write that does not fit would cross", async () => {
    const answers = await both(f, { ownerQuota: { objects: 1, objectBytes: 8 } }, made);
    await alike({ ...answers, hidden: answers.hidden.clone() }, 429, "quota");
    assert.equal(((await answers.hidden.json()) as { errors: unknown[] }).errors.length, 1);
  });

  it("the bound object first, though the verb wrote it later", async () => {
    // bob holds 36 bytes. In commit order the bound object shrinks by 18 before own/x grows by 8.
    const steps: Steps = async (o) => {
      await o.setAt?.("own/x", "v", text("123456789"));
      await o.set?.("v", text("1"));
      await f.write(o);
    };
    const plant = async (r: Rig) => {
      await own("1")(r);
      await seed(r.inner, "/a/b", { owner: "bob", members: { v: "1234567890123456789" } });
    };
    await succeedsOr404(await both(f, { ownerQuota: { objectBytes: 35 } }, steps, plant));
  });

  it("but not what a write adds to another owner", async () => {
    const steps = after((o) => o.setAt?.("open/x", "v", text("1")));
    const plant = async (r: Rig) => {
      await seed(r.inner, "/own/x", { owner: "bob", members: { v: "123456789" } });
      await seed(r.inner, "/open/x", { owner: "alice", policy: OPEN });
    };
    // bob holds 17 bytes and adds 9; the 8 more are alice's.
    await succeedsOr404(await both(f, { ownerQuota: { objectBytes: 30 } }, steps, plant));
  });

  it("and the member a write to a secret reference drops", async () => {
    const steps = after((o) => o.setAt?.("vault/x", "v", text("1")));
    const plant = (r: Rig) =>
      seed(r.inner, "/vault/x", { owner: "bob", members: { v: "1", value: "123456789" } });
    const secrets = { mounts: MOUNTS, backend: backendOf() };
    await succeedsOr404(await both(f, { ownerQuota: { objectBytes: 18 }, secrets }, steps, plant));
  });

  it("and every value of a path whose first writes overlap", async () => {
    const steps = after((o) =>
      Promise.all([o.setAt?.("new/a", "v", text("1")), o.setAt?.("new/a", "w", text("1"))]),
    );
    // 17 bytes and 9.
    await alike(
      await both(f, { ownerQuota: { objectBytes: 25 }, objects: slow }, steps),
      429,
      "quota",
    );
    await succeedsOr404(await both(f, { ownerQuota: { objectBytes: 26 }, objects: slow }, steps));
  });

  it("each path as its last held write found it", async () => {
    const twice = (between: (r: Rig) => unknown) => async (o: Obj, r: Rig) => {
      await o.setAt?.("late/x", "v", text("1"));
      await between(r);
      await o.setAt?.("late/x", "w", text("1"));
      await f.write(o);
    };
    const stored = twice((r) => seed(r.inner, "/late/x", { owner: "alice", policy: OPEN }));
    await succeedsOr404(await both(f, { ownerQuota: { objects: 1 } }, stored));
    const gone = twice(async (r) => {
      const { version } = (await r.inner.getObject("/late/x")) as { version: string };
      assert.equal(await r.inner.deleteObject?.("/late/x", version), true);
    });
    const plant = (r: Rig) => seed(r.inner, "/late/x", { owner: "alice", policy: OPEN });
    await alike(await both(f, { ownerQuota: { objects: 1 } }, gone, plant), 429, "quota");
  });
});

describe("the object the write names, held from before it was stored", () => {
  // The first write finds nothing at the path. On one core the object is stored before the second.
  const run = async (
    ownerQuota: object,
    stored: boolean,
    between?: (o: Obj) => unknown,
    plant?: (r: Rig) => unknown,
  ) => {
    const f = { ...FORMS[1], at: "/late/x" };
    const steps: Steps = async (o, r) => {
      await o.setAt?.("late/x", "v", text("1"));
      if (stored) await seed(r.inner, "/late/x", { owner: "alice", policy: HIDDEN });
      await between?.(o);
      await o.setAt?.("late/x", "w", text("1"));
    };
    return (await answer(f, false, { ownerQuota }, steps, plant)).res;
  };
  const pair = async (
    ownerQuota: object,
    between?: (o: Obj) => unknown,
    plant?: (r: Rig) => unknown,
  ) => ({
    free: await run(ownerQuota, false, between, plant),
    hidden: await run(ownerQuota, true, between, plant),
  });

  it("keeps its place among the held writes", async () => {
    // bob stores 17 bytes and the last write makes late/x 17: 34 where it was first written, 26
    // had the shrinking write of own/x come before it.
    const plant = (r: Rig) =>
      seed(r.inner, "/own/x", { owner: "bob", members: { v: "123456789" } });
    const between: (o: Obj) => unknown = (o) => o.setAt?.("own/x", "v", text("1"));
    await alike(await pair({ objectBytes: 33 }, between, plant), 429, "quota");
  });

  it("counts once", async () => {
    await succeedsOr404(await pair({ objects: 1 }));
  });

  it("is sized with every value held for it", async () => {
    // {"v":"1","w":"1"} is 17 bytes.
    await alike(await pair({ objectBytes: 16 }), 429, "quota");
    await succeedsOr404(await pair({ objectBytes: 17 }));
  });
});

describe("the checks on other stores and declarations", () => {
  const f = FORMS[1];

  it("a failing read of the objects below is unavailable", async () => {
    const objects = (s: ObjectStore): ObjectStore => ({
      ...s,
      foreignBelow: () => {
        throw new Error("store down");
      },
    });
    await alike(await both(f, { objects }, f.write), 503, "unavailable");
  });

  it("an asynchronous store answers the same", async () => {
    await alike(
      await both(f, { ownerQuota: { objects: 0 }, objects: slow }, f.write),
      429,
      "quota",
    );
  });

  it("a caller the property's acl refuses, on an object it may write but not read", async () => {
    const dataProperties = [{ pattern: "wo/x", name: "v", acl: { write: ["owner"] } }];
    const run = async (hidden: boolean) =>
      (
        await answer(
          f,
          false,
          { ownerQuota: { objects: 0 }, dataProperties },
          (o) => o.setAt?.("wo/x", "v", text("1")),
          (r) =>
            hidden && seed(r.inner, "/wo/x", { policy: { read: ["owner"], write: ["public"] } }),
        )
      ).res;
    await alike({ free: await run(false), hidden: await run(true) }, 429, "quota");
  });
});

// ADR 0033 section 8: a held write that would create an object is checked against the owner quota at the call, right
// after the ancestor guard, and again at the commit, so its answer does not show whether a hidden object is there.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ObjectStore } from "../src/index.ts";
import { quotaBody } from "../src/quota.ts";
import { calls } from "./compose.helpers.ts";
import { seed } from "./dataPlane.helpers.ts";
import { HIDDEN, HTTP, OPEN, type Opts, type Rig, status, world } from "./heldGuard.helpers.ts";
import { put, putPublic } from "./invoke.helpers.ts";
import type { Ctx } from "./native.helpers.ts";
import { composeFrom } from "./nativeCompose.helpers.ts";
import { type Obj, objectRig, refusal, run, text } from "./object.helpers.ts";
import { fRig, player, verbAt } from "./runsAsFrame.helpers.ts";

const code = async (f: () => unknown) => (await refusal(f)).code;
const OBJECTS = quotaBody(["objects"]);
type Wrap = (i: ObjectStore) => ObjectStore;
const same: Wrap = (i) => i;
// Every method answers with a promise, `usage` among them.
const slow: Wrap = (i) =>
  Object.fromEntries(
    Object.entries(i)
      .filter(([k]) => k !== "sync")
      .map(([k, v]) => [k, typeof v === "function" ? async (...a: unknown[]) => v(...a) : v]),
  ) as unknown as ObjectStore;
const STORES = [
  ["a sync store", same],
  ["an async store", slow],
] as const;
// Records every store call by method and first argument, so two runs can be compared call for call.
const spy =
  (log: string[], then: Wrap = same): Wrap =>
  (i) =>
    then(
      Object.fromEntries(
        Object.entries(i).map(([k, v]) => [
          k,
          typeof v === "function"
            ? (...a: unknown[]) => {
                log.push(`${k} ${typeof a[0] === "string" ? a[0] : ""}`);
                return v.apply(i, a);
              }
            : v,
        ]),
      ) as unknown as ObjectStore,
    );
const usageReads = (log: string[]) => log.filter((l) => l.startsWith("usage ")).length;

type Form = {
  name: string;
  path: string;
  http: boolean;
  write: (o: Obj) => unknown;
  read: (o: Obj) => unknown;
};
const BOUND: Form = {
  name: "a bound set",
  path: "/a/b",
  http: false,
  write: (o) => o.set?.("v", text("1")),
  read: (o) => o.get?.("v"),
};
const SET_AT: Form = {
  name: "an HTTP setAt",
  path: "/hid/x",
  http: true,
  write: (o) => o.setAt?.("hid/x", "v", text("1")),
  read: (o) => o.getAt?.("hid/x", "v"),
};
const FORMS: Form[] = [
  BOUND,
  { ...BOUND, name: "a bound set in an HTTP frame", http: true },
  SET_AT,
];

const bobs =
  (path: string, members: Record<string, string> = { v: "1" }) =>
  (r: Rig) =>
    seed(r.inner, path, { owner: "bob", members });
const carols = (path: string) => (r: Rig) => seed(r.inner, path, { owner: "carol", policy: OPEN });

// The same steps over a free path and over alice's object at `f.path`, which bob may neither read nor write.
async function pair(
  f: Form,
  opts: Opts,
  steps: (o: Obj, seen: unknown[]) => unknown,
  o: { plant?: (r: Rig) => unknown; paths?: string[] } = {},
) {
  const one = async (hidden: boolean) => {
    const seen: unknown[] = [];
    let before: unknown;
    const out = await world({
      http: f.http,
      opts,
      plant: async (r) => {
        if (hidden) await seed(r.inner, f.path, { owner: "alice", policy: HIDDEN });
        await o.plant?.(r);
        before = await r.inner.getObject(f.path);
      },
      paths: o.paths ?? [],
      steps: async (obj) => {
        await steps(obj, seen);
        return "carried on";
      },
    });
    if (hidden) assert.deepEqual(await out.r.inner.getObject(f.path), before, "untouched");
    return { seen, answer: out.answer, stored: out.stored };
  };
  return { free: await one(false), hidden: await one(true) };
}

const failingUsage: Wrap = (i) => ({
  ...i,
  usage: () => {
    throw new Error("store down");
  },
});

describe("a held create over the quota answers a free path and a hidden object alike (#971)", () => {
  const first = (o: Obj) => o.setAt?.("new/a", "v", text("1"));
  const cases: {
    name: string;
    opts: Opts;
    status: number;
    want: string;
    wrap?: Wrap;
    held?: true;
    below?: true;
  }[] = [
    {
      name: "a full object count",
      opts: { ownerQuota: { objects: 0 } },
      status: 429,
      want: "quota",
    },
    { name: "full bytes", opts: { ownerQuota: { objectBytes: 8 } }, status: 429, want: "quota" },
    // {"v":"1"} is 9 bytes.
    {
      name: "a count the earlier held write took",
      opts: { ownerQuota: { objects: 1 } },
      status: 429,
      want: "quota",
      held: true,
    },
    {
      name: "bytes the earlier held write took",
      opts: { ownerQuota: { objectBytes: 17 } },
      status: 429,
      want: "quota",
      held: true,
    },
    {
      name: "another owner's object below as well as a full quota",
      opts: { ownerQuota: { objects: 0 } },
      status: 409,
      want: "ancestor-claim",
      below: true,
    },
    {
      name: "a failed usage read",
      opts: { ownerQuota: { objects: 9 } },
      status: 503,
      want: "unavailable",
      wrap: failingUsage,
    },
  ];
  for (const [store, wrap] of STORES) {
    for (const f of FORMS) {
      for (const c of cases) {
        // Outside an HTTP frame a write of another path is made at its call, so nothing is held before the bound set.
        if (c.held && !f.http) continue;
        for (const caught of [true, false]) {
          it(`${f.name}, ${store}, ${c.name}, ${caught ? "caught" : "uncaught"}`, async () => {
            const objects: Wrap = (i) => wrap((c.wrap ?? same)(i));
            const { free, hidden } = await pair(
              f,
              { ...c.opts, objects },
              async (o, seen) => {
                if (c.held) await first(o);
                if (!caught) return f.write(o);
                seen.push(await code(() => f.write(o)), await f.read(o));
              },
              {
                paths: ["/new/a"],
                ...(c.below ? { plant: carols(`${f.path}/kid`) } : {}),
              },
            );
            // The free path first, so two equal wrong answers do not pass.
            if (caught) {
              assert.deepEqual(free.seen, [c.want, undefined]);
              assert.equal(free.answer.status, 200, free.answer.body);
            } else {
              assert.equal(free.answer.status, c.status, free.answer.body);
              assert.equal(JSON.parse(free.answer.body).restact_code, c.want);
            }
            assert.deepEqual(hidden, free);
          });
        }
      }
    }
  }

  // A verb that runs as its owner is charged and judged as alice, who owns /a already and may not read carol's object.
  for (const [name, at, step, http] of [
    ["a bound set", "/a/b", ["set", "v", "1"], false],
    ["an HTTP setAt", "/hid/x", ["setAt", "hid/x", "v", "1"], true],
  ] as const) {
    it(`${name} of a verb that runs as its owner`, async () => {
      const one = async (hidden: boolean) => {
        const r = fRig(
          { objectBinding: "strict", ownerQuota: { objects: 1 } },
          http ? { http: true } : {},
        );
        await seed(r.inner, "/a", { owner: "alice", policy: OPEN });
        if (hidden) await seed(r.inner, at, { owner: "carol", policy: HIDDEN });
        await verbAt(r, "a/b:v", [[...step]], {
          runs: true,
          ...(http ? { decl: { httpVerb: HTTP.httpVerb } } : {}),
        });
        let ran = 0;
        r.use(async (o, c) => {
          ran++;
          const out = await player()(o, c);
          if (http) status(c, 200);
          return out;
        });
        const res = await run(r, "a/b:v", "bob");
        assert.equal(ran, 1, "the verb ran (the intercept fired)");
        return [res.status, res.out];
      };
      const free = await one(false);
      assert.deepEqual(free, [200, { codes: ["quota"] }]);
      assert.deepEqual(await one(true), free);
    });
  }

  for (const http of [false, true]) {
    it(`a composed ${http ? "HTTP " : ""}child`, async () => {
      const at = http ? "/hid/x" : "/a/b";
      const one = async (hidden: boolean) => {
        const r = objectRig({
          objectBinding: "strict",
          ownerQuota: { objects: 0 },
          ...(http ? { http: true as const } : {}),
        });
        await seed(r.inner, "/a", { owner: "alice", policy: OPEN });
        await seed(r.inner, "/p", { owner: "alice", policy: OPEN });
        if (hidden) await seed(r.inner, at, { owner: "alice", policy: HIDDEN });
        let got = "unset";
        r.use(async (o, c) => {
          if (c.source !== "child") {
            await composeFrom(c, "a/b:w");
            return "parent";
          }
          got = await code(() =>
            http ? o.setAt?.("hid/x", "v", text("1")) : o.set?.("v", text("1")),
          );
          if (http) status(c, 200);
          return "child";
        });
        await putPublic(r, "a:w", { src: "child", ...(http ? { query: "http=true" } : {}) });
        await putPublic(r, "p:v", { src: "parent", query: calls("a/b:w") });
        const res = await run(r, "p:v", "bob");
        return [got, res.status, res.out];
      };
      const free = await one(false);
      assert.deepEqual(free, ["quota", 200, "parent"]);
      assert.deepEqual(await one(true), free);
    });
  }
});

describe("the quota refusal at the call is the write's own error", () => {
  for (const [store, objects] of STORES) {
    for (const f of FORMS) {
      it(`${f.name}, ${store}: the code and detail, and nothing is buffered`, async () => {
        let got: unknown;
        let readBack: unknown = "unset";
        const { answer, stored } = await world({
          http: f.http,
          opts: { ownerQuota: { objects: 0 }, objects },
          paths: [f.path],
          steps: async (o) => {
            got = await refusal(() => f.write(o));
            readBack = await f.read(o);
            return "carried on";
          },
        });
        assert.deepEqual(got, { code: "quota", message: OBJECTS.detail });
        assert.equal(readBack, undefined);
        assert.deepEqual([answer.status, answer.body], [200, '"carried on"']);
        assert.equal(stored[f.path], undefined);
      });
    }
  }

  it("uncaught, the body names every crossed dimension and nothing is committed", async () => {
    let after = false;
    const { answer, stored } = await world({
      http: true,
      opts: { ownerQuota: { objects: 1, objectBytes: 10 } },
      paths: ["/n", "/m"],
      steps: async (o) => {
        await o.setAt?.("n", "v", text("1"));
        await o.setAt?.("m", "v", text("1"));
        after = true;
      },
    });
    assert.equal(after, false, "the verb did not get past the write");
    assert.equal(answer.status, 429, answer.body);
    const body = JSON.parse(answer.body);
    const both = quotaBody(["objects", "objectBytes"]);
    assert.deepEqual([body.detail, body.errors], [both.detail, both.errors]);
    assert.deepEqual(stored, { "/n": undefined, "/m": undefined });
  });

  it("uses none of the frame's paths or bytes, and the other writes commit", async () => {
    for (const [maxObjectBytes, count, len] of [
      [undefined, 64, 1],
      // Two writes of 60 characters fill the 186 bytes a frame may hold.
      [186, 2, 60],
    ] as const) {
      const made = Array.from({ length: count }, (_, i) => `/s/p${i}`);
      const seen: string[] = [];
      const { answer, stored } = await world({
        http: true,
        opts: { ownerQuota: { objects: 0 }, ...(maxObjectBytes ? { maxObjectBytes } : {}) },
        plant: async (r) => {
          for (const p of made) await carols(p)(r);
        },
        paths: ["/n", ...made],
        steps: async (o) => {
          seen.push(await code(() => o.setAt?.("n", "v", text("x".repeat(len)))));
          for (const p of made) {
            seen.push(await code(() => o.setAt?.(p.slice(1), "v", text("x".repeat(len)))));
          }
        },
      });
      assert.deepEqual(seen, ["quota", ...made.map(() => "ok")]);
      assert.equal(answer.status, 200, answer.body);
      assert.equal(stored["/n"], undefined);
      for (const p of made) assert.deepEqual(stored[p], { n: 1, v: "x".repeat(len) });
    }
  });

  it("adds nothing to the frame's own figure", async () => {
    const seen: string[] = [];
    const { answer } = await world({
      http: true,
      // Two objects of 9 bytes fit.
      opts: { ownerQuota: { objectBytes: 18 } },
      steps: async (o) => {
        seen.push(await code(() => o.setAt?.("big", "v", text("x".repeat(40)))));
        for (const p of ["n", "m"]) seen.push(await code(() => o.setAt?.(p, "v", text("1"))));
      },
    });
    assert.deepEqual(seen, ["quota", "ok", "ok"]);
    assert.equal(answer.status, 200, answer.body);
  });

  it("applies where the ancestor guard is off", async () => {
    let got = "unset";
    await world({
      http: true,
      opts: { objectBinding: "implicit", ownerQuota: { objects: 0 } },
      steps: async (o) => {
        got = await code(() => o.setAt?.("z", "v", text("1")));
      },
    });
    assert.equal(got, "quota");
  });
});

describe("what follows from deciding at the call", () => {
  const play = async (
    opts: Opts,
    calls: ((o: Obj) => unknown)[],
    paths: string[],
    plant?: (r: Rig) => unknown,
  ) => {
    const seen: string[] = [];
    const out = await world({
      http: true,
      opts,
      paths,
      ...(plant ? { plant } : {}),
      steps: async (o) => {
        for (const c of calls) seen.push(await code(() => c(o)));
      },
    });
    return { seen, status: out.answer.status, stored: out.stored };
  };
  const make = (o: Obj) => o.setAt?.("n", "v", text("1"));

  it("a larger value is refused though a smaller one written after it would have fitted", async () => {
    const big = (o: Obj) => o.setAt?.("n", "v", text("x".repeat(20)));
    const out = await play({ ownerQuota: { objectBytes: 9 } }, [big, make], ["/n"]);
    assert.deepEqual(out, { seen: ["quota", "ok"], status: 200, stored: { "/n": { v: "1" } } });
  });

  it("a create is refused though a later delete of the bound object would free the room", async () => {
    const del = (o: Obj) => o.delete?.();
    const out = await play(
      { ownerQuota: { objects: 1 } },
      [make, del],
      ["/n", "/a/b"],
      bobs("/a/b"),
    );
    assert.deepEqual(out, {
      seen: ["quota", "ok"],
      status: 200,
      stored: { "/n": undefined, "/a/b": undefined },
    });
  });

  for (const [name, at, del] of [
    ["the bound object", "/a/b", (o: Obj) => o.delete?.()],
    ["another path", "/own/x", (o: Obj) => o.deleteAt?.("own/x")],
  ] as const) {
    it(`deleting ${name} first makes the room`, async () => {
      const out = await play({ ownerQuota: { objects: 1 } }, [del, make], ["/n", at], bobs(at));
      assert.deepEqual(out, {
        seen: ["ok", "ok"],
        status: 200,
        stored: { "/n": { v: "1" }, [at]: undefined },
      });
    });
  }

  it("a held write to a stored object is checked at the commit only", async () => {
    const log: string[] = [];
    let atCall = -1;
    const grow = (o: Obj) => o.setAt?.("own/x", "v", text("123456789"));
    const out = await play(
      { ownerQuota: { objects: 9, objectBytes: 9 }, objects: spy(log) },
      [grow, () => (atCall = usageReads(log))],
      [],
      bobs("/own/x"),
    );
    assert.deepEqual([out.seen[0], atCall, out.status], ["ok", 0, 429]);
  });

  for (const [name, ownerQuota, calls] of [
    ["a held removal", { objects: 0 }, [(o: Obj) => o.removeAt?.("own/x", "v")]],
    ["a create where no object cap is set", { verbs: 50 }, [make]],
  ] as const) {
    it(`${name} reads no usage`, async () => {
      const log: string[] = [];
      const out = await play({ ownerQuota, objects: spy(log) }, [...calls], [], bobs("/own/x"));
      assert.deepEqual([out.seen, out.status, usageReads(log)], [["ok"], 200, 0]);
    });
  }
});

describe("the commit still refuses when another request takes the room after the call", () => {
  for (const [name, path, http, write] of [
    ["a bound set", "/a/b", false, (o: Obj) => o.set?.("v", text("1"))],
    ["an HTTP setAt", "/n", true, (o: Obj) => o.setAt?.("n", "v", text("1"))],
  ] as const) {
    it(`${name}: 429, and earlier commits stay`, async () => {
      let r: Rig | undefined;
      let got = "unset";
      const { answer, stored } = await world({
        http,
        opts: { ownerQuota: { objects: 2 } },
        plant: (x) => {
          r = x;
        },
        paths: ["/first", path],
        steps: async (o) => {
          await o.setAt?.("first", "v", text("1"));
          got = await code(() => write(o));
          await bobs("/elsewhere")(r as Rig);
          return "secret-output";
        },
      });
      assert.equal(got, "ok");
      assert.equal(answer.status, 429, answer.body);
      assert.ok(!answer.body.includes("secret-output"));
      assert.deepEqual(stored, { "/first": { v: "1" }, [path]: undefined });
    });
  }
});

describe("one usage reading serves the early checks of a frame", () => {
  // Runs `steps` with a store spy; `reads()` is the usage reads so far.
  async function counted(
    opts: Opts,
    http: boolean,
    steps: (o: Obj, reads: () => number, r: Rig) => unknown,
    o: { wrap?: Wrap; plant?: (r: Rig) => unknown } = {},
  ) {
    const log: string[] = [];
    let r: Rig | undefined;
    const out = await world({
      http,
      opts: { ...opts, objects: spy(log, o.wrap) },
      plant: async (x) => {
        r = x;
        await carols("/s")(x);
        await carols("/t")(x);
        await o.plant?.(x);
      },
      steps: (obj) => steps(obj, () => usageReads(log), r as Rig),
    });
    return { status: out.answer.status, body: out.answer.body, reads: usageReads(log) };
  }
  const roomy = { ownerQuota: { objects: 50 } };
  const make = (p: string) => (o: Obj) => o.setAt?.(p, "v", text("1"));

  for (const [store, wrap] of STORES) {
    it(`ten held creates make one early reading, and the commit reads fresh (${store})`, async () => {
      let atCall = -1;
      const out = await counted(
        roomy,
        true,
        async (o, reads) => {
          for (let i = 0; i < 10; i++) await make(`n/p${i}`)(o);
          atCall = reads();
        },
        { wrap },
      );
      assert.deepEqual([out.status, atCall, out.reads], [200, 1, 11]);
    });
  }

  it("two sets of a new bound object make one early reading", async () => {
    let atCall = -1;
    const out = await counted(roomy, false, async (o, reads) => {
      await o.set?.("v", text("1"));
      await o.set?.("w", text("1"));
      atCall = reads();
    });
    assert.deepEqual([out.status, atCall], [200, 1]);
  });

  it("a kept reading only admits: before a refusal usage is read again, and that decides", async () => {
    const seen: string[] = [];
    const at: number[] = [];
    await counted(
      { ownerQuota: { objects: 2 } },
      true,
      async (o, reads, r) => {
        seen.push(await code(() => make("k")(o)));
        at.push(reads());
        // Another request frees the object the first reading counted.
        const old = await r.inner.getObject("/elsewhere");
        await r.inner.deleteObject?.("/elsewhere", old?.version as string);
        for (const p of ["b", "c", "d"]) {
          seen.push(await code(() => make(p)(o)));
          at.push(reads());
        }
      },
      { plant: bobs("/elsewhere") },
    );
    assert.deepEqual(seen, ["ok", "ok", "quota", "quota"]);
    assert.deepEqual(at, [1, 2, 3, 4]);
  });

  for (const [name, between] of [
    ["setAt", (o: Obj) => o.setAt?.("s", "v", text("1"))],
    ["setAtIf", (o: Obj) => o.setAtIf?.("s", "v", text("1"), undefined)],
    ["delete", (o: Obj) => o.deleteAt?.("s")],
  ] as const) {
    it(`a direct ${name} in between forces a new reading, which is then kept`, async () => {
      const at: number[] = [];
      const out = await counted(roomy, false, async (o, reads) => {
        await o.set?.("v", text("1"));
        at.push(reads());
        await between(o);
        for (const n of ["w", "x"]) {
          await o.set?.(n, text("1"));
          at.push(reads());
        }
      });
      assert.equal(out.status, 200, out.body);
      assert.deepEqual(at, [1, 2, 2]);
    });
  }

  it("a direct create reads fresh, whatever reading the frame keeps", async () => {
    const at: number[] = [];
    await counted(roomy, false, async (o, reads) => {
      await o.set?.("v", text("1"));
      for (const p of ["n", "m"]) {
        await make(p)(o);
        at.push(reads());
      }
    });
    assert.deepEqual(at, [2, 3]);
  });

  for (const [name, method, write] of [
    ["write", "putObject", (o: Obj) => o.setAt?.("s", "v", text("1"))],
    ["delete", "deleteObject", (o: Obj) => o.deleteAt?.("s")],
  ] as const) {
    it(`a direct ${name} still in flight forces a new reading, and so does one read meanwhile`, async () => {
      let release = () => {};
      let entered = () => {};
      const open = new Promise<void>((res) => (release = res));
      const inside = new Promise<void>((res) => (entered = res));
      const wrap: Wrap = (i) => {
        const s = slow(i);
        const real = s[method] as (...a: unknown[]) => Promise<unknown>;
        return {
          ...s,
          [method]: async (...a: unknown[]) => {
            if (a[0] === "/s") {
              entered();
              await open;
            }
            return real(...a);
          },
        };
      };
      const at: number[] = [];
      let fired = false;
      const out = await counted(
        roomy,
        false,
        async (o, reads) => {
          const set = async (n: string) => {
            await o.set?.(n, text("1"));
            at.push(reads());
          };
          await set("v");
          const pending = write(o);
          await inside;
          fired = true;
          await set("w");
          release();
          await pending;
          await set("x");
          await set("y");
        },
        { wrap },
      );
      assert.ok(fired, "the direct call was held back");
      assert.equal(out.status, 200, out.body);
      assert.deepEqual(at, [1, 2, 3, 3]);
    });
  }

  it("a composed child's direct write in between forces a new reading", async () => {
    const log: string[] = [];
    const r = objectRig({
      objectBinding: "strict",
      ...roomy,
      objects: spy(log),
    });
    for (const p of ["/a", "/p", "/s"]) await seed(r.inner, p, { owner: "alice", policy: OPEN });
    const at: number[] = [];
    let child = 0;
    r.use(async (o, c) => {
      if (c.source === "child") {
        child++;
        await o.setAt?.("s", "v", text("1"));
        return "child";
      }
      const create = async (n: string) => {
        await o.set?.(n, text("1"));
        at.push(usageReads(log));
      };
      await create("v");
      await composeFrom(c, "p:w");
      await create("w");
      return "parent";
    });
    await putPublic(r, "p:w", { src: "child" });
    await put(r, "a:v", { src: "parent", query: calls("p:w") });
    const res = await run(r, "a/b:v");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.equal(child, 1, "the child ran (the intercept fired)");
    assert.deepEqual(at, [1, 2]);
  });

  // A native handler reaches the store through the host's own handle, which the core does not see.
  async function native(
    kind: "action" | "function",
    steps: (o: Obj, compose: () => Promise<unknown>, reads: () => number) => unknown,
    handler: (store: ObjectStore) => Promise<void>,
    objects = 1,
  ) {
    const log: string[] = [];
    let ran = 0;
    let host: ObjectStore | undefined;
    const r = objectRig({
      objectBinding: "strict",
      ownerQuota: { objects },
      objects: spy(log),
      nativeVerbs: [
        {
          route: "n:go",
          kind,
          owner: "alice",
          policy: { execute: ["public"] },
          handler: async () => {
            ran++;
            await handler(host as ObjectStore);
            return new Uint8Array();
          },
        },
      ],
    });
    host = r.inner;
    await seed(r.inner, "/a", { owner: "alice", policy: OPEN });
    r.use(async (o, c) => {
      await steps(
        o,
        () => composeFrom(c, "n:go"),
        () => usageReads(log),
      );
      return "parent";
    });
    await putPublic(r, "a:v", { src: "parent", query: calls("n:go") });
    const res = await run(r, "a/b:v", "bob");
    assert.equal(ran, 1, `the native handler ran (the intercept fired): ${JSON.stringify(res)}`);
    return res;
  }
  const stores = async (s: ObjectStore) => {
    assert.ok(await s.putObject?.("/elsewhere", { owner: "bob", members: {} }, null));
  };

  it("a composed native action that stores an object forces a new reading", async () => {
    const seen: string[] = [];
    const at: number[] = [];
    await native(
      "action",
      async (o, compose, reads) => {
        seen.push(await code(() => o.set?.("v", text("1"))));
        at.push(reads());
        await compose();
        seen.push(await code(() => o.set?.("w", text("1"))));
        at.push(reads());
      },
      stores,
    );
    assert.deepEqual(seen, ["ok", "quota"]);
    assert.deepEqual(at, [1, 2]);
  });

  it("a composed native action counts until it has settled, and no longer", async () => {
    const at: number[] = [];
    const res = await native(
      "action",
      async (o, compose, reads) => {
        await o.set?.("v", text("1"));
        at.push(reads());
        await compose();
        for (const n of ["w", "x"]) {
          await o.set?.(n, text("1"));
          at.push(reads());
        }
      },
      stores,
      9,
    );
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.deepEqual(at, [1, 2, 2]);
  });

  // The root's own call is not a write beside its held creates, so the reading serves both.
  it("a native action that is the root does not count", async () => {
    const log: string[] = [];
    let atCall = -1;
    const r = objectRig({
      objectBinding: "strict",
      ...roomy,
      objects: spy(log),
      nativeVerbs: [
        {
          route: "a/{id}:go",
          kind: "action",
          owner: "alice",
          policy: { execute: ["public"] },
          handler: async (c: Ctx) => {
            await c.objects.set("v", "1");
            await c.objects.set("w", "1");
            atCall = usageReads(log);
            return new Uint8Array();
          },
        },
      ],
    });
    await seed(r.inner, "/a", { owner: "alice", policy: OPEN });
    const res = await run(r, "a/b:go", "bob");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.equal(atCall, 1);
  });

  it("so does one still in flight as the reading begins", async () => {
    let release = () => {};
    let entered = () => {};
    const open = new Promise<void>((res) => (release = res));
    const inside = new Promise<void>((res) => (entered = res));
    const seen: string[] = [];
    const at: number[] = [];
    await native(
      "action",
      async (o, compose, reads) => {
        const child = compose();
        await inside;
        seen.push(await code(() => o.set?.("v", text("1"))));
        at.push(reads());
        release();
        await child;
        seen.push(await code(() => o.set?.("w", text("1"))));
        at.push(reads());
      },
      async (s) => {
        entered();
        await open;
        await stores(s);
      },
    );
    assert.deepEqual(seen, ["ok", "quota"]);
    assert.deepEqual(at, [1, 2]);
  });

  it("a composed function, which writes nothing, keeps the reading", async () => {
    const at: number[] = [];
    const res = await native(
      "function",
      async (o, compose, reads) => {
        await o.set?.("v", text("1"));
        at.push(reads());
        await compose();
        await o.set?.("w", text("1"));
        at.push(reads());
      },
      async () => {},
    );
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.deepEqual(at, [1, 1]);
  });

  it("a failed reading is not kept", async () => {
    let failed = false;
    const wrap: Wrap = (i) => ({
      ...i,
      usage: (...a) => {
        if (failed) return (i.usage as NonNullable<ObjectStore["usage"]>)(...a);
        failed = true;
        throw new Error("store down");
      },
    });
    const seen: string[] = [];
    let atCall = -1;
    await counted(
      roomy,
      true,
      async (o, reads) => {
        for (const p of ["k", "l", "m"]) seen.push(await code(() => make(p)(o)));
        atCall = reads();
      },
      { wrap },
    );
    assert.deepEqual(seen, ["unavailable", "ok", "ok"]);
    // The failed reading stops before the spy, so this counts the second call's, which the third reuses.
    assert.equal(atCall, 1);
  });

  for (const f of FORMS) {
    for (const [name, objects] of [
      ["with room", 9],
      ["with the room taken", 1],
    ] as const) {
      it(`${f.name} ${name} makes the same store calls at a free path and a hidden object`, async () => {
        const one = async (hidden: boolean) => {
          const log: string[] = [];
          const got: string[] = [];
          let made: string[] = [];
          await world({
            http: f.http,
            opts: { ownerQuota: { objects }, objects: spy(log) },
            plant: async (r) => {
              if (hidden) await seed(r.inner, f.path, { owner: "alice", policy: HIDDEN });
            },
            steps: async (o) => {
              log.length = 0;
              if (f.http) await o.setAt?.("new/a", "v", text("1"));
              got.push(await code(() => f.write(o)));
              made = [...log];
            },
          });
          return { got: got[0], made };
        };
        const free = await one(false);
        const hidden = await one(true);
        const refused = objects === 1 && f.http;
        assert.equal(free.got, refused ? "quota" : "ok");
        assert.equal(hidden.got, refused ? "quota" : "not-found");
        assert.ok(usageReads(free.made) > 0, "usage was read at the call (the intercept fired)");
        assert.deepEqual(hidden.made, free.made);
      });
    }
  }
});

// The usage read of one held write is held back while another call of the frame runs.
describe("calls that overlap a held write's usage read", () => {
  function gate() {
    let armed = false;
    let fired = false;
    let release = () => {};
    let entered = () => {};
    const open = new Promise<void>((res) => (release = res));
    const inside = new Promise<void>((res) => (entered = res));
    const objects: Wrap = (i) => {
      const s = slow(i);
      const usage = s.usage as NonNullable<ObjectStore["usage"]>;
      return {
        ...s,
        usage: async (...a) => {
          if (armed) {
            armed = false;
            fired = true;
            entered();
            await open;
          }
          return usage(...a);
        },
      };
    };
    const race = async (first: () => unknown, other: () => unknown) => {
      armed = true;
      const a = refusal(first);
      await Promise.race([inside, a]);
      armed = false;
      const b = refusal(other);
      await Promise.race([b, new Promise((res) => setTimeout(res, 100))]);
      release();
      return [(await a).code, (await b).code];
    };
    // `meanwhile` completes while the usage read of `first` is held back; then the read is let go.
    const hold = async (first: () => unknown, meanwhile: () => unknown) => {
      armed = true;
      const a = refusal(first);
      await Promise.race([inside, a]);
      armed = false;
      const b = await refusal(meanwhile);
      release();
      return [await a, b];
    };
    return { objects, race, hold, fired: () => fired };
  }
  const one = (codes: unknown[], refused: string) =>
    assert.deepEqual([...codes].sort(), [refused, "ok"].sort());
  const make = (p: string) => (o: Obj) => o.setAt?.(p, "v", text("1"));

  for (const [what, ownerQuota] of [
    ["count", { objects: 1 }],
    ["bytes", { objectBytes: 17 }],
  ] as const) {
    it(`two creates that fit the ${what} only one at a time are not both held`, async () => {
      const g = gate();
      let codes: unknown[] = [];
      const { answer, stored } = await world({
        http: true,
        opts: { ownerQuota, objects: g.objects },
        paths: ["/n", "/m"],
        steps: async (o) => {
          codes = await g.race(
            () => make("n")(o),
            () => make("m")(o),
          );
        },
      });
      assert.ok(g.fired(), "the usage read was held back at the call");
      one(codes, "quota");
      assert.equal(answer.status, 200, answer.body);
      assert.equal(Object.values(stored).filter(Boolean).length, 1);
    });
  }

  it("two creates in flight under a kept reading are not both held where one fits", async () => {
    let codes: string[] = [];
    const { answer } = await world({
      http: true,
      opts: { ownerQuota: { objects: 2 }, objects: slow },
      steps: async (o) => {
        await make("k")(o);
        codes = await Promise.all(["n", "m"].map((p) => code(() => make(p)(o))));
      },
    });
    one(codes, "quota");
    assert.equal(answer.status, 200, answer.body);
  });

  it("a delete of the bound object meanwhile: its path is not held again", async () => {
    const g = gate();
    let got: { code: string }[] = [];
    let readBack: unknown = "unset";
    const { answer, stored } = await world({
      http: false,
      opts: { ownerQuota: { objects: 9 }, objects: g.objects },
      plant: carols("/s"),
      paths: ["/a/b"],
      steps: async (o) => {
        await o.set?.("v", text("1"));
        // A direct write, so the next held write reads usage again.
        await make("s")(o);
        got = await g.hold(
          () => o.set?.("w", text("1")),
          () => o.delete?.(),
        );
        readBack = await o.get?.("w");
      },
    });
    assert.ok(g.fired(), "the usage read was held back at the call");
    assert.deepEqual(
      got.map((x) => x.code),
      ["conflict", "ok"],
    );
    assert.equal(readBack, undefined);
    assert.equal(answer.status, 200, answer.body);
    assert.equal(stored["/a/b"], undefined);
  });

  it("a reading counts from when it began, not from when it answered", async () => {
    const g = gate();
    const log: string[] = [];
    const at: number[] = [];
    let got: { code: string }[] = [];
    const { answer } = await world({
      http: false,
      opts: { ownerQuota: { objects: 9 }, objects: spy(log, g.objects) },
      plant: carols("/s"),
      steps: async (o) => {
        const set = async (n: string) => {
          await o.set?.(n, text("1"));
          at.push(usageReads(log));
        };
        got = await g.hold(
          () => o.set?.("v", text("1")),
          () => make("s")(o),
        );
        at.push(usageReads(log));
        await set("w");
        await set("x");
      },
    });
    assert.ok(g.fired(), "the usage read was held back at the call");
    assert.deepEqual(
      got.map((x) => x.code),
      ["ok", "ok"],
    );
    assert.equal(answer.status, 200, answer.body);
    assert.deepEqual(at, [1, 2, 2]);
  });

  // A refusal by a property's write acl ends the frame.
  const LOCKED = [{ pattern: "s", name: "locked", acl: { write: ["sub:alice"] } }];
  for (const [name, http, write, read] of [
    ["a bound set", false, BOUND.write, BOUND.read],
    ["an HTTP setAt", true, SET_AT.write, SET_AT.read],
  ] as const) {
    it(`${name}: a frame that ends during the usage read holds nothing afterwards`, async () => {
      const g = gate();
      let got: { code: string }[] = [];
      let readBack: unknown = "unset";
      const { answer, stored } = await world({
        http,
        opts: { ownerQuota: { objects: 9 }, dataProperties: LOCKED, objects: g.objects },
        plant: carols("/s"),
        paths: ["/a/b", "/hid/x"],
        steps: async (o) => {
          got = await g.hold(
            () => write(o),
            () => o.setAt?.("s", "locked", text("1")),
          );
          readBack = await read(o);
        },
      });
      assert.ok(g.fired(), "the usage read was held back at the call");
      assert.deepEqual(
        got.map((x) => x.code),
        ["forbidden", "forbidden"],
      );
      assert.equal(readBack, undefined);
      assert.equal(answer.status, 403, answer.body);
      assert.deepEqual(stored, { "/a/b": undefined, "/hid/x": undefined });
    });
  }

  // Each write of 60 characters is 93 of the 186 bytes a frame may hold.
  for (const [what, maxObjectBytes, filled, value] of [
    ["bytes", 186, 1, "x".repeat(60)],
    ["paths", undefined, 63, "1"],
  ] as const) {
    const opts = {
      ownerQuota: { objects: 9 },
      ...(maxObjectBytes ? { maxObjectBytes } : {}),
    };
    const stores = Array.from({ length: filled + 1 }, (_, i) => `/s/p${i}`);
    const plant = async (r: Rig) => {
      for (const p of stores) await carols(p)(r);
    };
    const set = (p: string) => (o: Obj) => o.setAt?.(p, "v", text(value));
    // Writes of stored objects fill the budget without reading usage.
    const fill = async (o: Obj) => {
      for (let i = 0; i < filled; i++) await set(`s/p${i}`)(o);
    };

    it(`the frame's held ${what}, filled meanwhile, are not exceeded`, async () => {
      const g = gate();
      let codes: unknown[] = [];
      const { answer } = await world({
        http: true,
        opts: { ...opts, objects: g.objects },
        plant,
        steps: async (o) => {
          await fill(o);
          codes = await g.race(
            () => set("n")(o),
            () => set(`s/p${filled}`)(o),
          );
        },
      });
      assert.ok(g.fired(), "the usage read was held back at the call");
      one(codes, "object-too-large");
      assert.equal(answer.status, 200, answer.body);
    });

    it(`two creates in flight past the held ${what} answer a free path and a hidden object alike`, async () => {
      const { free, hidden } = await pair(
        SET_AT,
        { ...opts, objects: slow },
        async (o, seen) => {
          await fill(o);
          const both = [set("new/a"), set("hid/x")].map((w) => code(() => w(o)));
          seen.push(...(await Promise.all(both)));
        },
        { plant },
      );
      assert.deepEqual(free.seen, ["ok", "object-too-large"]);
      assert.deepEqual(hidden, free);
    });
  }

  for (const [what, ownerQuota] of [
    ["count", { objects: 1 }],
    ["bytes", { objectBytes: 17 }],
  ] as const) {
    it(`two creates in flight past the ${what} answer a free path and a hidden object alike`, async () => {
      const { free, hidden } = await pair(
        SET_AT,
        { ownerQuota, objects: slow },
        async (o, seen) => {
          const both = [make("new/a"), make("hid/x")].map((w) => code(() => w(o)));
          seen.push(...(await Promise.all(both)));
        },
      );
      assert.deepEqual(free.seen, ["ok", "quota"]);
      assert.deepEqual(hidden, free);
    });
  }
});

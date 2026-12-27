// ADR 0027 section 8: where the ancestor-creation guard is on, a held write that would create an object runs the guard
// at the call, on every such call, and again at the commit. A refusal at the call is that write's own error.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { NativeObjects, ObjectStore } from "../src/index.ts";
import { CLAIM_DETAIL } from "../src/objects.ts";
import { calls } from "./compose.helpers.ts";
import { seed } from "./dataPlane.helpers.ts";
import {
  counting,
  OPEN,
  type Opts,
  type Rig,
  status,
  type World,
  world,
} from "./heldGuard.helpers.ts";
import { put } from "./invoke.helpers.ts";
import { act, type Ctx, enc, nrig, post } from "./native.helpers.ts";
import { composeFrom } from "./nativeCompose.helpers.ts";
import { asyncStore, type Obj, objectRig, refusal, run, text } from "./object.helpers.ts";
import { DISCLOSE } from "./setSubject.helpers.ts";

const code = async (f: () => unknown) => (await refusal(f)).code;
// carol's object below the path, which makes creating the path a claim.
const foreign =
  (...paths: string[]) =>
  async (r: { inner: ObjectStore }) => {
    for (const p of paths) await seed(r.inner, `${p}/kid`, { owner: "carol", policy: OPEN });
  };
const STORES = [
  ["a sync store", (i: ObjectStore) => i],
  ["an async store", asyncStore],
] as const;

describe("a held write gives a hidden object the answer a free path gets (#971)", () => {
  // /hid/x/kid is carol's, and anyone may delete it.
  const kid = foreign("/hid/x");
  const rows = [
    {
      name: "a create past the quota, then /hid/x above another owner's object",
      opts: { ownerQuota: { objects: 0 } },
      plant: kid,
      first: (o: Obj) => o.setAt?.("new", "v", text("1")),
      free: ["ok", "ancestor-claim"],
      hidden: ["ok", "ancestor-claim"],
      uncaught: [409, "ancestor-claim"],
    },
    {
      name: "a create above another owner's object, then /hid/x",
      opts: {},
      plant: foreign("/q"),
      first: (o: Obj) => o.setAt?.("q", "v", text("1")),
      // The second calls differ by design: a free path takes the write, a hidden object is not-found.
      free: ["ancestor-claim", "ok"],
      hidden: ["ancestor-claim", "not-found"],
      uncaught: [409, "ancestor-claim"],
    },
    {
      name: "a delete of the object below /hid/x, then /hid/x",
      opts: {},
      plant: kid,
      first: (o: Obj) => o.deleteAt?.("hid/x/kid"),
      free: ["ok", "ancestor-claim"],
      hidden: ["ok", "ancestor-claim"],
      uncaught: [409, "ancestor-claim"],
    },
  ] as const;
  const paths = ["/new", "/q", "/q/kid", "/hid/x/kid"];

  for (const row of rows) {
    const both = async (caught: boolean) => {
      const one = async (hidden: boolean) => {
        const seen: string[] = [];
        const out = await world({
          http: true,
          hidden,
          opts: row.opts,
          plant: row.plant,
          paths,
          steps: async (o) => {
            for (const f of [row.first, (x: Obj) => x.setAt?.("hid/x", "v", text("1"))]) {
              if (caught) seen.push(await code(() => f(o)));
              else {
                await f(o);
                seen.push("ok");
              }
            }
            return seen;
          },
        });
        return { seen, answer: out.answer, stored: out.stored };
      };
      return { free: await one(false), hidden: await one(true) };
    };

    it(`caught: ${row.name}`, async () => {
      const { free, hidden } = await both(true);
      assert.deepEqual(free.seen, row.free);
      assert.deepEqual(hidden.seen, row.hidden);
      assert.deepEqual(hidden.stored, free.stored);
      // Where the codes are the same, so is all the caller sees.
      if (row.free[1] === row.hidden[1]) assert.deepEqual(hidden.answer, free.answer);
    });

    it(`uncaught: ${row.name}`, async () => {
      const { free, hidden } = await both(false);
      assert.equal(free.answer.status, row.uncaught[0], free.answer.body);
      assert.equal(JSON.parse(free.answer.body).restact_code, row.uncaught[1]);
      assert.deepEqual(hidden, free);
    });
  }

  it("in two calls, the delete then the create above it works at a free path", async () => {
    const r = objectRig({ objectBinding: "strict", http: true });
    await seed(r.inner, "/a", { owner: "alice", policy: OPEN });
    await seed(r.inner, "/z/kid", { owner: "carol", policy: OPEN });
    r.use(async (o, c) => {
      const out =
        c.source === "del"
          ? await code(() => o.deleteAt?.("z/kid"))
          : await code(() => o.setAt?.("z", "v", text("1")));
      status(c, 200);
      return out;
    });
    await put(r, "a:drop", { src: "del", query: "http=true" });
    await put(r, "a:make", { src: "set", query: "http=true" });
    assert.equal((await run(r, "a/b:drop")).out, "ok");
    assert.equal((await run(r, "a/b:make")).out, "ok");
    assert.ok(await r.inner.getObject("/z"));
  });
});

type Held = {
  name: string;
  path: string;
  http: boolean;
  write: (o: Obj) => unknown;
  read: (o: Obj) => unknown;
};
const FORMS: Held[] = [
  {
    name: "a bound set",
    path: "/a/b",
    http: false,
    write: (o) => o.set?.("v", text("1")),
    read: (o) => o.get?.("v"),
  },
  {
    name: "a bound setSubject",
    path: "/a/b",
    http: false,
    write: (o) => o.setSubject?.("v"),
    read: (o) => o.get?.("v"),
  },
  {
    name: "a bound set in an HTTP frame",
    path: "/a/b",
    http: true,
    write: (o) => o.set?.("v", text("1")),
    read: (o) => o.get?.("v"),
  },
  {
    name: "an HTTP setAt",
    path: "/z",
    http: true,
    write: (o) => o.setAt?.("z", "v", text("1")),
    read: (o) => o.getAt?.("z", "v"),
  },
  {
    name: "an HTTP setSubjectAt",
    path: "/z",
    http: true,
    write: (o) => o.setSubjectAt?.("z", "v"),
    read: (o) => o.getAt?.("z", "v"),
  },
];
// Real subjects disclosed, so a setSubject needs no consent here.
const identity = { identity: DISCLOSE } as Opts;

describe("the refusal is at the call, as the write's own error", () => {
  for (const [store, objects] of STORES) {
    for (const f of FORMS) {
      it(`${f.name}, ${store}: caught, nothing is buffered and the frame succeeds`, async () => {
        let got: { code: string; message: string } | undefined;
        let readBack: unknown = "unset";
        const { answer, stored } = await world({
          http: f.http,
          opts: { ...identity, objects },
          plant: foreign(f.path),
          paths: [f.path],
          steps: async (o) => {
            got = await refusal(() => f.write(o));
            readBack = await f.read(o);
            return "carried on";
          },
        });
        assert.deepEqual(got, { code: "ancestor-claim", message: CLAIM_DETAIL });
        assert.equal(readBack, undefined);
        assert.deepEqual([answer.status, answer.body], [200, '"carried on"']);
        assert.equal(stored[f.path], undefined);
      });
    }
  }

  // The child's write is refused inside the child, which catches it; its frame commits nothing and succeeds.
  for (const http of [false, true]) {
    it(`a composed ${http ? "HTTP " : ""}child gets it at its own call`, async () => {
      const r = objectRig({ objectBinding: "strict", ...(http ? { http: true as const } : {}) });
      await seed(r.inner, "/a", { owner: "alice", policy: OPEN });
      await seed(r.inner, "/p", { owner: "alice", policy: OPEN });
      await foreign("/z")(r);
      // Outside an HTTP frame a child holds only its bound object's writes.
      if (!http) await foreign("/a/b")(r);
      let got = "unset";
      r.use(async (o, c) => {
        if (c.source !== "child") {
          await composeFrom(c, "a/b:w");
          return "parent";
        }
        got = await code(() => (http ? o.setAt?.("z", "v", text("1")) : o.set?.("v", text("1"))));
        if (http) status(c, 200);
        return "child";
      });
      await put(r, "a:w", { src: "child", ...(http ? { query: "http=true" } : {}) });
      await put(r, "p:v", { src: "parent", query: calls("a/b:w") });
      const res = await run(r, "p:v");
      assert.equal(got, "ancestor-claim");
      assert.deepEqual([res.status, res.out], [200, "parent"]);
    });
  }

  for (const [name, write] of [
    ["set", (o: NativeObjects) => o.set("v", 1)],
    ["setSubject", (o: NativeObjects) => (o.setSubject as (n: string) => Promise<void>)("v")],
  ] as const) {
    it(`a native verb's ${name} rejects at the call`, async () => {
      let got: unknown;
      const r = nrig(
        [
          act("a:v", async (c: Ctx) => {
            got = await write(c.objects as unknown as NativeObjects).then(
              () => "ok",
              (e: { code?: string }) => e.code,
            );
            return enc("carried on");
          }),
        ],
        { objectBinding: "strict", identity: DISCLOSE } as Parameters<typeof nrig>[1],
      );
      await seed(r.inner, "/a", { owner: "alice", policy: OPEN });
      await foreign("/a/b")(r);
      const res = await post(r, "a/b:v", { as: "bob" });
      assert.equal(got, "ancestor-claim");
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(await r.inner.getObject("/a/b"), undefined);
    });
  }

  it("uncaught, it is the frame's answer and nothing is committed", async () => {
    let after = false;
    const { answer, stored } = await world({
      http: true,
      plant: foreign("/z"),
      paths: ["/first", "/z"],
      steps: async (o) => {
        await o.setAt?.("first", "v", text("1"));
        await o.setAt?.("z", "v", text("1"));
        after = true;
      },
    });
    assert.equal(after, false, "the verb did not get past the write");
    assert.equal(answer.status, 409);
    assert.equal(JSON.parse(answer.body).detail, CLAIM_DETAIL);
    assert.deepEqual(stored, { "/first": undefined, "/z": undefined });
  });

  it("uses no path, byte or quota room, and the frame's other writes commit", async () => {
    const big = "x".repeat(60);
    for (const [opts, count] of [
      [{}, 64],
      // Two writes of 60 characters fill the 186 bytes a frame may hold.
      [{ maxObjectBytes: 186 }, 2],
      [{ ownerQuota: { objects: 1 } }, 1],
    ] as const) {
      const seen: string[] = [];
      const made = Array.from({ length: count }, (_, i) => `/n/p${i}`);
      const { answer, stored } = await world({
        http: true,
        opts,
        plant: foreign("/z", "/y"),
        paths: [...made, "/z", "/y"],
        steps: async (o) => {
          for (const p of ["z", "y"]) seen.push(await code(() => o.setAt?.(p, "v", text(big))));
          for (const p of made) seen.push(await code(() => o.setAt?.(p.slice(1), "v", text(big))));
        },
      });
      assert.deepEqual(seen, ["ancestor-claim", "ancestor-claim", ...made.map(() => "ok")]);
      assert.equal(answer.status, 200, answer.body);
      for (const p of made) assert.deepEqual(stored[p], { v: big });
      assert.deepEqual([stored["/z"], stored["/y"]], [undefined, undefined]);
    }
  });

  for (const [what, below] of [
    [
      "throws",
      () => {
        throw new Error("store down");
      },
    ],
    ["rejects", () => Promise.reject(new Error("store down"))],
    ["answers nonsense", () => "maybe"],
  ] as const) {
    it(`a guard read that ${what} is unavailable for that write alone`, async () => {
      const seen: unknown[] = [];
      const objects = (i: ObjectStore): ObjectStore => ({
        ...i,
        foreignBelow: (p, ...rest) =>
          p === "/z" ? (below() as never) : (i.foreignBelow?.(p, ...rest) as never),
      });
      const { answer, stored } = await world({
        http: true,
        opts: { objects },
        paths: ["/z", "/n"],
        steps: async (o) => {
          seen.push(await code(() => o.setAt?.("z", "v", text("1"))));
          seen.push(await o.getAt?.("z", "v"));
          seen.push(await code(() => o.setAt?.("n", "v", text("1"))));
        },
      });
      assert.deepEqual(seen, ["unavailable", undefined, "ok"]);
      assert.equal(answer.status, 200, answer.body);
      assert.deepEqual(stored, { "/z": undefined, "/n": { v: "1" } });
    });
  }

  it("every held write of a path not yet stored reads the guard, and the commit reads it again", async () => {
    const reads: string[] = [];
    const atCall: number[] = [];
    await world({
      http: true,
      opts: { objects: counting(reads) },
      steps: async (o) => {
        for (const n of ["v", "w"]) {
          await o.setAt?.("z", n, text("1"));
          atCall.push(reads.length);
        }
      },
    });
    assert.deepEqual(atCall, [1, 2]);
    assert.deepEqual(reads, ["/z", "/z", "/z"]);
  });

  it("an object appearing below refuses the next write of the path, and the commit of the first", async () => {
    const seen: string[] = [];
    let r: Rig | undefined;
    const { answer, stored } = await world({
      http: true,
      plant: (x) => {
        r = x;
      },
      paths: ["/z"],
      steps: async (o) => {
        seen.push(await code(() => o.setAt?.("z", "v", text("1"))));
        await foreign("/z")(r as Rig);
        seen.push(await code(() => o.setAt?.("z", "w", text("1"))));
      },
    });
    assert.deepEqual(seen, ["ok", "ancestor-claim"]);
    assert.equal(JSON.parse(answer.body).restact_code, "ancestor-claim");
    assert.equal(stored["/z"], undefined);
  });
});

describe("the order at the call", () => {
  // Each case is refused at a free path with another owner's object below; a refusal before the guard reads nothing.
  const cases: {
    name: string;
    opts: Opts;
    steps: (o: Obj) => unknown;
    want: string;
    plant?: World["plant"];
  }[] = [
    {
      name: "a value past the object size",
      opts: { maxObjectBytes: 64 },
      steps: (o) => o.setAt?.("z", "v", text("x".repeat(100))),
      want: "object-too-large",
    },
    {
      name: "a write past the frame's bytes",
      opts: { maxObjectBytes: 100 },
      steps: async (o) => {
        await o.setAt?.("h", "v", text("x".repeat(60)));
        return o.setAt?.("z", "v", text("x".repeat(10)));
      },
      want: "object-too-large",
    },
    {
      name: "a 65th path",
      opts: {},
      steps: async (o) => {
        for (let i = 0; i < 64; i++) await o.setAt?.(`h/p${i}`, "v", text("1"));
        return o.setAt?.("z", "v", text("1"));
      },
      want: "object-too-large",
    },
  ];
  for (const c of cases) {
    it(`${c.name} is ${c.want} before the guard, at a free path and at a hidden object`, async () => {
      for (const hidden of [false, true]) {
        const reads: string[] = [];
        let got = "unset";
        await world({
          http: true,
          opts: { ...c.opts, objects: counting(reads) },
          plant: foreign("/hid/x"),
          hidden,
          steps: async (o) => {
            // The case's refused path is /hid/x here, so that a hidden object may stand there.
            const at = new Proxy(o, {
              get: (t, k: string) =>
                k === "setAt"
                  ? (p: string, ...a: unknown[]) => t.setAt?.(p === "z" ? "hid/x" : p, ...a)
                  : t[k],
            });
            got = await code(() => c.steps(at));
          },
        });
        assert.equal(got, c.want, hidden ? "hidden" : "free");
        assert.ok(!reads.includes("/hid/x"), "no guard read");
      }
    });
  }
});

describe("what runs no guard at the call", () => {
  it("a held removal", async () => {
    const reads: string[] = [];
    const atCall: number[] = [];
    await world({
      http: true,
      opts: { objects: counting(reads) },
      steps: async (o) => {
        await o.setAt?.("z", "v", text("1"));
        atCall.push(reads.length);
        await o.removeAt?.("z", "v");
        atCall.push(reads.length);
      },
    });
    assert.deepEqual(atCall, [1, 1]);
  });

  it("a held write to a stored object, whatever lies below it", async () => {
    const reads: string[] = [];
    let got = "unset";
    const { answer, stored } = await world({
      http: true,
      opts: { objects: counting(reads) },
      plant: async (r) => {
        await seed(r.inner, "/z", { owner: "carol", policy: OPEN });
        await foreign("/z")(r);
      },
      paths: ["/z"],
      steps: async (o) => {
        got = await code(() => o.setAt?.("z", "v", text("1")));
      },
    });
    assert.equal(got, "ok");
    assert.equal(answer.status, 200);
    assert.deepEqual(stored["/z"], { n: 1, v: "1" });
    assert.deepEqual(reads, []);
  });

  for (const [name, opts, want] of [
    ["implicit binding", { objectBinding: "implicit" }, "ok"],
    ["no provider", { configured: false }, "ok"],
  ] as const) {
    for (const http of [false, true]) {
      it(`with the guard off (${name}, ${http ? "HTTP" : "bound"}) there is no guard read`, async () => {
        const reads: string[] = [];
        let got = "unset";
        const { answer } = await world({
          http,
          opts: { ...opts, objects: counting(reads) },
          plant: foreign("/a/b"),
          steps: async (o) => {
            got = await code(() => o.set?.("v", text("1")));
          },
        });
        assert.equal(got, want);
        assert.equal(answer.status, 200, answer.body);
        assert.deepEqual(reads, []);
      });
    }
  }
});

describe("the commit still refuses an object that appeared below after the call", () => {
  for (const [name, path, http, write] of [
    ["a bound set", "/a/b", false, (o: Obj) => o.set?.("v", text("1"))],
    ["an HTTP setAt", "/z", true, (o: Obj) => o.setAt?.("z", "v", text("1"))],
  ] as const) {
    it(`${name}: 409, and earlier commits stay`, async () => {
      const reads: string[] = [];
      let r: Rig | undefined;
      let got = "unset";
      let atCall = 0;
      const { answer, stored } = await world({
        http,
        opts: { objects: counting(reads) },
        plant: (x) => {
          r = x;
        },
        paths: ["/first", path],
        steps: async (o) => {
          // Held in an HTTP frame, written at the call outside one.
          await o.setAt?.("first", "v", text("1"));
          reads.length = 0;
          got = await code(() => write(o));
          atCall = reads.length;
          await foreign(path)(r as Rig);
          return "secret-output";
        },
      });
      assert.equal(got, "ok");
      assert.equal(atCall, 1, "the guard was read at the call");
      assert.equal(answer.status, 409, answer.body);
      assert.equal(JSON.parse(answer.body).restact_code, "ancestor-claim");
      assert.ok(!answer.body.includes("secret-output"));
      // /first is written before the refused path, at its call or earlier in the commit.
      assert.deepEqual(stored["/first"], { v: "1" });
      assert.equal(stored[path], undefined);
    });
  }
});

// The guard read of one held write is held back while another call of the frame runs. Whichever way the two are then
// ordered, the outcome is one a sequential order could give.
describe("calls that overlap a held write's guard read", () => {
  function gate(path: string) {
    let armed = false;
    let fired = false;
    let release!: () => void;
    let entered!: () => void;
    const open = new Promise<void>((res) => {
      release = res;
    });
    const inside = new Promise<void>((res) => {
      entered = res;
    });
    const objects = (i: ObjectStore): ObjectStore => {
      const s = asyncStore(i);
      return {
        ...s,
        foreignBelow: async (p, ...rest) => {
          if (armed && p === path) {
            armed = false;
            fired = true;
            entered();
            await open;
          }
          return (await s.foreignBelow?.(p, ...rest)) as "none";
        },
      };
    };
    // Starts `first`, runs `other` while its guard read is pending, then lets the read answer.
    const race = async (first: () => unknown, other: () => unknown) => {
      armed = true;
      const a = refusal(first);
      await Promise.race([inside, a]);
      armed = false;
      const b = refusal(other);
      await Promise.race([b, new Promise((res) => setTimeout(res, 100))]);
      release();
      return [(await a).code, (await b).code] as const;
    };
    return { objects, race, fired: () => fired };
  }

  for (const [name, path, http, setup, write, del] of [
    [
      "an HTTP setAt",
      "/z",
      true,
      (o: Obj) => o.setAt?.("z", "v", text("1")),
      (o: Obj) => o.setAt?.("z", "w", text("1")),
      (o: Obj) => o.deleteAt?.("z"),
    ],
    [
      "a bound set",
      "/a/b",
      false,
      (o: Obj) => o.set?.("v", text("1")),
      (o: Obj) => o.set?.("w", text("1")),
      (o: Obj) => o.delete?.(),
    ],
  ] as const) {
    it(`${name}: a path deleted meanwhile is not held again`, async () => {
      const g = gate(path);
      let codes: readonly string[] = [];
      let after: unknown = "unset";
      const { answer, stored } = await world({
        http,
        opts: { objects: g.objects },
        paths: [path],
        steps: async (o) => {
          await setup(o);
          codes = await g.race(
            () => write(o),
            () => del(o),
          );
          after = await (http ? o.getAt?.("z", "w") : o.get?.("w"));
        },
      });
      assert.ok(g.fired(), "the guard read was held back at the call");
      assert.ok(["ok", "conflict"].includes(codes[0] as string), codes[0]);
      assert.equal(codes[1], "ok");
      assert.equal(after, undefined);
      assert.equal(answer.status, 200, answer.body);
      assert.equal(stored[path], undefined);
    });

    it(`${name}: another write of the path is kept`, async () => {
      const g = gate(path);
      let codes: readonly string[] = [];
      const { answer, stored } = await world({
        http,
        opts: { objects: g.objects },
        paths: [path],
        steps: async (o) => {
          codes = await g.race(
            () => setup(o),
            () => write(o),
          );
        },
      });
      assert.ok(g.fired(), "the guard read was held back at the call");
      assert.deepEqual(codes, ["ok", "ok"]);
      assert.equal(answer.status, 200, answer.body);
      assert.deepEqual(stored[path], { v: "1", w: "1" });
    });
  }

  const big = "x".repeat(60);
  const one = (codes: readonly string[]) =>
    assert.deepEqual([...codes].sort(), ["object-too-large", "ok"]);

  it("the bound object's size holds: one of two writes that fit alone is refused", async () => {
    const g = gate("/a/b");
    let codes: readonly string[] = [];
    const { answer, stored } = await world({
      http: false,
      // {"v":"<60>"} is 68 bytes; both members are 135.
      opts: { objects: g.objects, maxObjectBytes: 100 },
      paths: ["/a/b"],
      steps: async (o) => {
        codes = await g.race(
          () => o.set?.("v", text(big)),
          () => o.set?.("w", text(big)),
        );
      },
    });
    assert.ok(g.fired(), "the guard read was held back at the call");
    one(codes);
    assert.equal(answer.status, 200, answer.body);
    assert.equal(Object.keys(stored["/a/b"] as object).length, 1);
  });

  for (const [what, opts, filled, value] of [
    // Each write of 60 characters is 93 of the 186 bytes.
    ["bytes", { maxObjectBytes: 186 }, 1, big],
    ["paths", {}, 63, "1"],
  ] as const) {
    it(`the frame's held ${what} are not exceeded`, async () => {
      const g = gate("/n");
      let codes: readonly string[] = [];
      const { answer, stored } = await world({
        http: true,
        opts: { ...opts, objects: g.objects },
        paths: ["/n", "/m"],
        steps: async (o) => {
          for (let i = 0; i < filled; i++) await o.setAt?.(`h/p${i}`, "v", text(value));
          codes = await g.race(
            () => o.setAt?.("n", "v", text(value)),
            () => o.setAt?.("m", "v", text(value)),
          );
        },
      });
      assert.ok(g.fired(), "the guard read was held back at the call");
      one(codes);
      assert.equal(answer.status, 200, answer.body);
      assert.equal(Object.values(stored).filter(Boolean).length, 1);
    });
  }
});

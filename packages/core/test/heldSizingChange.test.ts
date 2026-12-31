// Held-write sizing when the store, the quota or the caller's view changes under a frame (ADR 0013 sections 6 and 7,
// ADR 0033 section 8).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Json, ObjectStore, Stored } from "../src/index.ts";
import { clock, MS } from "./deadline.helpers.ts";
import { HIDDEN, HTTP, status } from "./heldGuard.helpers.ts";
import {
  bytes,
  frame,
  type Members,
  noAccess,
  type Opts,
  ok,
  STORES,
  set,
  setAt,
} from "./heldSizing.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import {
  asyncStore,
  type Obj,
  objectRig,
  refusal,
  rewrite,
  run,
  seed,
  text,
} from "./object.helpers.ts";

describe("the store changes between two held writes of a frame", () => {
  const CAP = 100;
  const pad = (n: number) => "x".repeat(n);
  for (const [what, objects] of STORES) {
    const opts: Opts = { maxObjectBytes: CAP, ...(objects ? { objects } : {}) };

    it(`another writer grows and then shrinks the object, on ${what}`, async () => {
      const got: string[] = [];
      const { res, members } = await frame(
        { opts, stored: { "/a/b": { s: "1" } } },
        async (o, r) => {
          got.push(await set(o, "v", "1"));
          await rewrite(r.inner, "/a/b", { members: { s: pad(70) } });
          got.push(await set(o, "w", pad(10)));
          await rewrite(r.inner, "/a/b", { members: {} });
          got.push(await set(o, "w", pad(75)));
        },
      );
      ok(res);
      assert.deepEqual(got, ["ok", "object-too-large", "ok"]);
      assert.deepEqual(await members(), { v: "1", w: pad(75) });
    });

    it(`the object is deleted between the writes, on ${what}`, async () => {
      const full = pad(CAP - bytes({ v: "1", w: "" }));
      const got: string[] = [];
      const { res, members } = await frame(
        { opts, stored: { "/a/b": { s: pad(60) } } },
        async (o, r) => {
          got.push(await set(o, "v", "1"));
          const { version } = (await r.inner.getObject("/a/b")) as Stored;
          await r.inner.deleteObject?.("/a/b", version);
          got.push(await set(o, "w", `${full}x`));
          got.push(await set(o, "w", full));
        },
      );
      ok(res);
      assert.deepEqual(got, ["ok", "object-too-large", "ok"]);
      assert.deepEqual(await members(), { v: "1", w: full });
    });

    it(`the object is created between the writes, on ${what}`, async () => {
      const theirs = { s: pad(40) };
      const full = pad(CAP - bytes({ ...theirs, v: "1", w: "" }));
      const got: string[] = [];
      const { res, members } = await frame({ opts }, async (o, r) => {
        got.push(await set(o, "v", "1"));
        await seed(r.inner, "/a/b", { members: theirs });
        got.push(await set(o, "w", `${full}x`));
        got.push(await set(o, "w", full));
      });
      ok(res);
      assert.deepEqual(got, ["ok", "object-too-large", "ok"]);
      assert.deepEqual(await members(), { ...theirs, v: "1", w: full });
    });
  }

  it("a policy change that takes write away refuses the next set", async () => {
    const got: string[] = [];
    const policy = { read: ["public"], write: ["role:nobody"] };
    const { res, members } = await frame({ stored: { "/a/b": { s: "1" } } }, async (o, r) => {
      got.push(await set(o, "v", "1"));
      await rewrite(r.inner, "/a/b", { policy });
      got.push(await set(o, "w", "1"));
    });
    assert.deepEqual(got, ["ok", "forbidden"]);
    // The commit decides the held write again, and is refused too.
    assert.equal(res.status, 403);
    assert.deepEqual(await members(), { s: "1" });
  });

  it("another writer sets a final member, and the next set of it is property-final", async () => {
    const dataProperties = [{ pattern: "a/b", name: "f", final: true }];
    const got: string[] = [];
    const { res, members } = await frame(
      { opts: { dataProperties }, stored: { "/a/b": { s: "1" } } },
      async (o, r) => {
        got.push(await set(o, "v", "1"));
        await rewrite(r.inner, "/a/b", { members: { s: "1", f: "theirs" } });
        got.push(await set(o, "f", "mine"));
        got.push(await set(o, "v", "2"));
      },
    );
    assert.deepEqual(got, ["ok", "property-final", "property-final"]);
    // The refusal ends the frame, so it is the answer though the verb caught it.
    assert.equal(res.status, 409);
    assert.deepEqual(await members(), { s: "1", f: "theirs" }, "the frame's writes are dropped");
  });

  for (const [theirs, code] of [
    ["y", 200],
    ["y".repeat(40), 413],
  ] as const) {
    it(`a write after the last set is read by the commit, which answers ${code}`, async () => {
      const mine = pad(50);
      const { res, members } = await frame(
        { opts: { maxObjectBytes: CAP }, stored: { "/a/b": { s: "1" } } },
        async (o, r) => {
          await o.set?.("v", text(mine));
          await rewrite(r.inner, "/a/b", { members: { s: "1", other: theirs } });
        },
      );
      assert.equal(res.status, code, JSON.stringify(res.out));
      if (code === 413)
        assert.equal((res.out as { restact_code: string }).restact_code, "object-too-large");
      assert.deepEqual(await members(), {
        s: "1",
        other: theirs,
        ...(code === 200 ? { v: mine } : {}),
      });
    });
  }

  for (const [what, base] of [
    ["with getAccess", (i: ObjectStore) => i],
    ["without getAccess", noAccess],
  ] as const) {
    it(`sizing does not move with a live object the store changes in place, ${what}`, async () => {
      const live = new Map<string, Stored>();
      let handed = 0;
      // One object per path and version, handed out again and again.
      const objects = (i: ObjectStore): ObjectStore => ({
        ...base(i),
        getObject: (p) => {
          const now = i.getObject(p) as Stored | undefined;
          if (!now) return now;
          if (live.get(p)?.version !== now.version) live.set(p, now);
          handed++;
          return live.get(p);
        },
      });
      const full = pad(CAP - bytes({ s: "1", v: "1", w: "" }));
      const got: string[] = [];
      const { res, members } = await frame(
        { opts: { maxObjectBytes: CAP, objects }, stored: { "/a/b": { s: "1" } } },
        async (o) => {
          got.push(await set(o, "v", "1"));
          const members = (live.get("/a/b") as Stored).members;
          members.added = pad(90);
          got.push(await set(o, "w", `${full}x`));
          got.push(await set(o, "w", full));
          delete members.added;
        },
      );
      assert.ok(handed > 0, "the live object was handed out (the intercept fired)");
      ok(res);
      assert.deepEqual(got, ["ok", "object-too-large", "ok"]);
      assert.deepEqual(await members(), { s: "1", v: "1", w: full });
    });
  }
});

describe("the growth a held path adds to the quota after it is overwritten and emptied", () => {
  const rewrites = async (o: Obj, path: string) => {
    await o.setAt?.(path, "v", text("x".repeat(30)));
    await o.setAt?.(path, "w", text("é".repeat(12)));
    await o.setAt?.(path, "v", text("1"));
    await o.removeAt?.(path, "w");
    await o.setAt?.(path, "u", text("é☃"));
    await o.removeAt?.(path, "s");
    await o.setAt?.(path, "w", text(last));
  };
  // Long enough that no earlier state of the path is larger: each write at a free path meets the quota itself.
  const last = "5".repeat(60);
  const written = { v: "1", u: "é☃", w: last };
  const next = { n: "1" };
  const CASES: {
    what: string;
    path: string;
    stored: Members | undefined;
    after: Members;
    opts?: Opts;
  }[] = [
    {
      what: "a stored object of the caller's",
      path: "own/x",
      stored: { s: "old", keep: "k" },
      after: { keep: "k", ...written },
    },
    { what: "a new object", path: "new/x", stored: undefined, after: written },
  ];
  for (const c of CASES) {
    for (const short of [0, 1]) {
      it(`${c.what}: ${short ? "one byte under the cap is quota" : "the exact cap is enough"}`, async () => {
        const used = c.stored ? bytes(c.stored) : 0;
        const objectBytes = used + (bytes(c.after) - used) + bytes(next) - short;
        let got = "";
        const { res, members } = await frame(
          {
            http: true,
            opts: { ownerQuota: { objectBytes } },
            stored: c.stored ? { [`/${c.path}`]: c.stored } : {},
          },
          async (o) => {
            await rewrites(o, c.path);
            got = await setAt(o, "new/y", "n", "1");
          },
        );
        assert.equal(got, short ? "quota" : "ok");
        ok(res);
        assert.deepEqual(await members(`/${c.path}`), c.after);
        assert.deepEqual(await members("/new/y"), short ? undefined : next);
      });
    }
  }
});

describe("a path held while free, then stored hidden from the caller", () => {
  const CAP = 90;
  for (const [what, objects] of STORES) {
    for (const over of [0, 1]) {
      it(`the next set ${over ? "one byte over" : "at"} the cap is sized as at the free path, on ${what}`, async () => {
        const full = "é".repeat((CAP - bytes({ v: "1", w: "" })) / 2);
        const answer = async (hidden: boolean) => {
          const r = objectRig({ maxObjectBytes: CAP, ...(objects ? { objects } : {}) });
          await putRaw(r, "late:v", { policy: { execute: ["public"] } });
          let got: string[] = [];
          r.use(async (o) => {
            const first = await set(o, "v", "1");
            if (hidden) {
              await seed(r.inner, "/late/x", {
                owner: "alice",
                policy: HIDDEN,
                members: { s: "a secret of some length" },
              });
            }
            got = [first, await set(o, "w", full + "x".repeat(over))];
            return "done";
          });
          await run(r, "late/x:v", "bob");
          assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
          return got;
        };
        const free = await answer(false);
        assert.deepEqual(free, ["ok", over ? "object-too-large" : "ok"]);
        // A write that would be made at a free path is not-found on a hidden object.
        assert.deepEqual(await answer(true), ["ok", over ? "object-too-large" : "not-found"]);
      });
    }
  }
});

describe("overlapping held writes of one path", () => {
  const sets: [string, string][] = [
    ["a", "é".repeat(8)],
    ["b", "1234567890"],
    ["c", "☃☃☃"],
  ];
  for (const [at, initial] of [
    ["a stored object", { s: "1" }],
    ["a free path", undefined],
  ] as const) {
    for (const short of [0, 1]) {
      it(`are each counted, ${short ? "one byte under" : "at"} the exact cap on ${at}`, async () => {
        const all = { ...initial, ...Object.fromEntries(sets) };
        let got: string[] = [];
        const { res, members } = await frame(
          {
            opts: { maxObjectBytes: bytes(all) - short, objects: asyncStore },
            stored: initial ? { "/a/b": initial } : {},
          },
          async (o) => {
            got = await Promise.all(sets.map(([k, v]) => set(o, k, v)));
          },
        );
        ok(res);
        assert.equal(got.filter((c) => c === "ok").length, 3 - short, String(got));
        assert.equal(got.filter((c) => c === "object-too-large").length, short, String(got));
        const taken = sets.filter((_, i) => got[i] === "ok");
        assert.deepEqual(await members(), { ...initial, ...Object.fromEntries(taken) });
      });
    }
  }
});

describe("held paths whose stored objects together pass the object cap", () => {
  const CAP = 400;
  const paths = ["p/0", "p/1", "p/2", "p/3", "p/4"];
  const stored = (i: number) => ({ s: "é".repeat(180 - i) });
  for (const [what, objects] of STORES) {
    it(`are each still decided to the byte, round after round, on ${what}`, async () => {
      const got: string[] = [];
      const want: string[] = [];
      const final = new Map<string, Members>();
      const { res, members } = await frame(
        {
          http: true,
          opts: { maxObjectBytes: CAP, ...(objects ? { objects } : {}) },
          stored: Object.fromEntries(paths.map((p, i) => [`/${p}`, stored(i)])),
        },
        async (o) => {
          for (let round = 0; round < 3; round++) {
            for (const [i, p] of paths.entries()) {
              const full = "abc"[round]?.repeat(CAP - bytes({ ...stored(i), w: "" })) as string;
              got.push(await setAt(o, p, "w", `${full}x`), await setAt(o, p, "w", full));
              want.push("object-too-large", "ok");
              final.set(p, { ...stored(i), w: full });
            }
          }
        },
      );
      ok(res);
      assert.deepEqual(got, want);
      for (const p of paths) assert.deepEqual(await members(`/${p}`), final.get(p));
    });
  }
});

describe("what a store may answer beside plain JSON members", () => {
  it("a stored final member whose value JSON leaves out is still set, on a later write too", async () => {
    const dataProperties = [{ pattern: "a/b", name: "f", final: true }];
    const got: string[] = [];
    const { res, members } = await frame(
      { opts: { dataProperties }, stored: { "/a/b": { f: undefined as unknown as Json } } },
      async (o) => {
        got.push(await set(o, "x", "1"), await set(o, "f", "2"), await setAt(o, "o/p", "v", "1"));
      },
    );
    assert.deepEqual(got, ["ok", "property-final", "property-final"]);
    assert.equal(res.status, 409);
    assert.equal(await members("/o/p"), undefined, "no write follows the refusal");
  });

  it("a member read once is measured and replaced as one value", async () => {
    const objects = (i: ObjectStore): ObjectStore => ({
      ...i,
      getObject: (p) => {
        const o = i.getObject(p) as Stored | undefined;
        if (p !== "/a/b" || !o) return o;
        let n = 0;
        const members = Object.defineProperty({}, "x", {
          enumerable: true,
          get: () => (n++ === 0 ? "a" : "b".repeat(80)),
        }) as Members;
        return { ...o, members };
      },
    });
    const got: string[] = [];
    const { res } = await frame(
      { opts: { maxObjectBytes: 40, objects }, stored: { "/a/b": { x: "a" } } },
      async (o) => {
        got.push(await set(o, "x", "1"), await set(o, "y", "y".repeat(30)));
      },
    );
    assert.deepEqual(got, ["ok", "object-too-large"]);
    ok(res);
  });
});

describe("overlapping held writes of two paths on an asynchronous store", () => {
  it("reach the frame's budget in the order their reads settle, whatever was held before", async () => {
    let got: string[] = [];
    const { res, members } = await frame(
      {
        http: true,
        opts: { maxObjectBytes: 90, objects: asyncStore },
        stored: { "/other/a": { s: "1" } },
      },
      async (o) => {
        await setAt(o, "other/a", "v", "1");
        got = await Promise.all([setAt(o, "other/a", "w", "1"), setAt(o, "other/b", "w", "1")]);
      },
    );
    ok(res);
    // The stored object takes a second read, so the free path is decided first.
    assert.deepEqual(got, ["object-too-large", "ok"]);
    assert.deepEqual(await members("/other/b"), { w: "1" });
  });
});

describe("the copies a frame keeps of the objects it writes to", () => {
  // Reads of the members while two paths, already written once, are written again in turn.
  const reads = async (size: number) => {
    let n = 0;
    const big = { s: "x".repeat(size) };
    const { res } = await frame(
      { http: true, opts: { maxObjectBytes: 400 }, stored: { "/p/0": big, "/p/1": big } },
      async (o, r) => {
        await setAt(o, "p/0", "v", "1");
        await setAt(o, "p/1", "v", "1");
        r.spy.calls.length = 0;
        for (const k of ["a", "b"]) {
          await setAt(o, "p/0", k, "1");
          await setAt(o, "p/1", k, "1");
        }
        n = r.spy.calls.filter((c) => c === "getObject").length;
      },
    );
    ok(res);
    return n;
  };

  it("are used while they fit the object cap together, and dropped past it", async () => {
    assert.equal(await reads(100), 0);
    assert.equal(await reads(300), 4);
  });
});

it("takes the members once from each access read that carries them", async () => {
  let taken = 0;
  const objects = (i: ObjectStore): ObjectStore => ({
    ...i,
    getAccess: undefined,
    getObject: (p) => {
      const o = i.getObject(p) as Stored | undefined;
      if (p !== "/a/b" || !o) return o;
      const { members, ...rest } = o;
      return Object.defineProperty(rest, "members", {
        enumerable: true,
        get: () => {
          taken++;
          return members;
        },
      }) as Stored;
    },
  });
  const { res } = await frame({ opts: { objects }, stored: { "/a/b": { s: "1" } } }, async (o) => {
    taken = 0;
    await set(o, "x", "1");
    await set(o, "y", "1");
    assert.equal(taken, 2);
  });
  ok(res);
});

it("the stored names are walked for the first write of a version, not for each", async () => {
  const wide = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`s${i}`, "1"]));
  let walks = 0;
  const { res } = await frame({ stored: { "/a/b": wide } }, async (o) => {
    const real = Object.getOwnPropertyNames;
    Object.getOwnPropertyNames = (v) => {
      const names = real(v);
      if (names.length >= 100) walks++;
      return names;
    };
    try {
      for (let i = 0; i < 20; i++) await set(o, `x${i}`, "1");
    } finally {
      Object.getOwnPropertyNames = real;
    }
  });
  ok(res);
  assert.equal(walks, 1);
});

describe("a removal that overlaps the first set of its path", () => {
  it("finds nothing to remove, as when it was called", async () => {
    let got: string[] = [];
    const { res, members } = await frame(
      { http: true, opts: { objects: asyncStore } },
      async (o) => {
        const gone = async () => (await refusal(() => o.removeAt?.("other/new", "k"))).code;
        got = await Promise.all([setAt(o, "other/new", "k", "v"), gone()]);
      },
    );
    ok(res);
    assert.deepEqual(got, ["ok", "not-found"]);
    assert.deepEqual(await members("/other/new"), { k: "v" });
  });
});

describe("a final member on a store that answers property descriptors", () => {
  const dataProperties = [{ pattern: "a/b", name: "f", final: true }];
  // Sets another member first when `warm`, then the final one, then writes elsewhere.
  const refused = async (described: PropertyDescriptorMap, warm: boolean) => {
    const objects = (i: ObjectStore): ObjectStore => ({
      ...i,
      getObject: (p) => {
        const o = i.getObject(p) as Stored | undefined;
        if (p !== "/a/b" || !o) return o;
        return { ...o, members: Object.defineProperties({}, described) as Members };
      },
    });
    const got: string[] = [];
    const { members } = await frame(
      { opts: { dataProperties, objects }, stored: { "/a/b": { s: "1" } } },
      async (o) => {
        if (warm) await set(o, "x", "1");
        got.push(await set(o, "f", "2"), await setAt(o, "o/p", "v", "1"));
      },
    );
    assert.deepEqual(got, ["property-final", "property-final"]);
    assert.equal(await members("/o/p"), undefined, "no write follows the refusal");
  };

  it("is refused where it is not enumerable, on a later write too", () =>
    refused({ f: { value: "1", enumerable: false } }, true));

  it("is refused before any other member's value is taken", () =>
    refused(
      {
        f: { value: "1", enumerable: true },
        bad: {
          enumerable: true,
          get: () => {
            throw new Error("the store failed");
          },
        },
      },
      false,
    ));
});

// A held write is not visible to another request until its commit, so its success is no claim on a `final` name.
describe("two overlapping requests that claim a final property, then write another path", () => {
  const claims = async (http: boolean, claim: (o: Obj, v: string) => Promise<string>) => {
    const dataProperties = [{ pattern: "a/b", name: "claimed", final: true as const }];
    const r = objectRig({ ...(http ? { http: true as const } : {}), dataProperties });
    await seed(r.inner, "/a/b", { members: { s: "1" } });
    await putRaw(r, "a:v", http ? { declarations: HTTP } : {});
    let begun = 0;
    let open = () => {};
    const both = new Promise<void>((f) => {
      open = f;
    });
    r.use(async (o, c) => {
      const me = `run${++begun}`;
      const got = await claim(o, me);
      if (begun === 2) open();
      await both;
      if (got === "ok") await setAt(o, `paid/${me}`, "v", "1");
      if (http) status(c, 200);
      return "done";
    });
    const all = await Promise.all([run(r, "a/b:v"), run(r, "a/b:v")]);
    let paid = 0;
    for (const n of [1, 2]) if (await r.inner.getObject(`/paid/run${n}`)) paid++;
    return { statuses: all.map((x) => x.status).sort(), paid };
  };

  it("set succeeds in both, and the second commit is refused after its other write landed", async () => {
    assert.deepEqual(await claims(false, (o, v) => set(o, "claimed", v)), {
      statuses: [200, 409],
      paid: 2,
    });
  });

  it("setAtIf succeeds in one", async () => {
    const claim = async (o: Obj, v: string) =>
      (await refusal(() => o.setAtIf?.("a/b", "claimed", text(v), undefined))).code;
    assert.deepEqual(await claims(false, claim), { statuses: [200, 200], paid: 1 });
  });

  it("set in an HTTP verb succeeds in both, and the refused commit writes nothing", async () => {
    assert.deepEqual(await claims(true, (o, v) => set(o, "claimed", v)), {
      statuses: [200, 409],
      paid: 1,
    });
  });
});

it("a later held write is a timeout once the deadline passes in its access read", async (t) => {
  const c = clock(t);
  let late = false;
  const objects = (i: ObjectStore): ObjectStore => ({
    ...i,
    getAccess: (p) => {
      if (late) void c.skew(MS);
      return i.getAccess?.(p);
    },
  });
  const got: string[] = [];
  const { res } = await frame(
    { opts: { objects, requestTimeoutMs: MS }, stored: { "/a/b": { s: "1" } } },
    async (o) => {
      got.push(await set(o, "x", "1"));
      late = true;
      got.push(await set(o, "y", "1"));
    },
  );
  assert.deepEqual(got, ["ok", "timeout"]);
  assert.equal(res.status, 504);
});

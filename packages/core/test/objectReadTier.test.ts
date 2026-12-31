// ADR 0025 "The read tier": a host that binds object reads and cannot give the full interface (a read-only store, a
// writable store without children, a sync store beside an async VerbStore in process) hands the guest all twenty-four
// functions of the object interface. Reads answer as on a full host; every write is `forbidden`; shape, bytes and query
// look at nothing. A stub runner over a real core, as object.helpers.ts sets up; the shipped runners are in
// grantsParity.test.ts.
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { ObjectStore, VerbStore } from "../src/index.ts";
import { calls, IN_PROCESS } from "./compose.helpers.ts";
import { deploy, discovery, entryFor, member } from "./deploy.helpers.ts";
import { noScan, TWENTY_FOUR } from "./grants.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { put, putFn, putPublic, putRaw, verbProblem } from "./invoke.helpers.ts";
import {
  json,
  NONE,
  type Obj,
  type ORig,
  objectRig,
  readOnly,
  refusal,
  run,
  seed,
  text,
} from "./object.helpers.ts";

const OBJECT = "rest-act:plugin/object";
const code = (v: unknown) => (v as { code: string }).code;
const EMPTY = { properties: [], children: [], verbs: [] };

const noChildren = (i: ObjectStore): ObjectStore => {
  const { children: _c, ...rest } = i;
  return rest;
};
// The same verbs where nothing answers synchronously, so in process only a verb that awaits could read them.
const asyncVerbs = (v: VerbStore): VerbStore => ({
  atomicConditional: v.atomicConditional,
  list: (n, c) => Promise.resolve(v.list(n, c)),
  candidates: (p, n) => Promise.resolve(v.candidates(p, n)),
  get: (p, n) => Promise.resolve(v.get(p, n)),
  ...(v.put ? { put: (r, ver) => Promise.resolve(v.put?.(r, ver) ?? false) } : {}),
  ...(v.delete ? { delete: (p, n, ver) => Promise.resolve(v.delete?.(p, n, ver) ?? false) } : {}),
});

type Opts = NonNullable<Parameters<typeof objectRig>[0]>;
type Host = { name: string; pool: boolean; opts: Opts };
// The four ways a host lands on the read tier (section 2's table). `pool` hosts compose, the others do not.
const HOSTS: Host[] = [
  { name: "the pool over a read-only store", pool: true, opts: { objects: readOnly } },
  {
    name: "in process over a read-only sync store",
    pool: false,
    opts: { flags: IN_PROCESS, objects: readOnly },
  },
  {
    name: "the pool over a writable store without children",
    pool: true,
    opts: { objects: noChildren },
  },
  {
    name: "in process over a sync writable store beside an async VerbStore",
    pool: false,
    opts: { flags: IN_PROCESS, verbs: asyncVerbs },
  },
];
// `extra` wraps the host's store again (a failing one), after the host's own shape is applied.
const rigFor = (h: Host, extra: Opts = {}): ORig => {
  const own = h.opts.objects;
  const more = extra.objects;
  return objectRig({
    ...h.opts,
    ...extra,
    objects: (i) => (more ?? ((x) => x))(own ? own(i) : i),
  });
};

const featuresOf = async (r: ORig) =>
  ((await (await discovery(r, "alice")).json()) as { service: { features: string[] } }).service
    .features;

const WRITES: [string, (o: Obj) => unknown][] = [
  ["set", (o) => o.set?.("n", json("2"))],
  ["setAt", (o) => o.setAt?.("a/b", "n", json("2"))],
  ["setAtIf", (o) => o.setAtIf?.("a/b", "n", json("2"), json("1"))],
  ["updateAt", (o) => o.updateAt?.("a/b", "n", json("2"))],
  ["updateAtIf", (o) => o.updateAtIf?.("a/b", "n", json("2"), json("1"), undefined)],
  ["setSubject", (o) => o.setSubject?.("carol")],
  ["setSubjectAt", (o) => o.setSubjectAt?.("a/b", "carol")],
  ["remove", (o) => o.remove?.("n")],
  ["removeAt", (o) => o.removeAt?.("a/b", "n")],
  ["setBytes", (o) => o.setBytes?.("text/plain", new Uint8Array([1]))],
  ["setBytesAt", (o) => o.setBytesAt?.("a/b", "text/plain", new Uint8Array([1]))],
  ["removeBytes", (o) => o.removeBytes?.()],
  ["removeBytesAt", (o) => o.removeBytesAt?.("a/b")],
  ["delete", (o) => o.delete?.()],
  ["deleteAt", (o) => o.deleteAt?.("a/b")],
];

// A store with write methods and no atomic conditional writes is served read-only (the core says so once), so its
// object is the read tier: ADR 0025 section 2's "writable" asks for the atomic write as the data plane does.
describe("a store with write methods and atomicConditional false gets the read tier (ADR 0025 section 2)", () => {
  const unsafe = (i: ObjectStore): ObjectStore => ({ ...i, atomicConditional: false });
  for (const [name, flags] of [
    ["the pool", undefined],
    ["in process", IN_PROCESS],
  ] as const) {
    it(
      name +
        ": advertises the read tokens only, hands twenty-four functions and refuses every write forbidden",
      async () => {
        const warn = mock.method(console, "warn", () => {});
        try {
          const r = objectRig({ ...(flags ? { flags } : {}), objects: unsafe });
          assert.ok(
            warn.mock.calls.some((c) => /atomic/i.test(String(c.arguments[0]))),
            "the store was seen as one with write methods and no atomic write (the intercept fired)",
          );
          const f = await featuresOf(r);
          assert.ok(
            f.includes("object-data-read") && f.includes("object-self-path"),
            "read tokens",
          );
          for (const t of [
            "object-data-access",
            "object-cas",
            "object-remove",
            "object-delete",
            "data-plane",
          ]) {
            assert.ok(!f.includes(t), t + " is not advertised");
          }
          await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
          r.use(async (o) => {
            const codes: Record<string, string> = {};
            for (const [fn, call] of WRITES) codes[fn] = code(await refusal(() => call(o)));
            return { codes, read: await o.get?.("n") };
          });
          await put(r, "a/b:v");
          r.spy.calls.length = 0;
          const res = await run(r, "a/b:v");
          assert.equal(res.status, 200, JSON.stringify(res.out));
          assert.deepEqual(
            (res.out as { codes: Record<string, string> }).codes,
            Object.fromEntries(WRITES.map(([fn]) => [fn, "forbidden"])),
          );
          assert.deepEqual((res.out as { read: unknown }).read, json("1"), "the read binds");
          assert.deepEqual(Object.keys(r.imports()[0] ?? {}).sort(), TWENTY_FOUR);
          assert.ok(!r.spy.calls.includes("putObject"), "nothing was written");
        } finally {
          warn.mock.restore();
        }
      },
    );
  }
});

describe("what a read-tier host advertises and hands (ADR 0025 section 2, 3)", () => {
  for (const h of HOSTS) {
    it(`${h.name}: advertises object-data-read and object-self-path and none of access, cas and remove`, async () => {
      const f = await featuresOf(rigFor(h));
      assert.ok(f.includes("object-data-read"), "object-data-read");
      assert.ok(f.includes("object-self-path"), "object-self-path");
      for (const t of ["object-data-access", "object-cas", "object-remove", "object-delete"]) {
        assert.ok(!f.includes(t), `${t} is not advertised`);
      }
    });

    it(`${h.name}: hands all twenty-four functions, so no call reaches the runner's stand-in`, async () => {
      const r = rigFor(h);
      r.use(() => "ok");
      await put(r, "a/b:v");
      assert.equal((await run(r, "a/b:v")).out, "ok");
      assert.deepEqual(Object.keys(r.imports()[0] ?? {}).sort(), TWENTY_FOUR);
    });

    it(`${h.name}: lists the object interface, and requires=object-data-read deploys and runs while requires=object-data-access is 501`, async () => {
      const r = rigFor(h);
      r.use(() => "ran");
      await put(r, "a/b:v", { query: "requires=object-data-read" });
      assert.equal((await run(r, "a/b:v")).out, "ran");
      const interfaces = (
        member(await entryFor(r, "a/b:v", "alice"), "capabilities") as {
          interfaces: string[];
        }
      ).interfaces;
      assert.ok(interfaces.includes(OBJECT), JSON.stringify(interfaces));
      const d = await deploy(r, "c/d:v", { as: "alice", query: "requires=object-data-access" });
      await assertProblem(d, 501, "unsupported-feature");
      // a record written around the deploy is refused at invoke too
      await putRaw(r, "e/f:v", {
        declarations: { kind: "action", requiresFeatures: ["object-data-access"] },
      });
      await verbProblem(
        await r.call("POST", "/e/f:v", { as: "alice", body: "x" }),
        501,
        "unsupported-feature",
        ":v",
      );
    });
  }
});

describe("path, get and getAt answer as on a full host (O l.835-836)", () => {
  const decls = [
    { pattern: "pets", name: "color", inherit: true },
    { pattern: "p/q", name: "secret", acl: { read: ["owner"] } },
    // Shared declarations keep their values in one record per pattern; its acl alone decides who reads.
    { pattern: "p/q", name: "count", scope: "shared" },
    { pattern: "p/q", name: "hidden", scope: "shared", acl: { read: ["owner"] } },
  ];
  async function scenario(r: ORig) {
    await seed(r.inner, "/a/b", {
      owner: "alice",
      policy: { read: ["owner"] },
      members: { s: "hi", n: 5, o: { b: 1, a: 2 } },
    });
    await seed(r.inner, "/p/q", {
      owner: "alice",
      policy: { read: ["public"] },
      members: { secret: "x", open: "y" },
    });
    await seed(r.inner, "/@shared/p/q", { owner: null, members: { count: 7, hidden: 1 } });
    await seed(r.inner, "/pets", {
      owner: "alice",
      policy: { read: ["public"] },
      members: { color: "red" },
    });
    await seed(r.inner, "/pets/fido", {
      owner: "alice",
      policy: { read: ["public"] },
      members: { n: 1 },
    });
    r.use((o) => [
      o.path?.(),
      o.get?.("s"),
      o.get?.("n"),
      o.get?.("o"),
      o.get?.("unset"),
      o.getAt?.("p/q", "secret"),
      o.getAt?.("p/q", "open"),
      o.getAt?.("pets/fido", "color"),
      o.getAt?.("a//b", "s"),
      o.getAt?.("p/q", "count"),
      o.getAt?.("p/q", "hidden"),
    ]);
    await putPublic(r, "a/b:v");
    const by = async (as: string | null) => {
      const res = await run(r, "a/b:v", as);
      assert.equal(res.status, 200, JSON.stringify(res.out));
      return res.out;
    };
    return { alice: await by("alice"), bob: await by("bob"), anon: await by(null) };
  }

  for (const h of HOSTS) {
    it(`${h.name}: text and json values, a refused caller, a property acl, and an inherited and a shared declaration match the full host`, async () => {
      const full = await scenario(objectRig({ dataProperties: decls }));
      const tier = await scenario(rigFor(h, { dataProperties: decls }));
      // the premise: the full host answers with values, the owner and others differently
      const a = full.alice as unknown[];
      assert.deepEqual(a.slice(0, 3), ["a/b", text("hi"), json("5")]);
      assert.deepEqual(a[7], text("red"), "an inherited value");
      assert.deepEqual(a[9], json("7"), "a shared value");
      assert.equal(a[10], NONE, "a shared value its acl refuses is none, even to the owner");
      assert.notDeepEqual(full.alice, full.bob, "the policy and the acl change the answer");
      assert.deepEqual(tier, full);
    });
  }

  for (const h of HOSTS) {
    for (const f of ["get", "getAt"] as const) {
      it(`${h.name}: ${f} on a failing store is 503 unavailable, never none`, async () => {
        const down = { on: false };
        const r = rigFor(h, {
          objects: (i) => ({
            ...i,
            getObject: (k: string) =>
              down.on ? Promise.reject(new Error("db down")) : i.getObject(k),
          }),
        });
        await seed(r.inner, "/a/b", { members: { n: 1 } });
        r.use(async (o) => {
          down.on = true;
          try {
            return await (f === "get" ? o.get?.("n") : o.getAt?.("a/b", "n"));
          } catch {
            return "caught";
          }
        });
        await put(r, "a/b:v");
        await verbProblem(
          await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
          503,
          "unavailable",
        );
        assert.equal(r.imports().length, 1, "the verb ran");
      });
    }
  }
});

describe("every write is forbidden and the stored value is unchanged (O l.845-858)", () => {
  async function seeded(h: Host, opts: Opts = {}) {
    const r = rigFor(h, opts);
    await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
    return r;
  }
  const unchanged = async (r: ORig) =>
    assert.deepEqual((await r.inner.getObject("/a/b"))?.members, { n: 1 });

  for (const h of HOSTS) {
    for (const [name, call] of WRITES) {
      it(`${h.name}: ${name} is forbidden whether the verb catches it (200) or lets it out (403)`, async () => {
        const r = await seeded(h);
        r.use((o) => refusal(() => call(o)));
        await put(r, "a/b:v");
        r.spy.calls.length = 0;
        const caught = await run(r, "a/b:v");
        assert.equal(caught.status, 200, JSON.stringify(caught.out));
        assert.equal(
          (caught.out as { code: string }).code,
          "forbidden",
          JSON.stringify(caught.out),
        );
        r.use((o) => call(o));
        await assertProblem(
          await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
          403,
          "forbidden",
        );
        assert.ok(!r.spy.calls.includes("putObject"), "nothing was written");
        assert.ok(!r.spy.calls.includes("deleteObject"), "nothing was removed");
        await unchanged(r);
      });
    }
  }

  // Each case would refuse another way on a full host; the read tier answers `forbidden` before all of them, and the
  // store spy sees no call from any.
  type Case = {
    name: string;
    call: (o: Obj) => unknown;
    kind?: "function" | "deny" | "anon";
  };
  const cases: Case[] = [
    {
      name: "a function verb (not forbidden-side-effect)",
      call: WRITES[0]?.[1] as Case["call"],
      kind: "function",
    },
    {
      name: "an anonymous caller (not unauthorized)",
      call: WRITES[1]?.[1] as Case["call"],
      kind: "anon",
    },
    { name: "a reserved name", call: (o) => o.setAt?.("a/b", "$x", json("1")) },
    { name: "an at-sign name", call: (o) => o.set?.("@n", json("1")) },
    { name: "an invalid path", call: (o) => o.setAt?.("a//b", "n", json("1")) },
    { name: "a malformed value", call: (o) => o.setAt?.("a/b", "n", json("{")) },
    { name: "object=deny on the verb", call: WRITES[0]?.[1] as Case["call"], kind: "deny" },
    { name: "a removal at an invalid path", call: (o) => o.removeAt?.("a/../b", "n") },
  ];
  for (const h of HOSTS) {
    for (const c of cases) {
      it(`${h.name}: ${c.name} is forbidden with no store call`, async () => {
        const r = await seeded(h);
        r.use((o) => refusal(() => c.call(o)));
        const route = c.kind === "function" ? "a/b:f" : c.kind === "deny" ? "a/b:d" : "a/b:v";
        if (c.kind === "function") await putFn(r, route);
        else if (c.kind === "deny") await put(r, route, { query: "object=deny" });
        else await putPublic(r, route);
        r.spy.calls.length = 0;
        const res = await r.call(c.kind === "function" ? "GET" : "POST", `/${route}`, {
          ...(c.kind === "anon" ? {} : { as: "alice" }),
          ...(c.kind === "function" ? {} : { body: "x" }),
        });
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(((await res.json()) as { code: string }).code, "forbidden");
        assert.deepEqual(r.spy.calls, []);
        assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
      });
    }

    it(`${h.name}: setAtIf in an HTTP verb is forbidden, not unsupported-consistency, with no store call`, async () => {
      const r = rigFor(h, { http: true });
      await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
      r.use((o) => refusal(() => o.setAtIf?.("a/b", "n", json("2"), json("1"))));
      const d = await deploy(r, "a/b:h", { as: "alice", query: "http=true" });
      assert.equal(d.status, 201, await d.clone().text());
      r.spy.calls.length = 0;
      const res = await r.call("POST", "/a/b:h", { as: "alice", body: "x" });
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(((await res.json()) as { code: string }).code, "forbidden");
      assert.deepEqual(r.spy.calls, []);
      await unchanged(r);
    });
  }
});

describe("shape, shapeAt, the byte reads and query look at nothing (O l.845-858)", () => {
  const probe = (o: Obj) => ({
    shape: o.shape?.(),
    other: o.shapeAt?.("other"),
    missing: o.shapeAt?.("nope"),
    hidden: o.shapeAt?.("hidden"),
    invalid: o.shapeAt?.("a//b"),
    bytes: o.getBytes?.(),
    bytesAt: [o.getBytesAt?.("other"), o.getBytesAt?.("nope"), o.getBytesAt?.("a//b")],
    page: o.query?.("a/", undefined, false, undefined, 10, undefined),
    selected: o.querySelect?.("a/", undefined, false, undefined, 10, undefined, ["n"]),
  });
  async function seeded(r: ORig) {
    await seed(r.inner, "/a/b", {
      owner: "alice",
      policy: { read: ["public"] },
      members: { n: 1 },
    });
    await seed(r.inner, "/a/b/kid", {
      owner: "alice",
      policy: { read: ["public"] },
      members: { n: 1 },
    });
    await seed(r.inner, "/other", {
      owner: "alice",
      policy: { read: ["public"] },
      members: { v: "x" },
    });
    await seed(r.inner, "/other/kid", {
      owner: "alice",
      policy: { read: ["public"] },
      members: { v: "x" },
    });
    await seed(r.inner, "/hidden", {
      owner: "alice",
      policy: { read: ["owner"] },
      members: { v: "x" },
    });
  }

  // query is among them only over a store with no scan (ADR 0031 section 7, O l.860-861).
  for (const h of HOSTS) {
    it(`${h.name}, store without scan: three empty lists, no bytes and an empty page, with no store call`, async () => {
      const r = rigFor(h, { objects: noScan });
      await seeded(r);
      r.use(probe as never);
      await putPublic(r, "a/b:v");
      r.spy.calls.length = 0;
      const res = await run(r, "a/b:v", "bob");
      assert.equal(res.status, 200, JSON.stringify(res.out));
      const out = res.out as Record<string, unknown> & {
        page: { objects: unknown[]; cursor?: unknown };
        selected: { objects: unknown[] };
      };
      for (const k of ["shape", "other", "missing", "hidden", "invalid"]) {
        assert.deepEqual(out[k], EMPTY, k);
      }
      assert.equal(out.bytes, NONE);
      assert.deepEqual(out.bytesAt, [NONE, NONE, NONE]);
      assert.deepEqual(out.page.objects, []);
      assert.deepEqual(out.selected.objects, []);
      assert.ok(out.page.cursor === undefined || out.page.cursor === NONE, "no cursor");
      assert.deepEqual(r.spy.calls, []);
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    });
  }

  for (const h of HOSTS) {
    it(`${h.name}, store with scan: query reads the objects bob may read; the rest still look at nothing`, async () => {
      const r = rigFor(h);
      await seeded(r);
      r.use(probe as never);
      await putPublic(r, "a/b:v");
      r.spy.calls.length = 0;
      const res = await run(r, "a/b:v", "bob");
      assert.equal(res.status, 200, JSON.stringify(res.out));
      const out = res.out as Record<string, unknown> & {
        page: { objects: unknown[] };
        selected: { objects: unknown[] };
      };
      for (const k of ["shape", "other", "missing", "hidden", "invalid"]) {
        assert.deepEqual(out[k], EMPTY, k);
      }
      assert.equal(out.bytes, NONE);
      assert.ok(out.page.objects.length > 0, "a page with rows, not the empty stand-in");
      assert.ok(r.spy.calls.includes("scan"), "the page came from the store's scan");
      assert.deepEqual(out.selected.objects, [], "the select form is not offered, so no rows");
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    });
  }

  it("the control: a full host does list another readable object's shape", async () => {
    const r = objectRig();
    await seeded(r);
    r.use((o) => o.shapeAt?.("other"));
    await putPublic(r, "a/b:v");
    assert.notDeepEqual((await run(r, "a/b:v", "bob")).out, EMPTY);
  });
});

describe("a failed read still ends the frame 503, and the tier changes nothing about it (ADR 0013 section 5)", () => {
  // The store fails only once the verb sets `down`, so deploys and seeds still read it.
  const flaky = () => {
    const s = { down: false };
    const objects = (i: ObjectStore): ObjectStore => ({
      ...i,
      getObject: (k: string) => (s.down ? Promise.reject(new Error("db down")) : i.getObject(k)),
    });
    return { s, objects };
  };
  const loseRead = async (o: Obj, s: { down: boolean }) => {
    s.down = true;
    try {
      await o.get?.("n");
    } catch {}
    s.down = false;
  };

  for (const h of HOSTS) {
    it(`${h.name}: a caught failed get followed by a refused write is 503, and nothing is stored`, async () => {
      const { s, objects } = flaky();
      const r = rigFor(h, { objects });
      await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
      let code: unknown;
      r.use(async (o) => {
        await loseRead(o, s);
        try {
          await o.setAt?.("c/d", "n", text("x"));
        } catch (e) {
          code = (e as { code?: unknown }).code;
        }
        return "x";
      });
      await put(r, "a/b:v");
      await verbProblem(
        await r.call("POST", "/a/b:v", { as: "alice", body: "x" }),
        503,
        "unavailable",
      );
      assert.equal(typeof code, "string", "the write was refused, not unsupplied");
      assert.equal(await r.inner.getObject("/c/d"), undefined);
    });

    if (!h.pool) continue;
    it(`${h.name}: a composed call after a caught failed read is refused and the child never runs`, async () => {
      const { s, objects } = flaky();
      const r = rigFor(h, { objects });
      let code: unknown;
      let childRan = false;
      r.use(async (o, c) => {
        if (c.source === "child") {
          childRan = true;
          return "kid";
        }
        await loseRead(o, s);
        const compose = (
          c.opts.imports as { compose: { invoke: (...a: unknown[]) => Promise<Uint8Array> } }
        ).compose;
        try {
          await compose.invoke("c/d:v", new Uint8Array(), { remainingMs: c.opts.deadlineMs });
        } catch (e) {
          code = (e as { code?: unknown }).code;
        }
        return "parent";
      });
      await put(r, "c/d:v", { src: "child" });
      await put(r, "p/q:v", { src: "parent", query: calls("c/d:v") });
      await verbProblem(
        await r.call("POST", "/p/q:v", { as: "alice", body: "x" }),
        503,
        "unavailable",
      );
      assert.equal(code, "unavailable");
      assert.equal(childRan, false);
    });
  }
});

describe("object=deny on the read tier", () => {
  for (const h of HOSTS) {
    it(`${h.name}: the reads are none with no store call`, async () => {
      const r = rigFor(h);
      await seed(r.inner, "/a/b", { owner: "alice", members: { n: 1 } });
      r.use((o) => [o.path?.(), o.get?.("n"), o.getAt?.("a/b", "n")]);
      await put(r, "a/b:d", { query: "object=deny" });
      await put(r, "a/b:v");
      r.spy.calls.length = 0;
      assert.deepEqual((await run(r, "a/b:d")).out, [NONE, NONE, NONE]);
      assert.deepEqual(r.spy.calls, [], "no store call");
      assert.deepEqual(
        (await run(r, "a/b:v")).out,
        ["a/b", json("1"), json("1")],
        "control: the verb without it reads",
      );
    });

    it(`${h.name}: the verb deployed with it does not list object and the other verb does`, async () => {
      const r = rigFor(h);
      r.use(() => "ok");
      await put(r, "a/b:d", { query: "object=deny" });
      await put(r, "a/b:v");
      const listed = async (route: string) =>
        (member(await entryFor(r, route, "alice"), "capabilities") as { interfaces: string[] })
          .interfaces;
      assert.ok(!(await listed("a/b:d")).includes(OBJECT));
      assert.ok((await listed("a/b:v")).includes(OBJECT), "the other verb lists it");
    });
  }
});

// The per-owner caps of ADR 0033 (#166): the `ownerQuota` option, the `usage` read on the stores, the `429` refusal, and
// which writes are charged to whom. The stores here are the memory store with a reference `usage` added by the test, so
// every cell rests on the core's behaviour and none on the memory store's own method.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  CoreOptions,
  ObjectStore,
  Page,
  Stored,
  VerbHeader,
  VerbStore,
} from "../src/index.ts";
import { memoryStore } from "../src/index.ts";
import { bodyOf, ok, type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { answeredAfter, clock, MS, until } from "./deadline.helpers.ts";
import { deploy, discovery, putCode, ROUTE, VERB } from "./deploy.helpers.ts";
import { assertProblem, makeCore, stubRunner } from "./helpers.ts";
import { put, putPublic } from "./invoke.helpers.ts";
import { asyncStore, type Obj, objectRig, refusal, run, text } from "./object.helpers.ts";
import { COMPONENT, deployWasm, envelope, fakeWasm, wasmRig } from "./wasm.helpers.ts";

const PUB = { read: ["public"], write: ["public"] };
const enc = (s: string) => new TextEncoder().encode(s);

// The refusal's per-dimension details are the `errors[].detail` strings, the shape `bad` gives other refusals, and the
// body carries nothing else beyond the RFC 9457 members, plus `restact_verb` on a verb path. Each detail is one fixed
// sentence, told apart by these words.
const BODY_KEYS = ["type", "title", "status", "restact_code", "restact_verb", "detail", "errors"];
const detailsOf = (b: Record<string, unknown>) =>
  ((b.errors ?? []) as { detail?: unknown }[]).map((e) => String(e.detail));

type Dim = "objects" | "objectBytes" | "verbs" | "verbBytes";
const WORDS: Record<Dim, RegExp> = {
  objects: /object quota/i,
  objectBytes: /object storage quota/i,
  verbs: /verb quota/i,
  verbBytes: /verb code quota/i,
};

// 429 quota with exactly one detail for each crossed dimension and none for another.
async function refusedQuota(res: Response, dimensions: Dim[]) {
  const b = await assertProblem(res, 429, "quota");
  assert.equal(res.headers.get("retry-after"), null, "stored data does not expire: no Retry-After");
  const details = detailsOf(b);
  assert.equal(
    details.length,
    dimensions.length,
    `one detail per dimension crossed: ${JSON.stringify(b)}`,
  );
  for (const dim of Object.keys(WORDS) as Dim[]) {
    const named = details.filter((d) => WORDS[dim].test(d)).length;
    assert.equal(
      named,
      dimensions.includes(dim) ? 1 : 0,
      `${dim} is ${dimensions.includes(dim) ? "named once" : "not named"}: ${JSON.stringify(details)}`,
    );
  }
  for (const d of details) assert.doesNotMatch(d, /\d/, "a detail carries no figure");
  assert.doesNotMatch(String(b.detail ?? ""), /\d/, "the body's detail carries no figure");
  for (const k of Object.keys(b)) assert.ok(BODY_KEYS.includes(k), `unexpected member ${k}`);
  return b;
}

// The option as the core takes it, before CoreOptions names it.
const withQuota = (ownerQuota: unknown): Partial<CoreOptions> =>
  ({ ownerQuota }) as Partial<CoreOptions>;

// --- reference usage ---------------------------------------------------------------------------------------------

type Seen = { owner: string | null; signal: AbortSignal | undefined }[];
const sizeOf = (members: Record<string, unknown>) => enc(JSON.stringify(members)).length;

// Adds `usage` to an object store from what it holds: the paths written through this wrapper, read back from the
// inner store, with /@shared uncharged. `put` seeds through it, so seeded records count.
function trackedObjects(seen: Seen) {
  const paths = new Set<string>();
  const t = {
    seen,
    put: (inner: ObjectStore, path: string, rec: Omit<Stored, "version">) => {
      paths.add(path);
      return inner.putObject?.(path, rec, null);
    },
    wrap: (inner: ObjectStore): ObjectStore =>
      ({
        ...inner,
        putObject: (p, n, v, o) => {
          paths.add(p);
          return inner.putObject?.(p, n, v, o) ?? false;
        },
        usage: (owner: string | null, opts?: { signal?: AbortSignal }) => {
          seen.push({ owner, signal: opts?.signal });
          let objects = 0;
          let bytes = 0;
          for (const p of paths) {
            if (p === "/@shared" || p.startsWith("/@shared/")) continue;
            const s = inner.getObject(p) as Stored | undefined;
            if (s === undefined || s.owner !== owner) continue;
            objects++;
            bytes += sizeOf(s.members);
          }
          return { objects, bytes };
        },
      }) as ObjectStore,
  };
  return t;
}

// Adds `usage` to a verb store by listing it and reading each record's code.
function withVerbUsage(seen: Seen) {
  return (inner: VerbStore): VerbStore =>
    ({
      ...inner,
      usage: (owner: string | null, opts?: { signal?: AbortSignal }) => {
        seen.push({ owner, signal: opts?.signal });
        let verbs = 0;
        let bytes = 0;
        let cursor: string | undefined;
        do {
          const pg = inner.list(undefined, cursor) as Page<VerbHeader>;
          for (const h of pg.items) {
            if (h.owner !== owner) continue;
            verbs++;
            bytes += (inner.get(h.pattern, h.name) as { code: Uint8Array }).code.length;
          }
          cursor = pg.next;
        } while (cursor !== undefined);
        return { verbs, bytes };
      },
    }) as VerbStore;
}

// Hides `usage`, so a store reads as one without the method whatever the memory store grows to have.
const hidden = <T extends object>(s: T): T =>
  new Proxy(s, {
    get: (t, k, r) => (k === "usage" ? undefined : Reflect.get(t, k, r)),
    has: (t, k) => k !== "usage" && Reflect.has(t, k),
  });

// Fresh stores that both have a reference usage, for a test of what createCore accepts.
function withUsage() {
  const m = memoryStore();
  return {
    objects: trackedObjects([]).wrap(m.objects),
    verbs: withVerbUsage([])(m.verbs),
  };
}

type RigOver = NonNullable<Parameters<typeof rig>[0]>;
// A rig with the caps, a usage on both stores and nothing that would create an object behind the test's back.
function quotaRig(ownerQuota: unknown, over: RigOver = {}) {
  const objSeen: Seen = [];
  const verbSeen: Seen = [];
  const tracked = trackedObjects(objSeen);
  const r = rig({
    objectBinding: "implicit",
    noAnchors: true,
    ownerQuota,
    objects: tracked.wrap,
    verbs: withVerbUsage(verbSeen),
    ...over,
  });
  return Object.assign(r, {
    objSeen,
    verbSeen,
    // A record written through the tracking wrapper, so it counts, and without a request.
    plant: async (
      path: string,
      owner: string | null,
      members: Record<string, unknown>,
      policy: Record<string, string[]> = PUB,
    ) => {
      const v = await tracked.put(r.inner, path, { owner, policy, members });
      assert.equal(typeof v, "string", "the plant wins");
    },
  });
}

const putObj = (r: Rig, path: string, bytes: number, as: string | null = "alice") =>
  r.call("PUT", path, { ...(as === null ? {} : { as }), body: bodyOf(bytes) });
const src = (n: number) => "a".repeat(n);

// --- the option --------------------------------------------------------------------------------------------------

describe("ownerQuota: the option (ADR 0033, rulings 3 and 4)", () => {
  it("an unknown member is refused with a TypeError", () => {
    assert.throws(() => makeCore(withQuota({ object: 1 })), TypeError);
    assert.throws(() => makeCore(withQuota({ objects: 1, extra: 1 })), TypeError);
  });

  // A present member is a whole number from 0 to Number.MAX_SAFE_INTEGER (record section 3); the stores have usage, so
  // only the value is under test.
  it("a member that is not a whole number from 0 to MAX_SAFE_INTEGER is refused, for each member", () => {
    const m = withUsage();
    for (const key of ["objects", "objectBytes", "verbs", "verbBytes"]) {
      for (const bad of [
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
        "10",
        null,
      ]) {
        assert.throws(
          () => makeCore({ ...withQuota({ [key]: bad }), ...m }),
          TypeError,
          `${key}: ${String(bad)}`,
        );
      }
      makeCore({ ...withQuota({ [key]: 0 }), ...m });
      makeCore({ ...withQuota({ [key]: Number.MAX_SAFE_INTEGER }), ...m });
    }
  });

  it("ownerQuota that is not a plain object is refused with a TypeError", () => {
    const m = withUsage();
    for (const bad of [5, [], "objects", true]) {
      assert.throws(() => makeCore({ ...withQuota(bad), ...m }), TypeError, JSON.stringify(bad));
    }
  });

  it("the option is read once: changing the object after createCore changes no cap", async () => {
    const q: Record<string, number> = { objects: 1 };
    const r = quotaRig(q);
    q.objects = 100;
    q.verbs = 0;
    assert.equal((await putObj(r, "/pets/a", 9)).status, 201);
    await refusedQuota(await putObj(r, "/pets/b", 9), ["objects"]);
    assert.equal(
      (await deploy(r, ROUTE, { as: "alice" })).status,
      201,
      "a member added later is no cap",
    );
  });
  it("a cap on a store without usage is a TypeError, for each of the four members", () => {
    const m = withUsage();
    for (const cap of [{ objects: 1 }, { objectBytes: 1 }]) {
      assert.throws(
        () => makeCore({ ...withQuota(cap), ...m, objects: hidden(m.objects) }),
        TypeError,
        JSON.stringify(cap),
      );
    }
    for (const cap of [{ verbs: 1 }, { verbBytes: 1 }]) {
      assert.throws(
        () => makeCore({ ...withQuota(cap), ...m, verbs: hidden(m.verbs) }),
        TypeError,
        JSON.stringify(cap),
      );
    }
  });

  it("each store needs usage only for the caps that name it", () => {
    const m = withUsage();
    makeCore({ ...withQuota({ verbs: 1, verbBytes: 1 }), ...m, objects: hidden(m.objects) });
    makeCore({ ...withQuota({ objects: 1, objectBytes: 1 }), ...m, verbs: hidden(m.verbs) });
  });

  it("an object store served read-only needs no usage", () => {
    const m = withUsage();
    const readOnly = (s: ObjectStore): ObjectStore => {
      const {
        putObject: _p,
        deleteObject: _d,
        usage: _u,
        ...rest
      } = s as ObjectStore & {
        usage?: unknown;
      };
      return rest as ObjectStore;
    };
    makeCore({ ...withQuota({ objects: 1, objectBytes: 1 }), ...m, objects: readOnly(m.objects) });
  });

  // the guard that a store without usage still runs when no cap asks for it.
  it("no cap, or an empty ownerQuota, needs no usage on either store", () => {
    const m = withUsage();
    for (const over of [{}, withQuota(undefined), withQuota({})]) {
      makeCore({ ...over, objects: hidden(m.objects), verbs: hidden(m.verbs) });
    }
  });
  it("an absent member is no cap: a count cap alone leaves the bytes free", async () => {
    const r = quotaRig({ objects: 2 });
    assert.equal((await putObj(r, "/pets/a", 4000)).status, 201);
    assert.equal((await putObj(r, "/pets/b", 4000)).status, 201);
    await refusedQuota(await putObj(r, "/pets/c", 9), ["objects"]);
  });
  it("0 is a cap of zero", async () => {
    const r = quotaRig({ objects: 0 });
    await refusedQuota(await putObj(r, "/pets/a", 9), ["objects"]);
    assert.equal(await r.inner.getObject("/pets/a"), undefined, "nothing was written");
    const v = quotaRig({ verbs: 0 });
    await refusedQuota(await deploy(v, ROUTE, { as: "alice" }), ["verbs"]);
  });
});

// --- the refusal -------------------------------------------------------------------------------------------------

describe("ownerQuota: the refusal (ruling 6)", () => {
  it("a create past the object count is 429 quota, no Retry-After, one detail, no figures", async () => {
    const r = quotaRig({ objects: 1, objectBytes: 100000 });
    assert.equal((await putObj(r, "/pets/a", 9)).status, 201);
    await refusedQuota(await putObj(r, "/pets/b", 9), ["objects"]);
  });

  it("a write that crosses two dimensions has two details", async () => {
    const r = quotaRig({ objects: 1, objectBytes: 20 });
    assert.equal((await putObj(r, "/pets/a", 10)).status, 201);
    await refusedQuota(await putObj(r, "/pets/b", 30), ["objects", "objectBytes"]);
  });

  it("a replace that grows past the byte cap has one detail, and it names the bytes", async () => {
    const r = quotaRig({ objects: 100, objectBytes: 50 });
    assert.equal((await putObj(r, "/pets/a", 30)).status, 201);
    await refusedQuota(await putObj(r, "/pets/a", 60), ["objectBytes"]);
  });

  it("a deploy past the verb count, past the code bytes, and past both", async () => {
    const one = quotaRig({ verbs: 1, verbBytes: 100000 });
    assert.equal((await deploy(one, "pets/a:v", { as: "alice", src: src(10) })).status, 201);
    await refusedQuota(await deploy(one, "pets/b:v", { as: "alice", src: src(10) }), ["verbs"]);

    const bytes = quotaRig({ verbs: 100, verbBytes: 20 });
    await refusedQuota(await deploy(bytes, "pets/a:v", { as: "alice", src: src(30) }), [
      "verbBytes",
    ]);

    const both = quotaRig({ verbs: 1, verbBytes: 20 });
    assert.equal((await deploy(both, "pets/a:v", { as: "alice", src: src(10) })).status, 201);
    await refusedQuota(await deploy(both, "pets/b:v", { as: "alice", src: src(30) }), [
      "verbs",
      "verbBytes",
    ]);
  });
});

// --- which writes ------------------------------------------------------------------------------------------------

describe("ownerQuota: object writes (ruling 7)", () => {
  it("a create up to the cap is allowed and the next is refused; a delete makes room", async () => {
    const r = quotaRig({ objects: 2 });
    assert.equal((await putObj(r, "/pets/a", 9)).status, 201);
    assert.equal((await putObj(r, "/pets/b", 9)).status, 201);
    await refusedQuota(await putObj(r, "/pets/c", 9), ["objects"]);
    assert.ok(ok(await r.call("DELETE", "/pets/a", { as: "alice" })), "a delete is never refused");
    assert.equal((await putObj(r, "/pets/c", 9)).status, 201, "the delete freed a slot");
  });

  it("a byte total exactly at the cap is allowed, one byte over is refused", async () => {
    const r = quotaRig({ objectBytes: 40 });
    assert.equal((await putObj(r, "/pets/a", 40)).status, 201);
    await refusedQuota(await putObj(r, "/pets/b", 9), ["objectBytes"]);
    await refusedQuota(await putObj(r, "/pets/a", 41), ["objectBytes"]);
    assert.equal((await putObj(r, "/pets/a", 40)).status, 200, "a same-size replace grows nothing");
  });

  it("a refused write changes nothing that is stored", async () => {
    const r = quotaRig({ objectBytes: 40 });
    await putObj(r, "/pets/a", 40);
    const before = await r.inner.getObject("/pets/a");
    await refusedQuota(await putObj(r, "/pets/a", 80), ["objectBytes"]);
    assert.deepEqual(await r.inner.getObject("/pets/a"), before);
  });

  it("an owner over its caps can still shrink and delete, and a growth that stays over is refused", async () => {
    const r = quotaRig({ objects: 2, objectBytes: 50 });
    for (const p of ["/pets/a", "/pets/b", "/pets/c"])
      await r.plant(p, "alice", { s: "x".repeat(32) });
    // alice holds 3 objects, over a cap of 2; every write below is judged on what it adds
    assert.equal((await putObj(r, "/pets/a", 20)).status, 200, "a shrink");
    await refusedQuota(await putObj(r, "/pets/b", 41), ["objectBytes"]);
    assert.ok(ok(await r.call("DELETE", "/pets/c", { as: "alice" })), "a delete");
    // 2 objects and 60 bytes remain: the create takes the count to 3 and the bytes to 69, so both are crossed
    await refusedQuota(await putObj(r, "/pets/d", 9), ["objects", "objectBytes"]);
  });

  it("the stored owner is charged, not the caller: bob growing alice's object is refused on alice's cap", async () => {
    const r = quotaRig({ objectBytes: 100 });
    await r.plant("/pets/a", "alice", { s: "x".repeat(52) });
    // charged to bob, the growth of 70 fits a cap of 100; charged to alice, the total of 130 does not
    await refusedQuota(await putObj(r, "/pets/a", 130, "bob"), ["objectBytes"]);
    assert.equal(
      (await putObj(r, "/pets/a", 90, "bob")).status,
      200,
      "within alice's cap, bob's write lands",
    );
    assert.equal(
      (await putObj(r, "/pets/bobs", 100, "bob")).status,
      201,
      "bob's own figure was not charged",
    );
  });

  it("anonymous writes share the null owner and leave an authenticated owner's figure alone", async () => {
    const r = quotaRig({ objects: 1 }, { configured: false });
    assert.equal((await putObj(r, "/pets/x", 9, null)).status, 201);
    assert.equal((await putObj(r, "/pets/y", 9, "alice")).status, 201, "alice has her own figure");
    await refusedQuota(await putObj(r, "/pets/z", 9, null), ["objects"]);
  });

  // The record of a shared declaration has no owner to charge. The refused create in the same rig proves the cap is live.
  it("a /@shared record is exempt: a verb sets a shared name at a cap of zero", async () => {
    const decls = [{ pattern: "a/{id}", name: "count", scope: "shared", acl: PUB }];
    const objSeen: Seen = [];
    const tracked = trackedObjects(objSeen);
    const r = objectRig({
      dataProperties: decls,
      ownerQuota: { objects: 0, objectBytes: 0 },
      objects: tracked.wrap,
    });
    await seed(r.inner, "/a/1", { policy: PUB, members: { n: 0 } });
    r.use((o) => o.set?.("count", { tag: "json", val: "5" }));
    await put(r, "a/1:v");
    assert.equal((await run(r, "a/1:v")).status, 200);
    assert.deepEqual((await r.inner.getObject("/@shared/a/{id}"))?.members, { count: 5 });
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
    await refusedQuota(await r.call("PUT", "/a/2", { as: "alice", body: bodyOf(9) }), [
      "objects",
      "objectBytes",
    ]);
  });
});

describe("ownerQuota: verb writes (ruling 5)", () => {
  const redeploy = (r: Rig, n: number) => putCode(r, VERB, { as: "alice", src: src(n) });
  it("a redeploy that grows past the code cap is refused; a shrink and a delete are not", async () => {
    const r = quotaRig({ verbBytes: 30 });
    assert.equal((await deploy(r, ROUTE, { as: "alice", src: src(30) })).status, 201);
    await refusedQuota(await redeploy(r, 31), ["verbBytes"]);
    assert.equal(ok(await redeploy(r, 10)), true, "a shrink");
    assert.equal(ok(await redeploy(r, 30)), true, "back to the cap exactly");
    assert.ok(ok(await r.call("DELETE", `${VERB}/code`, { as: "alice" })), "a delete");
    assert.equal(
      (await deploy(r, ROUTE, { as: "alice", src: src(30) })).status,
      201,
      "the delete freed room",
    );
  });

  it("an owner already over the verb count can still redeploy smaller code", async () => {
    const r = quotaRig({ verbs: 1 });
    await deploy(r, "pets/a:v", { as: "alice", src: src(10) });
    // a second record beside the first, written through the store as a cap lowered after the fact leaves it
    const w = await r.innerVerbs.put?.(
      {
        pattern: "pets/b",
        name: "v",
        declarations: { kind: "action" },
        owner: "alice",
        lang: "text/javascript",
        code: enc(src(10)),
      },
      null,
    );
    assert.equal(typeof w, "string");
    assert.equal(ok(await putCode(r, "/pets/a:v", { as: "alice", src: src(5) })), true);
    await refusedQuota(await deploy(r, "pets/c:v", { as: "alice", src: src(5) }), ["verbs"]);
  });

  // The artifact a wasm deploy builds is larger than its component and is not counted. The refused second deploy in
  // the same rig proves the cap is live.
  it("the built artifact is not counted: a wasm deploy at the code cap exactly is created", async () => {
    const wasm = fakeWasm(() => envelope({ artifact: new Uint8Array(5000) }));
    const verbSeen: Seen = [];
    const r = wasmRig({
      wasm,
      objectBinding: "implicit",
      noAnchors: true,
      ownerQuota: { verbBytes: COMPONENT.length },
      verbs: withVerbUsage(verbSeen),
    });
    assert.equal((await deployWasm(r, "pets/a:v")).status, 201);
    assert.equal(wasm.compiles.length, 1, "the build ran (the intercept fired)");
    await refusedQuota(await deployWasm(r, "pets/b:v"), ["verbBytes"]);
  });
});

// --- the usage read ----------------------------------------------------------------------------------------------

describe("ownerQuota: the usage read (ruling 8)", () => {
  it("a growing object write reads the charged owner's usage once, with the request's signal", async () => {
    const r = quotaRig({ objects: 10, objectBytes: 10000 });
    assert.equal((await putObj(r, "/pets/a", 20)).status, 201);
    assert.equal(r.objSeen.length, 1, "one read though two dimensions are capped");
    assert.equal(r.objSeen[0]?.owner, "alice");
    assert.ok(r.objSeen[0]?.signal instanceof AbortSignal, "the read takes the call's signal");
    assert.equal((await putObj(r, "/pets/a", 40)).status, 200);
    assert.equal(r.objSeen.length, 2, "a replace that grows reads once");
    assert.equal(r.verbSeen.length, 0, "an object write reads no verb usage");
  });

  it("a growing deploy reads the verb store once and the object store not at all", async () => {
    const r = quotaRig({ verbs: 10, verbBytes: 10000 });
    assert.equal((await deploy(r, ROUTE, { as: "alice", src: src(10) })).status, 201);
    assert.equal(r.verbSeen.length, 1);
    assert.equal(r.verbSeen[0]?.owner, "alice");
    assert.ok(r.verbSeen[0]?.signal instanceof AbortSignal);
    assert.equal(r.objSeen.length, 0);
    assert.equal(ok(await putCode(r, VERB, { as: "alice", src: src(20) })), true);
    assert.equal(r.verbSeen.length, 2, "a redeploy that grows reads once");
  });

  it("a write on a dimension with no cap reads nothing", async () => {
    const r = quotaRig({ verbs: 10 });
    assert.equal((await putObj(r, "/pets/a", 20)).status, 201);
    assert.equal(r.objSeen.length, 0);
    const o = quotaRig({ objects: 10 });
    assert.equal((await deploy(o, ROUTE, { as: "alice", src: src(10) })).status, 201);
    assert.equal(o.verbSeen.length, 0);
  });

  it("a write that does not grow reads nothing: a shrink, a same-size replace, a delete, a verb shrink", async () => {
    const r = quotaRig({ objects: 10, objectBytes: 10000, verbs: 10, verbBytes: 10000 });
    await putObj(r, "/pets/a", 40);
    await deploy(r, ROUTE, { as: "alice", src: src(40) });
    const [o, v] = [r.objSeen.length, r.verbSeen.length];
    assert.equal(o, 1, "the creating write read once (the intercept fired)");
    assert.equal(v, 1, "the creating deploy read once (the intercept fired)");
    assert.equal((await putObj(r, "/pets/a", 20)).status, 200);
    assert.equal((await putObj(r, "/pets/a", 20)).status, 200);
    assert.ok(ok(await putCode(r, VERB, { as: "alice", src: src(10) })));
    assert.ok(ok(await r.call("DELETE", "/pets/a", { as: "alice" })));
    assert.ok(ok(await r.call("DELETE", `${VERB}/code`, { as: "alice" })));
    assert.equal(r.objSeen.length, o);
    assert.equal(r.verbSeen.length, v);
  });

  // with no ownerQuota a store's usage is never asked.
  it("no ownerQuota reads nothing", async () => {
    const r = quotaRig(undefined);
    await putObj(r, "/pets/a", 20);
    await deploy(r, ROUTE, { as: "alice", src: src(10) });
    assert.equal(r.objSeen.length + r.verbSeen.length, 0);
  });
  // The read settles only when its signal aborts, so the deadline is what ends it and no wall clock is waited on.
  it("a read that outlives the request deadline is 504 and nothing is written", async (t) => {
    const c = clock(t);
    const seen: { signal?: AbortSignal }[] = [];
    const tracked = trackedObjects([]);
    const r = rig({
      objectBinding: "implicit",
      noAnchors: true,
      requestTimeoutMs: MS,
      ownerQuota: { objects: 5 },
      objects: (inner) => {
        const base = asyncStore(tracked.wrap(inner));
        return Object.assign(base, {
          usage: (_o: string | null, opts?: { signal?: AbortSignal }) => {
            seen.push({ ...(opts?.signal ? { signal: opts.signal } : {}) });
            return new Promise((_, no) => {
              opts?.signal?.addEventListener("abort", () => no(opts.signal?.reason), {
                once: true,
              });
            });
          },
        });
      },
    });
    const p = putObj(r, "/pets/a", 9);
    await until(() => seen.length > 0, "the usage read");
    await c.advance(MS - 1);
    assert.equal(seen[0]?.signal?.aborted, false, "the read is live until the deadline");
    await c.advance(1);
    assert.equal((await answeredAfter(p)).status, 504);
    assert.equal(seen.length, 1, "one read was made");
    const why = seen[0]?.signal?.reason as Error | undefined;
    assert.equal(why?.name, "TimeoutError", "the deadline aborted the read's signal");
    assert.equal(await r.inner.getObject("/pets/a"), undefined, "nothing was written");
  });
});

// --- deploys under strict binding, and what a refused deploy leaves --------------------------------------------------

const versionOf = async (r: Rig, path: string) => (await r.inner.getObject(path))?.version;
const codeOf = (rec: { code: Uint8Array } | undefined) => Array.from(rec?.code ?? []);

// Strict binding deploys through putBound, the default once a principal provider is configured.
for (const strict of [false, true]) {
  describe(`ownerQuota: deploys under ${strict ? "strict" : "implicit"} binding (ruling 5)`, () => {
    const mk = (caps: unknown) =>
      strict ? quotaRig(caps, { objectBinding: "strict", noAnchors: false }) : quotaRig(caps);

    it("a create past the count, a create past the bytes and a growing redeploy are 429 and change nothing", async () => {
      // the object caps are set too, so a read of the object store would show in objSeen
      const r = mk({ verbs: 1, verbBytes: 30, objects: 100, objectBytes: 100000 });
      if (strict) for (const p of ["/pets/a", "/pets/b", "/pets/c"]) await r.plant(p, "alice", {});
      const a0 = strict ? await versionOf(r, "/pets/a") : undefined;
      assert.equal((await deploy(r, "pets/a:v", { as: "alice", src: src(10) })).status, 201);
      if (strict) {
        assert.notEqual(
          await versionOf(r, "/pets/a"),
          a0,
          "the deploy bumped its anchor (so the anchors are tracked)",
        );
      }
      const held = await r.innerVerbs.get("pets/a", "v");
      assert.ok(held);
      const [a1, b1, c1] = await Promise.all(
        ["/pets/a", "/pets/b", "/pets/c"].map((p) => versionOf(r, p)),
      );

      await refusedQuota(await deploy(r, "pets/b:v", { as: "alice", src: src(10) }), ["verbs"]);
      await refusedQuota(await deploy(r, "pets/c:v", { as: "alice", src: src(31) }), [
        "verbs",
        "verbBytes",
      ]);
      await refusedQuota(await putCode(r, "/pets/a:v", { as: "alice", src: src(31) }), [
        "verbBytes",
      ]);

      assert.equal(
        await r.innerVerbs.get("pets/b", "v"),
        undefined,
        "a refused create stores nothing",
      );
      assert.equal(await r.innerVerbs.get("pets/c", "v"), undefined);
      const after = await r.innerVerbs.get("pets/a", "v");
      assert.equal(after?.version, held.version, "a refused redeploy keeps the record's version");
      assert.deepEqual(codeOf(after), codeOf(held), "and its code");
      if (strict) {
        const now = await Promise.all(
          ["/pets/a", "/pets/b", "/pets/c"].map((p) => versionOf(r, p)),
        );
        assert.deepEqual(now, [a1, b1, c1], "no anchor was bumped by a refused deploy");
      }
      assert.equal(r.objSeen.length, 0, "a deploy reads nothing on the object store");
      assert.ok(r.verbSeen.length >= 3, "the verb store was read (the intercept fired)");
    });

    it("a redeploy that does not grow, and the first deploy at the exact caps, are allowed", async () => {
      const r = mk({ verbs: 1, verbBytes: 30 });
      assert.equal((await deploy(r, "pets/a:v", { as: "alice", src: src(30) })).status, 201);
      assert.equal(ok(await putCode(r, "/pets/a:v", { as: "alice", src: src(30) })), true);
      assert.equal(ok(await putCode(r, "/pets/a:v", { as: "alice", src: src(5) })), true);
    });
  });
}

describe("ownerQuota: a redeploy by a write-grantee is charged to the verb's owner", () => {
  it("is refused on the owner's figure, whichever route it takes, while the grantee's own figure is free", async () => {
    const r = quotaRig({ verbBytes: 40 });
    assert.equal((await deploy(r, ROUTE, { as: "alice", src: src(30) })).status, 201);
    const grant = await r.call("PUT", `${VERB}/policy`, {
      as: "alice",
      body: { write: ["sub:bob"] },
    });
    assert.ok(ok(grant), "bob may write alice's verb");
    const held = await r.innerVerbs.get("animals/dogs/fido", "noise");
    const reads = r.verbSeen.length;
    // charged to alice, 30 and a growth of 15 is 45, over 40; charged to bob, the growth of 15 fits
    await refusedQuota(await putCode(r, VERB, { as: "bob", src: src(45) }), ["verbBytes"]);
    await refusedQuota(await deploy(r, ROUTE, { as: "bob", src: src(45) }), ["verbBytes"]);
    assert.ok(r.verbSeen.length > reads, "usage was read (the intercept fired)");
    for (const seen of r.verbSeen.slice(reads)) assert.equal(seen.owner, "alice");
    const after = await r.innerVerbs.get("animals/dogs/fido", "noise");
    assert.equal(after?.version, held?.version, "nothing was written");
    assert.equal(
      ok(await putCode(r, VERB, { as: "bob", src: src(35) })),
      true,
      "within alice's cap it lands",
    );
    assert.equal(
      (await deploy(r, "pets/bob:v", { as: "bob", src: src(40) })).status,
      201,
      "bob's own figure was not charged",
    );
  });
});

// --- the verb tier's object writes -------------------------------------------------------------------------------

// An object rig for verbs, with the caps and a usage on the object store.
function verbRig(ownerQuota: unknown, over: Parameters<typeof objectRig>[0] = {}) {
  const objSeen: Seen = [];
  const tracked = trackedObjects(objSeen);
  const r = objectRig({ ownerQuota, objects: tracked.wrap, ...over });
  return Object.assign(r, {
    objSeen,
    plant: async (
      path: string,
      owner: string | null,
      members: Record<string, unknown>,
      policy: Record<string, string[]> = PUB,
    ) => {
      const v = await tracked.put(r.inner, path, { owner, policy, members });
      assert.equal(typeof v, "string", "the plant wins");
    },
  });
}
const caught = (write: (o: Obj) => unknown) => async (o: Obj) =>
  (await refusal(() => write(o))).code;

describe("ownerQuota: the verb tier's object writes (ruling 7)", () => {
  const creates: [string, (o: Obj) => unknown][] = [
    ["setAt", (o) => o.setAt?.("pets/b", "k", text("x"))],
    ["setAtIf", (o) => o.setAtIf?.("pets/b", "k", text("x"), undefined)],
  ];
  for (const [what, write] of creates) {
    it(
      what +
        " that creates at the count cap: the verb sees quota, uncaught it is 429, nothing is stored",
      async () => {
        const mk = async (cap: number) => {
          const r = verbRig({ objects: cap });
          await r.plant("/a/1", "alice", { n: 1 });
          await put(r, "a/1:v");
          return r;
        };
        const free = await mk(2);
        free.use(caught(write));
        assert.equal((await run(free, "a/1:v")).out, "ok", "control: with room it is written");
        assert.ok(await free.inner.getObject("/pets/b"));

        const r = await mk(1);
        r.use(caught(write));
        const seen = await run(r, "a/1:v");
        assert.equal(seen.status, 200);
        assert.equal(seen.out, "quota");
        assert.equal(await r.inner.getObject("/pets/b"), undefined, "nothing was stored");
        r.use(async (o) => {
          await write(o);
          return "done";
        });
        await refusedQuota((await run(r, "a/1:v")).res, ["objects"]);
        assert.equal(await r.inner.getObject("/pets/b"), undefined);
        assert.equal(r.imports().length, 2, "the verb ran twice (the intercept fired)");
      },
    );
  }

  // A composed child's refusal that its parent lets out reaches the caller as the same body a direct frame gives.
  const composed = [
    ["one dimension", { objects: 50, objectBytes: 10 }, ["objectBytes"]],
    ["two dimensions", { objects: 1, objectBytes: 10 }, ["objects", "objectBytes"]],
  ] as const;
  for (const [label, caps, dims] of composed) {
    it(`a child's quota refusal crossing ${label} that the parent lets out is the caller's 429 quota`, async () => {
      const r = verbRig(caps);
      await r.plant("/a/1", "alice", { n: 1 });
      await put(r, "a/1:parent", { query: "calls=a%2F1%3Achild" });
      await put(r, "a/1:child");
      let child = 0;
      r.use(async (o, c) => {
        if (new TextDecoder().decode(c.input) === "x") {
          const imports = c.opts.imports as {
            compose: { invoke: (route: string, input: Uint8Array, call: object) => unknown };
          };
          return imports.compose.invoke("a/1:child", enc("child"), {
            remainingMs: c.opts.deadlineMs,
          });
        }
        child++;
        return o.setAt?.("pets/b", "k", text("x"));
      });
      const res = await run(r, "a/1:parent");
      assert.equal(child, 1, "the child ran and wrote (the intercept fired)");
      await refusedQuota(res.res, [...dims]);
      assert.equal(await r.inner.getObject("/pets/b"), undefined, "nothing was stored");
    });
  }

  it("a held set that grows the bound object past the byte cap is 429 at the commit; earlier paths of the commit stay", async () => {
    const r = verbRig({ objectBytes: 30 }, { http: true });
    await r.plant("/a/1", "alice", { n: 1 });
    await r.plant("/x/y", "alice", { n: 1 });
    r.use(async (o) => {
      await o.set?.("m", text("1"));
      await o.setAt?.("x/y", "v", text("z".repeat(40)));
      return "done";
    });
    assert.equal((await deploy(r, "a/1:h", { as: "alice", query: "http=true" })).status, 201);
    const res = await run(r, "a/1:h");
    await refusedQuota(res.res, ["objectBytes"]);
    assert.deepEqual(
      (await r.inner.getObject("/a/1"))?.members,
      { n: 1, m: "1" },
      "the earlier path stays",
    );
    assert.deepEqual(
      (await r.inner.getObject("/x/y"))?.members,
      { n: 1 },
      "the refused path is not written",
    );
    assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
  });

  it("a write-grantee's setAt on another owner's object is charged to that owner", async () => {
    const r = verbRig({ objectBytes: 100 });
    await r.plant("/pets/a", "alice", { s: "x".repeat(52) }); // 60 bytes
    const grow = (n: number) => caught((o) => o.setAt?.("pets/a", "t", text("y".repeat(n))));
    await putPublic(r, "z:v");
    // a growth of 67 fits a cap of 100 charged to bob, and alice's total of 127 does not
    r.use(grow(60));
    assert.equal((await run(r, "z:v", "bob")).out, "quota");
    assert.deepEqual((await r.inner.getObject("/pets/a"))?.members, { s: "x".repeat(52) });
    assert.ok(r.objSeen.length >= 1, "usage was read (the intercept fired)");
    for (const seen of r.objSeen) assert.equal(seen.owner, "alice");
    r.use(grow(10));
    assert.equal((await run(r, "z:v", "bob")).out, "ok", "a growth that fits alice's cap lands");
    r.use(caught((o) => o.setAt?.("pets/bobs", "k", text("q".repeat(80)))));
    assert.equal((await run(r, "z:v", "bob")).out, "ok", "bob's own figure was not charged");
  });

  it("held creates share one reading at the call, the commit reads once for each growing path, and none otherwise", async () => {
    const r = verbRig({ objects: 100, objectBytes: 10000 }, { http: true });
    await r.plant("/a/1", "alice", { n: 1 });
    await r.plant("/x/w", "alice", { k: "a long value to shrink" });
    r.use(async (o) => {
      await o.set?.("m", text("1"));
      await o.setAt?.("x/y", "v", text("1"));
      await o.setAt?.("x/z", "v", text("1"));
      await o.setAt?.("x/w", "k", text("s"));
      return "done";
    });
    assert.equal((await deploy(r, "a/1:h", { as: "alice", query: "http=true" })).status, 201);
    const res = await run(r, "a/1:h");
    assert.equal(res.status, 200, JSON.stringify(res.out));
    assert.equal((await r.inner.getObject("/x/z"))?.members?.v, "1", "the commit wrote");
    assert.equal(
      r.objSeen.length,
      4,
      "one for the two creates at the call; at the commit the bound set and two creates, and none for the shrink",
    );
    for (const seen of r.objSeen) assert.equal(seen.owner, "alice");
  });
});

// --- a hidden object and a free path answer alike ----------------------------------------------------------------

describe("ownerQuota: 429 against 404 tells a hidden object from an absent one by nothing (record section 8)", () => {
  const HIDDEN = { read: ["owner"], write: ["owner"] };

  for (const cap of [1, 0]) {
    it(
      "PUT by a caller whose figure is full answers a hidden path and a free path alike, at a cap of " +
        cap,
      async () => {
        const full = quotaRig({ objects: cap });
        if (cap === 1) await full.plant("/pets/b0", "bob", { n: 1 });
        await full.plant("/pets/a", "alice", { n: 1 }, HIDDEN);
        const hidden = await refusedQuota(await putObj(full, "/pets/a", 9, "bob"), ["objects"]);
        const free = await refusedQuota(await putObj(full, "/pets/zz", 9, "bob"), ["objects"]);
        assert.deepEqual(hidden.errors, free.errors, "the same details");
        assert.equal(await full.inner.getObject("/pets/zz"), undefined);
        assert.deepEqual((await full.inner.getObject("/pets/a"))?.members, { n: 1 });

        // control: below the cap the hidden object is 404 and the free path is created
        const room = quotaRig({ objects: cap + 5 });
        await room.plant("/pets/a", "alice", { n: 1 }, HIDDEN);
        await assertProblem(await putObj(room, "/pets/a", 9, "bob"), 404, "not-found");
        assert.equal((await putObj(room, "/pets/zz", 9, "bob")).status, 201);
      },
    );
  }

  // The free path charges the caller; a hidden object's owner must not move the answer (it would be an oracle on them).
  it("PUT is charged to the caller, never to the hidden object's owner", async () => {
    // Only the caller is full: both paths are 429.
    const callerFull = quotaRig({ objects: 2 });
    await callerFull.plant("/pets/b0", "bob", { n: 1 });
    await callerFull.plant("/pets/b1", "bob", { n: 1 });
    await callerFull.plant("/pets/a", "alice", { n: 1 }, HIDDEN);
    await refusedQuota(await putObj(callerFull, "/pets/a", 9, "bob"), ["objects"]);
    await refusedQuota(await putObj(callerFull, "/pets/zz", 9, "bob"), ["objects"]);

    // Only the hidden object's owner is full: the hidden path is 404 and a free path creates.
    const ownerFull = quotaRig({ objects: 2 });
    await ownerFull.plant("/pets/a", "alice", { n: 1 }, HIDDEN);
    await ownerFull.plant("/pets/a2", "alice", { n: 1 });
    await assertProblem(await putObj(ownerFull, "/pets/a", 9, "bob"), 404, "not-found");
    assert.equal((await putObj(ownerFull, "/pets/zz", 9, "bob")).status, 201);
  });

  it("setAt by a caller whose figure is full answers a hidden path and a free path alike", async () => {
    const both = async (cap: number) => {
      const r = verbRig({ objects: cap });
      await r.plant("/pets/b0", "bob", { n: 1 });
      await r.plant("/pets/a", "alice", { n: 1 }, HIDDEN);
      r.use(async (o) => [
        await caught((x) => x.setAt?.("pets/a", "k", text("x")))(o),
        await caught((x) => x.setAt?.("pets/zz", "k", text("x")))(o),
      ]);
      await putPublic(r, "z:v");
      const res = await run(r, "z:v", "bob");
      assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
      return res.out;
    };
    assert.deepEqual(await both(1), ["quota", "quota"]);
    assert.deepEqual(
      await both(5),
      ["not-found", "ok"],
      "control: below the cap they differ as before",
    );
  });
});

// --- the order of refusals ---------------------------------------------------------------------------------------

describe("ownerQuota: a 429 never replaces another refusal (record section 8)", () => {
  // Every dimension is full for everyone, so a write that was not refused earlier would be 429.
  const FULL = { objects: 0, objectBytes: 0, verbs: 0, verbBytes: 0 };
  const live = async (r: Rig) =>
    refusedQuota(await putObj(r, "/pets/live", 9), ["objects", "objectBytes"]);

  it("an anonymous write on an authenticated core is 401", async () => {
    const r = quotaRig(FULL);
    await assertProblem(await r.call("PUT", "/pets/a", { body: { n: 1 } }), 401, "unauthorized");
    await assertProblem(await deploy(r, ROUTE), 401, "unauthorized");
    await live(r);
  });

  it("a caller who may not write is 403, for an object and for a verb", async () => {
    const r = quotaRig(FULL);
    await r.plant("/pets/a", "alice", { n: 1 }, { read: ["public"], write: ["owner"] });
    await assertProblem(await putObj(r, "/pets/a", 60, "bob"), 403, "forbidden");
    await refusedQuota(await putObj(r, "/pets/a", 60, "alice"), ["objectBytes"]);
    const w = await r.innerVerbs.put?.(
      {
        pattern: "pets/a",
        name: "v",
        declarations: { kind: "action" },
        owner: "alice",
        lang: "text/javascript",
        code: enc(src(5)),
      },
      null,
    );
    assert.equal(typeof w, "string");
    await assertProblem(
      await putCode(r, "/pets/a:v", { as: "bob", src: src(50) }),
      403,
      "forbidden",
    );
    await refusedQuota(await putCode(r, "/pets/a:v", { as: "alice", src: src(50) }), ["verbBytes"]);
  });

  it("a stale If-Match is 412", async () => {
    const r = quotaRig(FULL);
    await r.plant("/pets/a", "alice", { n: 1 });
    const stale = { "if-match": '"stale"' };
    const res = await r.call("PUT", "/pets/a", { as: "alice", body: bodyOf(60), headers: stale });
    await assertProblem(res, 412, "precondition-failed");
    await refusedQuota(await putObj(r, "/pets/a", 60), ["objectBytes"]);
  });

  it("a body over maxObjectBytes is 413", async () => {
    const r = quotaRig(FULL, { maxObjectBytes: 50 });
    await assertProblem(await putObj(r, "/pets/a", 80), 413, "object-too-large");
    await refusedQuota(await putObj(r, "/pets/a", 40), ["objects", "objectBytes"]);
  });

  it("a write to a final member is 409 property-final", async () => {
    const r = quotaRig(FULL, { dataProperties: [{ pattern: "pets", name: "tag", final: true }] });
    await r.plant("/pets/fido", "alice", { tag: "t" });
    const grow = (body: Record<string, unknown>) =>
      r.call("PUT", "/pets/fido", { as: "alice", body });
    await assertProblem(await grow({ tag: "u", pad: "x".repeat(40) }), 409, "property-final");
    await refusedQuota(await grow({ pad: "x".repeat(40) }), ["objectBytes"]);
  });

  it("a create above another principal's object is 409 ancestor-claim", async () => {
    const r = quotaRig(FULL, { objectBinding: "strict" });
    await seed(r.inner, "/zoo/rex", { owner: "bob" });
    await assertProblem(await putObj(r, "/zoo", 9), 409, "ancestor-claim");
    await live(r);
  });

  it("a source the runner refuses is 422 invalid-source", async () => {
    const runner = Object.assign(stubRunner(), {
      preempts: true,
      heapCap: true,
      validate: (code: string) =>
        Promise.resolve(
          code === "bad"
            ? { ok: false, error: { code: "syntax-error", message: "nope", minted: true } }
            : { ok: true },
        ),
    });
    const r = quotaRig(FULL, { runner: runner as CoreOptions["runner"] });
    await assertProblem(await deploy(r, ROUTE, { as: "alice", src: "bad" }), 422, "invalid-source");
    await refusedQuota(await deploy(r, ROUTE, { as: "alice", src: "good" }), [
      "verbs",
      "verbBytes",
    ]);
  });
});

// --- discovery ---------------------------------------------------------------------------------------------------

describe("ownerQuota: discovery (ruling 2)", () => {
  it("is byte-identical with and without the caps", async () => {
    const [plain, capped] = [
      quotaRig(undefined),
      quotaRig({ objects: 0, objectBytes: 0, verbs: 0, verbBytes: 0 }),
    ];
    await refusedQuota(await putObj(capped, "/pets/a", 9), ["objects", "objectBytes"]);
    const [a, b] = await Promise.all([discovery(plain, "alice"), discovery(capped, "alice")]);
    assert.equal(a.status, 200);
    assert.equal(await b.text(), await a.text());
    for (const h of ["etag", "content-type"]) assert.equal(b.headers.get(h), a.headers.get(h), h);
  });
});

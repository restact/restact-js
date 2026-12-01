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
import { bodyOf, ok, type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { deploy, discovery, putCode, ROUTE, VERB } from "./deploy.helpers.ts";
import { assertProblem, makeCore } from "./helpers.ts";
import { put } from "./invoke.helpers.ts";
import { asyncStore, objectRig, run } from "./object.helpers.ts";
import { COMPONENT, deployWasm, envelope, fakeWasm, wasmRig } from "./wasm.helpers.ts";

const PUB = { read: ["public"], write: ["public"] };
const enc = (s: string) => new TextEncoder().encode(s);

// Assumption the ruling leaves open: the refusal's per-dimension details are the `errors[].detail` strings, the shape
// `bad` gives other refusals, and the body carries nothing else beyond the RFC 9457 members and `detail`.
const BODY_KEYS = ["type", "title", "status", "restact_code", "detail", "errors"];
const detailsOf = (b: Record<string, unknown>) =>
  ((b.errors ?? []) as { detail?: unknown }[]).map((e) => String(e.detail));

async function refusedQuota(res: Response, dimensions: number) {
  const b = await assertProblem(res, 429, "quota");
  assert.equal(res.headers.get("retry-after"), null, "stored data does not expire: no Retry-After");
  const details = detailsOf(b);
  assert.equal(
    details.length,
    dimensions,
    `one detail per dimension crossed: ${JSON.stringify(b)}`,
  );
  assert.equal(new Set(details).size, details.length, "the details differ");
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
    plant: async (path: string, owner: string | null, members: Record<string, unknown>) => {
      const v = await tracked.put(r.inner, path, { owner, policy: PUB, members });
      assert.equal(typeof v, "string", "the plant wins");
    },
  });
}

const putObj = (r: Rig, path: string, bytes: number, as: string | null = "alice") =>
  r.call("PUT", path, { ...(as === null ? {} : { as }), body: bodyOf(bytes) });
const src = (n: number) => "a".repeat(n);

// --- the option --------------------------------------------------------------------------------------------------

describe("ownerQuota: the option (ADR 0033, rulings 3 and 4)", () => {
  // Fails on this head: createCore ignores an option it does not know, so nothing throws.
  it("an unknown member is refused with a TypeError", () => {
    assert.throws(() => makeCore(withQuota({ object: 1 })), TypeError);
    assert.throws(() => makeCore(withQuota({ objects: 1, extra: 1 })), TypeError);
  });

  // Not spelled out by the ruling; the record's section 3 says a present member is a whole number from 0 up.
  it("a member that is not a whole number from 0 is refused with a TypeError", () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10", null]) {
      assert.throws(() => makeCore(withQuota({ objects: bad })), TypeError, String(bad));
    }
  });

  // Fails on this head: nothing throws when the store lacks the method.
  it("a cap on a store without usage is a TypeError, for each of the four members", () => {
    const m = quotaRig(undefined);
    const objectsWithout = hidden(m.inner);
    const verbsWithout = hidden(m.innerVerbs);
    for (const cap of [{ objects: 1 }, { objectBytes: 1 }]) {
      assert.throws(
        () => makeCore({ ...withQuota(cap), objects: objectsWithout, verbs: m.innerVerbs }),
        TypeError,
        JSON.stringify(cap),
      );
    }
    for (const cap of [{ verbs: 1 }, { verbBytes: 1 }]) {
      assert.throws(
        () => makeCore({ ...withQuota(cap), objects: m.inner, verbs: verbsWithout }),
        TypeError,
        JSON.stringify(cap),
      );
    }
  });

  // Holds on this head too: the guard that a store without usage still runs when no cap asks for it.
  it("no cap, or an empty ownerQuota, needs no usage on either store", () => {
    const m = quotaRig(undefined);
    for (const over of [{}, withQuota(undefined), withQuota({})]) {
      makeCore({ ...over, objects: hidden(m.inner), verbs: hidden(m.innerVerbs) });
    }
  });

  // Fails on this head: the third create goes through.
  it("an absent member is no cap: a count cap alone leaves the bytes free", async () => {
    const r = quotaRig({ objects: 2 });
    assert.equal((await putObj(r, "/pets/a", 4000)).status, 201);
    assert.equal((await putObj(r, "/pets/b", 4000)).status, 201);
    await refusedQuota(await putObj(r, "/pets/c", 9), 1);
  });

  // Fails on this head: the first create goes through.
  it("0 is a cap of zero", async () => {
    const r = quotaRig({ objects: 0 });
    await refusedQuota(await putObj(r, "/pets/a", 9), 1);
    assert.equal(await r.inner.getObject("/pets/a"), undefined, "nothing was written");
    const v = quotaRig({ verbs: 0 });
    await refusedQuota(await deploy(v, ROUTE, { as: "alice" }), 1);
  });
});

// --- the refusal -------------------------------------------------------------------------------------------------

describe("ownerQuota: the refusal (ruling 6)", () => {
  // Each fails on this head: no write is refused.
  it("a create past the object count is 429 quota, no Retry-After, one detail, no figures", async () => {
    const r = quotaRig({ objects: 1, objectBytes: 100000 });
    assert.equal((await putObj(r, "/pets/a", 9)).status, 201);
    await refusedQuota(await putObj(r, "/pets/b", 9), 1);
  });

  it("a write that crosses two dimensions has two details", async () => {
    const r = quotaRig({ objects: 1, objectBytes: 20 });
    assert.equal((await putObj(r, "/pets/a", 10)).status, 201);
    await refusedQuota(await putObj(r, "/pets/b", 30), 2);
  });

  it("a replace that grows past the byte cap has one detail", async () => {
    const r = quotaRig({ objects: 100, objectBytes: 50 });
    assert.equal((await putObj(r, "/pets/a", 30)).status, 201);
    await refusedQuota(await putObj(r, "/pets/a", 60), 1);
  });

  it("a deploy past the verb count, past the code bytes, and past both", async () => {
    const one = quotaRig({ verbs: 1, verbBytes: 100000 });
    assert.equal((await deploy(one, "pets/a:v", { as: "alice", src: src(10) })).status, 201);
    await refusedQuota(await deploy(one, "pets/b:v", { as: "alice", src: src(10) }), 1);

    const bytes = quotaRig({ verbs: 100, verbBytes: 20 });
    await refusedQuota(await deploy(bytes, "pets/a:v", { as: "alice", src: src(30) }), 1);

    const both = quotaRig({ verbs: 1, verbBytes: 20 });
    assert.equal((await deploy(both, "pets/a:v", { as: "alice", src: src(10) })).status, 201);
    await refusedQuota(await deploy(both, "pets/b:v", { as: "alice", src: src(30) }), 2);
  });
});

// --- which writes ------------------------------------------------------------------------------------------------

describe("ownerQuota: object writes (ruling 7)", () => {
  // Fails on this head: the over-cap writes go through.
  it("a create up to the cap is allowed and the next is refused; a delete makes room", async () => {
    const r = quotaRig({ objects: 2 });
    assert.equal((await putObj(r, "/pets/a", 9)).status, 201);
    assert.equal((await putObj(r, "/pets/b", 9)).status, 201);
    await refusedQuota(await putObj(r, "/pets/c", 9), 1);
    assert.ok(ok(await r.call("DELETE", "/pets/a", { as: "alice" })), "a delete is never refused");
    assert.equal((await putObj(r, "/pets/c", 9)).status, 201, "the delete freed a slot");
  });

  it("a byte total exactly at the cap is allowed, one byte over is refused", async () => {
    const r = quotaRig({ objectBytes: 40 });
    assert.equal((await putObj(r, "/pets/a", 40)).status, 201);
    await refusedQuota(await putObj(r, "/pets/b", 9), 1);
    await refusedQuota(await putObj(r, "/pets/a", 41), 1);
    assert.equal((await putObj(r, "/pets/a", 40)).status, 200, "a same-size replace grows nothing");
  });

  it("a refused write changes nothing that is stored", async () => {
    const r = quotaRig({ objectBytes: 40 });
    await putObj(r, "/pets/a", 40);
    const before = await r.inner.getObject("/pets/a");
    await refusedQuota(await putObj(r, "/pets/a", 80), 1);
    assert.deepEqual(await r.inner.getObject("/pets/a"), before);
  });

  it("an owner over its caps can still shrink and delete, and a growth that stays over is refused", async () => {
    const r = quotaRig({ objects: 2, objectBytes: 50 });
    for (const p of ["/pets/a", "/pets/b", "/pets/c"])
      await r.plant(p, "alice", { s: "x".repeat(32) });
    // alice holds 3 objects, over a cap of 2; every write below is judged on what it adds
    assert.equal((await putObj(r, "/pets/a", 20)).status, 200, "a shrink");
    await refusedQuota(await putObj(r, "/pets/b", 41), 1);
    assert.ok(ok(await r.call("DELETE", "/pets/c", { as: "alice" })), "a delete");
    await refusedQuota(await putObj(r, "/pets/d", 9), 1);
  });

  it("the stored owner is charged, not the caller: bob growing alice's object is refused on alice's cap", async () => {
    const r = quotaRig({ objectBytes: 100 });
    await r.plant("/pets/a", "alice", { s: "x".repeat(52) });
    // 130 bytes: bob's growth of 70 would pass a cap of 100 charged to bob, and alice's total of 130 does not
    await refusedQuota(await putObj(r, "/pets/a", 130, "bob"), 1);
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
    await refusedQuota(await putObj(r, "/pets/z", 9, null), 1);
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
    await refusedQuota(await r.call("PUT", "/a/2", { as: "alice", body: bodyOf(9) }), 2);
  });
});

describe("ownerQuota: verb writes (ruling 5)", () => {
  const redeploy = (r: Rig, n: number) => putCode(r, VERB, { as: "alice", src: src(n) });

  // Fails on this head: the over-cap writes go through.
  it("a redeploy that grows past the code cap is refused; a shrink and a delete are not", async () => {
    const r = quotaRig({ verbBytes: 30 });
    assert.equal((await deploy(r, ROUTE, { as: "alice", src: src(30) })).status, 201);
    await refusedQuota(await redeploy(r, 31), 1);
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
    await refusedQuota(await deploy(r, "pets/c:v", { as: "alice", src: src(5) }), 1);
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
    await refusedQuota(await deployWasm(r, "pets/b:v"), 1);
  });
});

// --- the usage read ----------------------------------------------------------------------------------------------

describe("ownerQuota: the usage read (ruling 8)", () => {
  // Each fails on this head: usage is never called.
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

  // Holds on this head too: with no ownerQuota a store's usage is never asked.
  it("no ownerQuota reads nothing", async () => {
    const r = quotaRig(undefined);
    await putObj(r, "/pets/a", 20);
    await deploy(r, ROUTE, { as: "alice", src: src(10) });
    assert.equal(r.objSeen.length + r.verbSeen.length, 0);
  });

  // Fails on this head: the write succeeds, as no read is waited for.
  it("a read that outlives the request deadline is 504 and nothing is written", async () => {
    const seen: { signal?: AbortSignal }[] = [];
    const tracked = trackedObjects([]);
    const r = rig({
      objectBinding: "implicit",
      noAnchors: true,
      requestTimeoutMs: 50,
      ownerQuota: { objects: 5 },
      objects: (inner) => {
        const base = asyncStore(tracked.wrap(inner));
        return Object.assign(base, {
          usage: (_o: string | null, opts?: { signal?: AbortSignal }) => {
            seen.push({ ...(opts?.signal ? { signal: opts.signal } : {}) });
            return new Promise((f) => setTimeout(() => f({ objects: 0, bytes: 0 }), 400));
          },
        });
      },
    });
    const res = await putObj(r, "/pets/a", 9);
    assert.equal(res.status, 504);
    assert.equal(seen.length, 1, "the read was made (the intercept fired)");
    assert.equal(seen[0]?.signal?.aborted, true, "the signal is the request's, and it fired");
    assert.equal(await r.inner.getObject("/pets/a"), undefined, "nothing was written");
  });
});

// --- discovery ---------------------------------------------------------------------------------------------------

describe("ownerQuota: discovery (ruling 2)", () => {
  // Fails on this head only on the refused create in the rig with caps; the byte comparison itself holds now.
  it("is byte-identical with and without the caps", async () => {
    const [plain, capped] = [
      quotaRig(undefined),
      quotaRig({ objects: 0, objectBytes: 0, verbs: 0, verbBytes: 0 }),
    ];
    await refusedQuota(await putObj(capped, "/pets/a", 9), 2);
    const [a, b] = await Promise.all([discovery(plain, "alice"), discovery(capped, "alice")]);
    assert.equal(a.status, 200);
    assert.equal(await b.text(), await a.text());
    for (const h of ["etag", "content-type"]) assert.equal(b.headers.get(h), a.headers.get(h), h);
  });
});

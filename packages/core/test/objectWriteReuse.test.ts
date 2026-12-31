// What one object operation computes once: the state of a frame with no object import, the byte count of a proposed
// object, and the property rules of a path. Each count sits beside the behaviour that the reuse must not change.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EffectiveGrants } from "../src/grants.ts";
import { objectImport } from "../src/objectImport.ts";
import type { Settled } from "../src/settle.ts";
import type { ObjectStore, Principal, Stored, VerbRecord } from "../src/types.ts";
import type { VerbsCtx } from "../src/verbs.ts";
import { type Rig, rig, seed } from "./dataPlane.helpers.ts";
import { putPublic } from "./invoke.helpers.ts";
import { asyncStore, type Fn, fail, objectRig, refusal, run, text } from "./object.helpers.ts";
import { backendOf } from "./secrets.helpers.ts";
import { pipeRig, ready, send } from "./webhookPipeline.helpers.ts";

const PUB = { read: ["public"], write: ["public"] };
const sizeOf = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

// --- a frame with no object import -------------------------------------------------------------------------------

const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };
const record = new Map<string, Settled>();
const frame = (object: "none" | "read" | "full") =>
  objectImport(
    { grants: {}, dl: { expired: () => false } } as unknown as VerbsCtx,
    { declarations: { kind: "action" } } as unknown as VerbRecord,
    { object, withheld: { compose: false, object: false } } as unknown as EffectiveGrants,
    record,
    "x/y",
    ALICE,
    () => Number.POSITIVE_INFINITY,
    false,
    { n: 0 },
  );

// How many maps and text encoders `fn` constructs.
function constructed(fn: () => void) {
  const real = { Map: globalThis.Map, TextEncoder: globalThis.TextEncoder };
  const n = { maps: 0, encoders: 0 };
  globalThis.Map = class<K, V> extends real.Map<K, V> {
    constructor(it?: Iterable<readonly [K, V]> | null) {
      super(it);
      n.maps++;
    }
  } as MapConstructor;
  globalThis.TextEncoder = class extends real.TextEncoder {
    constructor() {
      super();
      n.encoders++;
    }
  };
  try {
    fn();
  } finally {
    Object.assign(globalThis, real);
  }
  return n;
}

describe("a frame whose object grant is none", () => {
  it("constructs no buffer", () => {
    const n = constructed(() => {
      for (let i = 0; i < 1000; i++) frame("none");
    });
    assert.deepEqual(n, { maps: 0, encoders: 0 });
  });

  it("supplies nothing, holds nothing and refuses nothing", async () => {
    const f = frame("none");
    assert.deepEqual(Object.keys(f.imports), []);
    assert.equal(f.stop(), undefined);
    assert.equal(f.lostAnswer(), undefined);
    assert.equal(f.pending(), false);
    assert.equal(f.mayHaveLanded(), false);
    assert.equal(await f.commit(), undefined);
  });

  it("commits in as many turns as an empty frame with the full import", async () => {
    const turns = async (object: "none" | "full") => {
      const c = frame(object).commit();
      assert.ok(c instanceof Promise);
      let done = false;
      void c.then(() => {
        done = true;
      });
      let n = 0;
      while (!done) {
        await null;
        n++;
      }
      return n;
    };
    assert.equal(await turns("none"), await turns("full"));
  });

  it("shares no import object between frames", () => {
    assert.notEqual(frame("none").imports, frame("none").imports);
  });

  it("leaves the read and full frames their buffers", () => {
    for (const g of ["read", "full"] as const) {
      const n = constructed(() => void frame(g));
      assert.ok(n.maps > 0 && n.encoders > 0, g);
    }
  });
});

describe("an invocation on a host that denies the object grant", () => {
  const grants = { object: "deny" };
  for (const [what, fn, finish] of [
    ["answers", () => "ok", { accepts: 1, releases: 0 }],
    ["fails", () => fail("boom", "m", false), { accepts: 0, releases: 1 }],
  ] as [string, Fn, { accepts: number; releases: number }][]) {
    it(`settles a webhook delivery whose verb ${what}`, async () => {
      const r = pipeRig({ grants });
      await ready(r);
      r.run(fn);
      const t = Math.floor(Date.now() / 1000);
      assert.equal((await send(r, { t })).ok, finish.accepts === 1);
      const { accepts, releases } = r.rec;
      await r.rec.until(() => accepts.length + releases.length > 0, 1500, "the finish");
      assert.deepEqual({ accepts: accepts.length, releases: releases.length }, finish);
      const again = await send(r, { t });
      assert.equal(again.headers.get("restact-webhook-replay"), finish.accepts ? "1" : null);
      assert.deepEqual(r.imports().map(Object.keys), finish.accepts ? [[]] : [[], []]);
    });
  }

  it("answers a composed call, and the caller sees the composed verb's error", async () => {
    type Invoke = (r: string, i: Uint8Array, c: { remainingMs: number }) => Promise<Uint8Array>;
    const r = objectRig({ grants });
    let boom = false;
    r.use(async (_o, c) => {
      if (c.source !== "caller") return boom ? fail("boom", "m", false) : "composed";
      const { invoke } = (c.opts.imports as { compose: { invoke: Invoke } }).compose;
      const out = await invoke("x/b:v", new Uint8Array(), { remainingMs: c.opts.deadlineMs });
      return JSON.parse(new TextDecoder().decode(out));
    });
    await putPublic(r, "x/b:v", { src: "composed" });
    await putPublic(r, "x/a:v", { src: "caller", query: "calls=x%2Fb%3Av" });
    const ok = await run(r, "x/a:v");
    assert.deepEqual([ok.status, ok.out], [200, "composed"]);
    boom = true;
    const bad = await run(r, "x/a:v");
    assert.equal(bad.status, 422);
    assert.equal((bad.out as { restact_code: string }).restact_code, "boom");
    assert.deepEqual(r.imports().map(Object.keys), [[], [], [], []]);
  });
});

// --- byte counts --------------------------------------------------------------------------------------------------

// Runs `fn` and counts how often the core turns an object with the member `probe` into JSON and then into bytes, the
// store's own calls left out.
let inStore = 0;
async function measured(fn: () => unknown): Promise<number> {
  const { stringify } = JSON;
  const { encode } = TextEncoder.prototype;
  let last: string | undefined;
  let n = 0;
  JSON.stringify = ((v: unknown, ...a: []) => {
    const s = stringify(v, ...a);
    if (inStore === 0 && v !== null && typeof v === "object" && Object.hasOwn(v, "probe")) last = s;
    return s;
  }) as typeof stringify;
  TextEncoder.prototype.encode = function (s?: string) {
    // Node encodes the bodies of requests and responses itself.
    if (inStore === 0 && s === last && !new Error().stack?.includes("undici")) n++;
    last = undefined;
    return encode.call(this, s);
  };
  try {
    await fn();
  } finally {
    JSON.stringify = stringify;
    TextEncoder.prototype.encode = encode;
  }
  return n;
}
const apart = (i: ObjectStore): ObjectStore =>
  Object.fromEntries(
    Object.entries(i).map(([k, v]) => [
      k,
      typeof v === "function"
        ? (...a: unknown[]) => {
            inStore++;
            try {
              return v.apply(i, a);
            } finally {
              inStore--;
            }
          }
        : v,
    ]),
  ) as unknown as ObjectStore;

const QUOTA = { objects: 100, objectBytes: 100_000 };
async function verbRig(fn: Fn, o: NonNullable<Parameters<typeof objectRig>[0]> = {}) {
  const r = objectRig({ objects: apart, ownerQuota: QUOTA, ...o });
  r.use(fn);
  await putPublic(r, "x/y:v");
  return r;
}
const stored = async (r: Rig, path = "/x/y") => (await r.inner.getObject(path)) as Stored;

describe("byte counts of one write decision under a byte quota", () => {
  const put = async (r: Rig, body: unknown, want: number, path = "/x/y") => {
    const res = await r.call("PUT", path, { as: "alice", body });
    assert.equal(res.status, want, await res.clone().text());
  };

  it("a creating PUT measures the object once", async () => {
    const r = rig({ objects: apart, ownerQuota: QUOTA });
    assert.equal(await measured(() => put(r, { probe: "é" }, 201)), 1);
  });

  it("an updating PUT measures the result at each check, and the stored object once", async () => {
    const r = rig({ objects: apart, ownerQuota: QUOTA });
    await seed(r.inner, "/x/y", { members: { probe: "a", n: [1] } });
    assert.equal(await measured(() => put(r, { probe: "b" }, 200)), 3);
  });

  it("a PUT that only removes is measured for the quota alone", async () => {
    const r = rig({ objects: apart, ownerQuota: QUOTA });
    await seed(r.inner, "/x/y", { members: { probe: "a", n: 1 } });
    assert.equal(await measured(() => put(r, { n: null }, 200)), 2);
  });

  it("without a byte quota a PUT measures for the size limit alone", async () => {
    for (const ownerQuota of [undefined, { objects: 5 }]) {
      const r = rig({ objects: apart, ownerQuota });
      assert.equal(await measured(() => put(r, { probe: "a" }, 201)), 1);
      assert.equal(await measured(() => put(r, { probe: "b" }, 200)), 1);
    }
  });

  const verb = (r: Rig) => async () => {
    const res = await run(r, "x/y:v");
    assert.equal(res.status, 200, JSON.stringify(res.out));
  };

  it("a direct create measures the object once", async () => {
    const r = await verbRig((o) => o.setAt?.("x/z", "probe", text("é")));
    assert.equal(await measured(verb(r)), 1);
  });

  it("a direct update measures the new and the stored object once each", async () => {
    const r = await verbRig((o) => o.setAt?.("x/z", "probe", text("b")));
    await seed(r.inner, "/x/z", { members: { probe: "a" } });
    assert.equal(await measured(verb(r)), 2);
  });

  it("a conditional update measures the new and the stored object once each", async () => {
    const r = await verbRig((o) => o.setAtIf?.("x/z", "probe", text("b"), text("a")));
    await seed(r.inner, "/x/z", { members: { probe: "a" } });
    assert.equal(await measured(verb(r)), 2);
  });

  it("a held create measures the object once, at the commit", async () => {
    // The decisions before and after the reads are sized by the member they add.
    const r = await verbRig((o) => o.set?.("probe", text("a")));
    assert.equal(await measured(verb(r)), 1);
  });

  it("a held update measures the stored object at the call, and the new and the stored one at the commit", async () => {
    const r = await verbRig((o) => o.set?.("probe", text("b")));
    await seed(r.inner, "/x/y", { members: { probe: "a" } });
    assert.equal(await measured(verb(r)), 3);
  });

  it("a held removal is measured for the quota alone", async () => {
    const r = await verbRig((o) => o.remove?.("n"));
    await seed(r.inner, "/x/y", { members: { probe: "a", n: 1 } });
    assert.equal(await measured(verb(r)), 3);
  });

  it("without a byte quota a removal by a verb is not measured", async () => {
    for (const fn of [(o) => o.remove?.("n"), (o) => o.removeAt?.("x/y", "n")] as Fn[]) {
      const r = await verbRig(fn, { ownerQuota: undefined });
      await seed(r.inner, "/x/y", { members: { probe: "a", n: 1 } });
      assert.equal(await measured(verb(r)), 0);
      assert.deepEqual((await stored(r)).members, { probe: "a" });
    }
  });
});

describe("the limits a reused byte count is compared with", () => {
  // Long enough that the limit still admits the verb's own source.
  const VALUE = "é€😀".repeat(50);
  const SIZE = sizeOf({ probe: VALUE });
  const usage =
    (bytes: number, then: (i: ObjectStore) => ObjectStore = (i) => i) =>
    (i: ObjectStore): ObjectStore =>
      then({ ...i, usage: () => ({ objects: 0, bytes }) });
  const code = (res: { status: number; out: unknown }) =>
    (res.out as { restact_code?: string }).restact_code ?? res.status;

  for (const [name, store] of [
    ["a sync store", (i: ObjectStore) => i],
    [
      "an async store",
      (i: ObjectStore) => ({ ...asyncStore(i), usage: async () => i.usage?.("alice") }),
    ],
  ] as [string, (i: ObjectStore) => ObjectStore][]) {
    const forms: [string, Fn][] = [
      ["set", (o) => o.set?.("probe", text(VALUE))],
      ["setAt", (o) => o.setAt?.("x/y", "probe", text(VALUE))],
      ["setAtIf", (o) => o.setAtIf?.("x/z", "probe", text(VALUE), undefined)],
    ];
    for (const [form, fn] of forms) {
      it(`${form} on ${name}: an object of exactly the limit and the quota fits, and one byte less of either refuses`, async () => {
        const at = async (maxObjectBytes: number, objectBytes: number) => {
          const r = await verbRig(fn, {
            objects: usage(10, store),
            maxObjectBytes,
            ownerQuota: { objectBytes: objectBytes + 10 },
          });
          return code(await run(r, "x/y:v"));
        };
        assert.equal(await at(SIZE, SIZE), 200);
        assert.equal(await at(SIZE, SIZE - 1), "quota");
        assert.equal(await at(SIZE - 1, SIZE), "object-too-large");
        assert.equal(await at(SIZE - 1, SIZE - 1), "object-too-large", "the size limit is first");
      });
    }

    it(`PUT on ${name}: the same limits`, async () => {
      const at = async (maxObjectBytes: number, objectBytes: number) => {
        const r = rig({
          objects: usage(10, store),
          maxObjectBytes,
          ownerQuota: { objectBytes: objectBytes + 10 },
        });
        const res = await r.call("PUT", "/x/y", { as: "alice", body: { probe: VALUE } });
        return res.status;
      };
      assert.deepEqual(
        [await at(SIZE, SIZE), await at(SIZE, SIZE - 1), await at(SIZE - 1, SIZE)],
        [201, 429, 413],
      );
    });

    it(`a shrinking write passes over the quota on ${name}, and a growing one does not`, async () => {
      let value = "ab";
      const fn: Fn = (o) => o.setAt?.("x/z", "probe", text(value));
      const r = await verbRig(fn, {
        objects: usage(1000, store),
        ownerQuota: { objectBytes: 5 },
      });
      await seed(r.inner, "/x/z", { members: { probe: "abc" } });
      assert.equal(code(await run(r, "x/y:v")), 200);
      const put = async (probe: string) =>
        (await r.call("PUT", "/x/z", { as: "alice", body: { probe } })).status;
      assert.equal(await put("a"), 200);
      assert.equal(await put("bcd"), 429);
      value = "bcd";
      assert.equal(code(await run(r, "x/y:v")), "quota");
      assert.deepEqual((await stored(r, "/x/z")).members, { probe: "a" });
    });
  }

  it("a write decided again after a lost race is measured again", async () => {
    // The object shrinks under the first attempt, so the same write then grows it past the quota.
    const shrink = (inner: ObjectStore) => (i: ObjectStore) => {
      let left = 1;
      return {
        ...i,
        usage: () => ({ objects: 1, bytes: 1000 }),
        putObject: (p, n, v, o) => {
          if (p === "/x/z" && left-- > 0) {
            const { version, ...rest } = inner.getObject(p) as Stored;
            inner.putObject?.(p, { ...rest, members: { probe: "a" } }, version);
            return false;
          }
          return i.putObject?.(p, n, v, o) ?? false;
        },
      } as ObjectStore;
    };
    const over = { objects: (i: ObjectStore) => shrink(i)(i), ownerQuota: { objectBytes: 5 } };
    const r = await verbRig((o) => o.setAt?.("x/z", "probe", text("bc")), over);
    await seed(r.inner, "/x/z", { members: { probe: "abcd" } });
    assert.equal(code(await run(r, "x/y:v")), "quota");

    const d = rig(over);
    await seed(d.inner, "/x/z", { members: { probe: "abcd" } });
    const res = await d.call("PUT", "/x/z", { as: "alice", body: { probe: "bc" } });
    assert.equal(res.status, 429);
  });

  it("two overlapping held writes are each measured with the other's value", async () => {
    const two = { a: "é", b: "é" };
    const at = async (objectBytes: number) => {
      const r = await verbRig(
        async (o) =>
          Promise.all(
            Object.entries(two).map(
              async ([k, v]) => (await refusal(() => o.set?.(k, text(v)))).code,
            ),
          ),
        {
          objects: (i) => ({ ...asyncStore(i), usage: async () => ({ objects: 0, bytes: 0 }) }),
          ownerQuota: { objectBytes },
        },
      );
      return (await run(r, "x/y:v")).out;
    };
    assert.deepEqual(await at(sizeOf(two)), ["ok", "ok"]);
    assert.deepEqual(await at(sizeOf(two) - 1), ["ok", "quota"]);
  });

  it("an updating PUT counts a nested stored value as it is when the quota is checked", async () => {
    // A store may hand out a value it still holds. This one shrinks while the representation reads an ancestor, so a
    // count from before that read would charge for bytes that are gone.
    const nested = ["b".repeat(200)];
    const r = rig({
      objects: (i) => ({
        ...i,
        usage: () => ({ objects: 1, bytes: 0 }),
        getObject: (p) => {
          if (p === "/x") nested.length = 0;
          const o = i.getObject(p) as Stored | undefined;
          return p === "/x/y" && o ? { ...o, members: { ...o.members, nested } } : o;
        },
      }),
      dataProperties: [
        { pattern: "x/{id}", name: "color", inherit: true, acl: { read: ["public"] } },
      ],
      ownerQuota: { objectBytes: 100 },
    });
    await seed(r.inner, "/x/y", { members: { probe: "a" }, policy: PUB });
    const res = await r.call("PUT", "/x/y", { as: "alice", body: { probe: "b" } });
    assert.equal(res.status, 200, "both sides of the difference hold the value as it is now");
    assert.deepEqual((await stored(r)).members, { probe: "b", nested: [] });
  });

  it("a creating PUT with no member is counted too", async () => {
    const at = async (objectBytes: number) => {
      const r = rig({ objects: usage(0), ownerQuota: { objectBytes } });
      return (await r.call("PUT", "/x/y", { as: "alice", body: {} })).status;
    };
    assert.deepEqual([await at(2), await at(1)], [201, 429]);
  });
});

// --- property rules -----------------------------------------------------------------------------------------------

// Runs `fn` and counts how often the rules of a path are resolved. A path that `probe` is declared for gets one entry of
// that name in each result.
async function resolved(fn: () => unknown): Promise<number> {
  const { set } = Map.prototype;
  let n = 0;
  Map.prototype.set = function (k: unknown, v: unknown) {
    if (k === "probe" && Array.isArray((v as { write?: unknown } | null)?.write)) n++;
    return set.call(this, k, v);
  };
  try {
    await fn();
  } finally {
    Map.prototype.set = set;
  }
  return n;
}

describe("how often one operation resolves the property rules of a path", () => {
  const dataProperties = [{ pattern: "x/{id}", name: "probe", acl: PUB }];
  const call = async (r: Rig, method: string, want: number, init: object = {}, path = "/x/y") => {
    const res = await r.call(method, path, { as: "alice", ...init });
    assert.equal(res.status, want, await res.clone().text());
    return res;
  };
  const verb = async (fn: Fn, members: Record<string, string> = { probe: "a" }) => {
    const r = objectRig({ dataProperties });
    r.use(fn);
    await putPublic(r, "z:v");
    await seed(r.inner, "/x/y", { members });
    return resolved(async () => {
      const res = await run(r, "z:v");
      assert.equal(res.status, 200, JSON.stringify(res.out));
    });
  };

  it("a creating PUT once", async () => {
    const r = rig({ dataProperties });
    assert.equal(await resolved(() => call(r, "PUT", 201, { body: { probe: "a" } })), 1);
  });

  it("a PUT with a precondition once", async () => {
    const r = rig({ dataProperties });
    await seed(r.inner, "/x/y", { members: { probe: "a" } });
    const etag = (await call(r, "GET", 200)).headers.get("etag") as string;
    const init = { body: { probe: "b" }, headers: { "if-match": etag } };
    assert.equal(await resolved(() => call(r, "PUT", 200, init)), 1);
  });

  it("a PUT decided again after a lost race once", async () => {
    let left = 2;
    const r = rig({
      dataProperties,
      objects: (i) => ({
        ...i,
        putObject: (p, n, v, o) => (left-- > 0 ? false : (i.putObject?.(p, n, v, o) ?? false)),
      }),
    });
    assert.equal(await resolved(() => call(r, "PUT", 201, { body: { probe: "a" } })), 1);
  });

  it("a conditional write twice: before the store is reached and at the decision", async () => {
    assert.equal(await verb((o) => o.setAtIf?.("x/y", "probe", text("b"), text("a"))), 2);
  });

  it("a read once", async () => {
    assert.equal(await verb((o) => o.getAt?.("x/y", "probe")), 1);
  });

  it("a shape once", async () => {
    assert.equal(await verb((o) => o.shapeAt?.("x/y")), 1);
  });

  it("a query once for each row", async () => {
    const r = objectRig({ dataProperties });
    r.use(async (o) => {
      const q = o.query as (...a: unknown[]) => Promise<{ objects: unknown[] }>;
      return (await q("x/", undefined, false, undefined, 10, undefined)).objects.length;
    });
    await putPublic(r, "z:v");
    for (const p of ["a", "b", "c"]) await seed(r.inner, `/x/${p}`, { members: { probe: p } });
    const n = await resolved(async () => assert.equal((await run(r, "z:v")).out, 3));
    assert.equal(n, 3);
  });

  it("a write to /secrets never: no declared property applies to a secret", async () => {
    const r = rig({
      dataProperties: [
        {
          pattern: "{id}/vault/db",
          name: "probe",
          acl: { read: ["owner"], write: ["sub:nobody"] },
        },
        {
          pattern: "{id}/vault/db",
          name: "value",
          acl: { read: ["owner"], write: ["sub:nobody"] },
        },
      ],
      secrets: { backend: backendOf() },
    });
    const n = await resolved(() =>
      call(r, "PUT", 201, { root: true, body: { value: "s" } }, "/secrets/vault/db"),
    );
    assert.equal(n, 0);
  });
});

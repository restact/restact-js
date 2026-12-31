// ADR 0031 section 1: under object "full" and under "read" the object import supplies getBytes and getBytesAt, and
// both answer none for every argument, for every caller, on a withheld grant too, without a store call. A stub runner
// over a real core first (as objectReadTier.test.ts), then the real js_runner.wasm on the pool and in process.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import type { ObjectStore } from "../src/index.ts";
import { IN_PROCESS } from "./compose.helpers.ts";
import { aliceOperator, rig, seed } from "./dataPlane.helpers.ts";
import { discovery } from "./deploy.helpers.ts";
import { put, putFnPublic, putPublic } from "./invoke.helpers.ts";
import {
  keepEvidence,
  NONE,
  type Obj,
  type ORig,
  objectRig,
  readOnly,
  run,
  tracedPool,
  tracedRunner,
} from "./object.helpers.ts";

keepEvidence();

type Pool = Awaited<ReturnType<typeof tracedPool>>;
type Runner = Awaited<ReturnType<typeof tracedRunner>>;

const PUB = { read: ["public"] };
const PATHS = ["other", "nope", "a//b", "", "/a/b", "hidden", "a/b/../other"];
const NAMES = ["n", "", "$policy", "@x", "a/b"];

// getBytes and getBytesAt over every odd argument. The extra arguments are deliberate: the WIT declares get-bytes()
// and get-bytes-at(path), and neither may look at what it is given. A missing function throws in the strict stub, so
// there is no optional call here. bob may not read /hidden, and none of it may differ.
type Bytes = { getBytes(...a: unknown[]): unknown; getBytesAt(...a: unknown[]): unknown };
const probe = (obj: Obj) => {
  const o = obj as unknown as Bytes;
  return {
    bytes: [o.getBytes(), ...NAMES.map((n) => o.getBytes(n))],
    bytesAt: PATHS.flatMap((p) => [o.getBytesAt(p), ...NAMES.map((n) => o.getBytesAt(p, n))]),
  };
};
const ALL_NONE = (out: { bytes: unknown[]; bytesAt: unknown[] }) => {
  assert.ok(out.bytes.length > 0 && out.bytesAt.length > 0, "the probe made calls");
  assert.deepEqual(
    out.bytes,
    out.bytes.map(() => NONE),
  );
  assert.deepEqual(
    out.bytesAt,
    out.bytesAt.map(() => NONE),
  );
};

async function seeded(r: { inner: ObjectStore }) {
  await seed(r.inner, "/a/b", { owner: "alice", policy: PUB, members: { n: 1 } });
  await seed(r.inner, "/other", { owner: "alice", policy: PUB, members: { n: "x" } });
  await seed(r.inner, "/hidden", {
    owner: "alice",
    policy: { read: ["owner"] },
    members: { n: "x" },
  });
}

type Host = { name: string; mk: () => ORig; tier: "full" | "read" };
const HOSTS: Host[] = [
  { name: "the pool, full", tier: "full", mk: () => objectRig() },
  { name: "in process, full", tier: "full", mk: () => objectRig({ flags: IN_PROCESS }) },
  { name: "the pool, read", tier: "read", mk: () => objectRig({ objects: readOnly }) },
  {
    name: "in process, read",
    tier: "read",
    mk: () => objectRig({ flags: IN_PROCESS, objects: readOnly }),
  },
];

// A deployed verb of each shape: an action, a function, a root verb (bound to no object), a pattern route with no
// object stored, and a withheld grant.
const SHAPES: { name: string; route: string; fn?: boolean; query?: string; method?: string }[] = [
  { name: "an action", route: "a/b:v" },
  { name: "a function", route: "a/b:f", fn: true, method: "GET" },
  { name: "an unbound root verb", route: ":v" },
  { name: "an unbound root function", route: ":f", fn: true, method: "GET" },
  { name: "a pattern route with no object stored", route: "p/{id}:v" },
  { name: "a withheld object grant", route: "a/b:d", query: "object=deny" },
  {
    name: "a function with a withheld object grant",
    route: "a/b:df",
    fn: true,
    query: "object=deny",
    method: "GET",
  },
];

describe("getBytes and getBytesAt answer none (ADR 0031 section 1)", () => {
  for (const h of HOSTS) {
    for (const s of SHAPES) {
      it(`${h.name}, ${s.name}: none for every argument`, async () => {
        const r = h.mk();
        await seeded(r);
        r.use(probe as never);
        const o = { ...(s.query ? { query: s.query } : {}) };
        if (s.fn) await putFnPublic(r, s.route, o);
        else await putPublic(r, s.route, o);
        const route = s.route.replace("{id}", "x");
        const res = await run(r, route, "bob", s.method ?? "POST");
        assert.equal(res.status, 200, JSON.stringify(res.out));
        ALL_NONE(res.out as { bytes: unknown[]; bytesAt: unknown[] });
        assert.equal(r.imports().length, 1, "the verb ran (the intercept fired)");
      });
    }

    it(`${h.name}: both functions are supplied, so no call reaches the runner's stand-in`, async () => {
      const r = h.mk();
      r.use(() => "ok");
      await put(r, "a/b:v");
      await run(r, "a/b:v");
      const have = Object.keys(r.imports()[0] ?? {});
      assert.ok(have.includes("getBytes"), "getBytes is supplied");
      assert.ok(have.includes("getBytesAt"), "getBytesAt is supplied");
    });

    it(`${h.name}: the same answer for the owner, a stranger and an anonymous caller`, async () => {
      const r = h.mk();
      await seeded(r);
      r.use(probe as never);
      await putPublic(r, "a/b:v");
      for (const who of ["alice", "bob", null]) {
        const res = await run(r, "a/b:v", who);
        assert.equal(res.status, 200, JSON.stringify(res.out));
        ALL_NONE(res.out as { bytes: unknown[]; bytesAt: unknown[] });
      }
    });

    it(`${h.name}: a getBytes call adds no store call`, async () => {
      const r = h.mk();
      await seeded(r);
      await put(r, "a/b:v");
      r.use(() => "idle");
      r.spy.calls.length = 0;
      assert.equal((await run(r, "a/b:v")).status, 200);
      const base = [...r.spy.calls];
      r.use(probe as never);
      r.spy.calls.length = 0;
      const res = await run(r, "a/b:v");
      assert.equal(res.status, 200, JSON.stringify(res.out));
      ALL_NONE(res.out as { bytes: unknown[]; bytesAt: unknown[] });
      assert.deepEqual(r.spy.calls, base, "the probe's calls are the idle verb's calls");
    });
  }
});

describe("the binary tokens stay unadvertised (ADR 0031 section 1)", () => {
  for (const h of HOSTS) {
    it(`${h.name}: discovery lists none of object-binary, object-binary-write and binary-values`, async () => {
      const f = (
        (await (await discovery(h.mk(), "alice")).json()) as { service: { features: string[] } }
      ).service.features;
      assert.ok(
        f.includes("object-data-read"),
        "the object tokens are listed (the intercept fired)",
      );
      for (const t of ["object-binary", "object-binary-write", "binary-values"]) {
        assert.ok(!f.includes(t), `${t} is not advertised`);
      }
    });
  }
});

// What the shipped runner surfaces: an option none reaches the guest as undefined, so a JSON array holds null.
const PROBE = verb(
  "return JSON.stringify([obj.getBytes('k'), obj.getBytesAt('/p', 'k'), obj.getBytesAt('', 'k'), obj.getBytesAt('a//b', 'k'), obj.getBytesAt('/hidden', 'k'), obj.getBytesAt('/nope', 'k')]);",
);
const NONES = [null, null, null, null, null, null];

function real(name: string, mk: () => Pool | Runner) {
  describe(`getBytes and getBytesAt on ${name}`, () => {
    const tiers: [string, Parameters<typeof rig>[0]][] = [
      ["full", {}],
      ["read", { objects: readOnly }],
    ];
    for (const [tier, over] of tiers) {
      for (const s of SHAPES) {
        it(`${tier}, ${s.name}: none, not 501`, async () => {
          const r = rig({ runner: mk() as never, operator: aliceOperator, ...over });
          await seed(r.inner, "/p", { owner: "alice", policy: PUB, members: { k: "v" } });
          await seed(r.inner, "/hidden", { owner: "alice", policy: { read: ["owner"] } });
          const o = { src: PROBE, ...(s.query ? { query: s.query } : {}) };
          if (s.fn) await putFnPublic(r, s.route, o);
          else await putPublic(r, s.route, o);
          const res = await run(r, s.route.replace("{id}", "x"), "bob", s.method ?? "POST");
          assert.deepEqual([res.status, res.out], [200, NONES]);
        });
      }
    }
  });
}

describe("getBytes against the shipped runner on the Node pool", () => {
  let pool: Pool;
  before(async () => {
    pool = await tracedPool();
  });
  after(() => pool.close());
  real("the pool", () => pool);
});

describe("getBytes against the shipped runner in process", () => {
  let runner: Runner;
  before(async () => {
    runner = await tracedRunner();
  });
  after(() => runner.close());
  real("in process", () => runner);
});

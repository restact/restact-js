// ADR 0030 section 7: the object imports at a mount path. A verb cannot write `value` or `version` (so it cannot plant
// or replace a backend key), a create it makes is born owner-only, and the reserved names read as the record says.
// Stub cases first, then the real js_runner.wasm on the Node pool and in process: the refusal sits in objectImport.ts,
// which runs for every executor.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import { aliceOperator, rig, seed } from "./dataPlane.helpers.ts";
import { put } from "./invoke.helpers.ts";
import {
  json,
  keepEvidence,
  NONE,
  objectRig,
  refusal,
  run,
  text,
  tracedPool,
  tracedRunner,
} from "./object.helpers.ts";
import { backendOf, MOUNTS, OWNER_ONLY, REF } from "./secrets.helpers.ts";

keepEvidence();
const LEGACY = "legacy-planted-VALUE-55";
const secrets = () => ({ mounts: MOUNTS, backend: backendOf() });
const SEP = "\x01"; // the runner's wire tag around a code in a caught error's message
const CODE = (c: string) => `${SEP}${c}${SEP}`;

describe("a verb's writes of value and version at a mount path (stub runner)", () => {
  type W = (o: Record<string, ((...a: unknown[]) => unknown) | undefined>, at: string) => unknown;
  const writes: [string, W][] = [];
  for (const n of ["value", "version"]) {
    writes.push(
      [`set ${n}`, (o) => o.set?.(n, text("x"))],
      [`setAt ${n}`, (o, at) => o.setAt?.(at, n, json("1"))],
      [`setAtIf ${n}`, (o, at) => o.setAtIf?.(at, n, text("z"), text("x"))],
      [`remove ${n}`, (o) => o.remove?.(n)],
      [`removeAt ${n}`, (o, at) => o.removeAt?.(at, n)],
    );
  }

  for (const [name, w] of writes) {
    for (const exists of [true, false]) {
      it(`${name} is forbidden ${exists ? "on an existing object" : "where no object exists"}, and nothing is stored`, async () => {
        const r = objectRig({ secrets: secrets() } as never);
        if (exists) await seed(r.inner, REF, { policy: OWNER_ONLY, members: { label: "keep" } });
        r.use(async (o) => (await refusal(async () => w(o as never, REF))).code);
        await put(r, "vault/db:v");
        r.spy.calls.length = 0;
        const res = await run(r, "vault/db:v");
        assert.deepEqual([res.status, res.out], [200, "forbidden"]);
        assert.equal(r.spy.calls.filter((c) => c === "putObject").length, 0, "no store write");
        assert.deepEqual(
          (await r.inner.getObject(REF))?.members,
          exists ? { label: "keep" } : undefined,
        );
      });
    }
  }

  it("the same names are ordinary data away from a mount", async () => {
    const r = objectRig({ secrets: secrets() } as never);
    r.use(async (o) => {
      await o.set?.("value", text("x"));
      await o.set?.("version", text("y"));
      return "done";
    });
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v")).status, 200);
    assert.deepEqual((await r.inner.getObject("/a/b"))?.members, { value: "x", version: "y" });
  });
});

describe("what a verb creates at a mount path (stub runner)", () => {
  it("setAt of another member creates the object owner-only", async () => {
    const r = objectRig({ secrets: secrets() } as never);
    r.use(async (o) => {
      await o.setAt?.(REF, "label", text("db"));
      return "done";
    });
    await put(r, "a/b:v");
    assert.equal((await run(r, "a/b:v")).status, 200);
    const s = await r.inner.getObject(REF);
    assert.deepEqual(s?.members, { label: "db" });
    assert.deepEqual(s?.policy, OWNER_ONLY);
    assert.equal(s?.owner, "alice");
  });

  it("set on a bound mount path creates the object owner-only at commit", async () => {
    const r = objectRig({ secrets: secrets() } as never);
    r.use(async (o) => {
      await o.set?.("label", text("db"));
      return "done";
    });
    await put(r, "vault/db:v");
    assert.equal((await run(r, "vault/db:v")).status, 200);
    assert.deepEqual((await r.inner.getObject(REF))?.policy, OWNER_ONLY);
  });
});

describe("what a verb reads at a mount path (stub runner)", () => {
  async function legacy() {
    const r = objectRig({ secrets: secrets() } as never);
    await seed(r.inner, REF, {
      policy: OWNER_ONLY,
      members: { label: "db", version: "v-now", value: LEGACY },
    });
    return r;
  }

  it("get and getAt of value are none, even for a value stored before the mount", async () => {
    const r = await legacy();
    r.use(async (o) => [await o.get?.("value"), await o.getAt?.(REF, "value")]);
    await put(r, "vault/db:v");
    const res = await run(r, "vault/db:v");
    assert.deepEqual(res.out, [NONE, NONE]);
    assert.ok(!JSON.stringify(res.out).includes(LEGACY));
  });

  it("version is readable under the object's read policy", async () => {
    const r = await legacy();
    r.use(async (o) => [await o.get?.("version"), await o.getAt?.(REF, "version")]);
    await put(r, "vault/db:v");
    assert.deepEqual((await run(r, "vault/db:v")).out, [text("v-now"), text("v-now")]);
  });

  it("shape and shapeAt never list value", async () => {
    const r = await legacy();
    r.use(async (o) => [await o.shape?.(), await o.shapeAt?.(REF)]);
    await put(r, "vault/db:v");
    const res = await run(r, "vault/db:v");
    for (const s of res.out as { properties: string[] }[]) {
      assert.ok(s.properties.includes("label"), JSON.stringify(s));
      assert.ok(!s.properties.includes("value"), JSON.stringify(s));
    }
  });
});

// The real runner: a guest tries every write of both names, catching each refusal.
const TRY =
  "function t(f) { try { f(); return 'wrote'; } catch (e) { return String(e.message); } }";
const GUEST = verb(
  `${TRY} return JSON.stringify([
    t(function () { obj.set('value', 'x'); }), t(function () { obj.set('version', 'x'); }),
    t(function () { obj.setAt('/vault/db', 'value', 'x'); }), t(function () { obj.setAt('/vault/db', 'version', 'x'); }),
    t(function () { obj.setAtIf('/vault/db', 'value', 'x', null); }), t(function () { obj.setAtIf('/vault/db', 'version', 'x', null); }),
    t(function () { obj.remove('value'); }), t(function () { obj.remove('version'); }),
    t(function () { obj.removeAt('/vault/db', 'value'); }), t(function () { obj.removeAt('/vault/db', 'version'); }),
    obj.get('value'), obj.getAt('/vault/db', 'value'), obj.get('version'),
    obj.shape().properties.indexOf('value') < 0
  ]);`,
);

function real(name: string, mk: () => unknown) {
  const mkRig = () =>
    rig({
      runner: mk() as never,
      objectBinding: "implicit",
      noAnchors: true,
      operator: aliceOperator,
      secrets: secrets(),
    });
  describe(`a verb at a mount path on ${name} (real runner)`, () => {
    it("is refused every write of value and version, reads value as none, and the object is unchanged", async () => {
      const r = mkRig();
      const members = { label: "db", version: "v-now", value: LEGACY };
      await seed(r.inner, REF, { policy: OWNER_ONLY, members });
      await put(r, "vault/db:v", { src: GUEST });
      const res = await run(r, "vault/db:v");
      assert.equal(res.status, 200, JSON.stringify(res.out));
      const out = res.out as unknown[];
      for (const [i, m] of out.slice(0, 10).entries()) {
        assert.ok(String(m).includes(CODE("forbidden")), `write ${i} was ${JSON.stringify(m)}`);
      }
      assert.deepEqual(out.slice(10), [null, null, "v-now", true]);
      assert.deepEqual((await r.inner.getObject(REF))?.members, members);
      assert.ok(!JSON.stringify(res.out).includes(LEGACY));
    });

    it("is refused the same where no object exists, and a create of another member is born owner-only", async () => {
      const r = mkRig();
      await put(r, "a/b:v", {
        src: verb(
          `${TRY} return JSON.stringify([t(function () { obj.setAt('/vault/db', 'value', 'x'); }), t(function () { obj.setAt('/vault/db', 'version', 'x'); }), t(function () { obj.setAt('/vault/db', 'label', 'db'); })]);`,
        ),
      });
      const out = (await run(r, "a/b:v")).out as string[];
      assert.ok(out[0]?.includes(CODE("forbidden")), out[0]);
      assert.ok(out[1]?.includes(CODE("forbidden")), out[1]);
      assert.equal(out[2], "wrote");
      const s = await r.inner.getObject(REF);
      assert.deepEqual(s?.members, { label: "db" });
      assert.deepEqual(s?.policy, OWNER_ONLY);
    });

    it("the host answers the next call", async () => {
      const r = mkRig();
      await put(r, "ok:v", { src: verb("return 'up'") });
      assert.equal((await run(r, "ok:v")).out, "up");
    });
  });
}

describe("secrets imports on the Node pool", () => {
  let pool: Awaited<ReturnType<typeof tracedPool>>;
  before(async () => {
    pool = await tracedPool();
  });
  after(() => pool.close());
  real("the pool", () => pool);
});

describe("secrets imports in process", () => {
  let runner: Awaited<ReturnType<typeof tracedRunner>>;
  before(async () => {
    runner = await tracedRunner();
  });
  after(() => runner.close());
  real("in process", () => runner);
});

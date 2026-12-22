// ADR 0030 and the protocol draft's non-reader rule: at a mount path, a caller who may not read an existing object gets
// the answer the same request gets at a free path (birth refusal, then size cap, then the ancestor-creation guard, then
// owner quota, measured over the members a create would write). The quota check runs before the backend put, so a
// refused write stores nothing.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { seed } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import {
  type MRig,
  mounted,
  OWNER_ONLY,
  PUT,
  REF,
  SEAL,
  sealed,
  VALUE,
} from "./secrets.helpers.ts";

const FREE = "/vault/other";
const WIDE = { read: ["public"] };
type Opts = Parameters<typeof mounted>[0];

// The same body from bob at a path that holds alice's hidden reference, and at a path that holds nothing. Each in its
// own rig, so bob's usage is the same in both.
async function pair(body: unknown, opts: Opts = {}, write = PUT) {
  const hiddenRig = mounted(opts);
  await seed(hiddenRig.inner, REF, { policy: OWNER_ONLY, members: { label: "keep" } });
  const freeRig = mounted(opts);
  const hidden = await write(hiddenRig, "bob", body, REF);
  const free = await write(freeRig, "bob", body, FREE);
  return { hiddenRig, freeRig, hidden, free };
}

// Status, code and every member of the problem body but the path it names.
async function problemOf(res: Response, status: number, code: string) {
  const b = await assertProblem(res, status, code);
  const { instance: _, ...rest } = b;
  return rest;
}

async function assertParity(
  body: unknown,
  status: number,
  code: string,
  opts: Opts = {},
  write = PUT,
) {
  const { hiddenRig, hidden, free } = await pair(body, opts, write);
  const [h, f] = [await problemOf(hidden, status, code), await problemOf(free, status, code)];
  assert.deepEqual(h, f, "the hidden object's answer is the free path's answer");
  assert.deepEqual((await hiddenRig.inner.getObject(REF))?.members, { label: "keep" });
  assert.deepEqual(hiddenRig.b.ops, []);
  assert.deepEqual(hiddenRig.writes, []);
}

describe("a non-reader at a mount path gets the free path's answer", () => {
  it("a wide $policy is 400 at both (the birth rule, section 5)", async () => {
    await assertParity({ $policy: WIDE, a: 2 }, 400, "invalid-input");
  });

  it("a seal over an objectBytes cap is 429 at both", async () => {
    // The members a create writes are {version}, about 33 bytes; the cap is 10.
    await assertParity({ value: "x" }, 429, "quota", { ownerQuota: { objectBytes: 10 } }, SEAL);
  });

  it("a seal near maxObjectBytes is 413 at both: version counts toward the size", async () => {
    // The body is under 30 bytes; {version} alone is 36.
    await assertParity({ value: "x" }, 413, "object-too-large", { maxObjectBytes: 30 }, SEAL);
  });

  it("the ancestor-creation guard is 409 at both (ADR 0027 section 8, strict binding with a provider)", async () => {
    // Another principal owns a descendant of each path, so a create there claims an ancestor it may not.
    const hiddenRig = mounted();
    await seed(hiddenRig.inner, REF, { policy: OWNER_ONLY, members: { label: "keep" } });
    await seed(hiddenRig.inner, `${REF}/x`, {});
    const freeRig = mounted();
    await seed(freeRig.inner, `${FREE}/x`, {});
    const body = { label: "b" };
    const free = await problemOf(await PUT(freeRig, "bob", body, FREE), 409, "ancestor-claim");
    const hidden = await problemOf(await PUT(hiddenRig, "bob", body, REF), 409, "ancestor-claim");
    assert.deepEqual(hidden, free, "the hidden object's answer is the free path's answer");
    assert.deepEqual((await hiddenRig.inner.getObject(REF))?.members, { label: "keep" });
    assert.deepEqual(hiddenRig.b.ops, []);
    assert.deepEqual(hiddenRig.writes, []);
  });

  it("a body that succeeds at a free path is 404 at the existing object and changes nothing", async () => {
    const { hiddenRig, freeRig, hidden, free } = await pair({ label: "mine" });
    assert.equal(free.status, 201, "the same body creates at a free path");
    assert.equal(freeRig.b.ops.length, 0);
    await assertProblem(hidden, 404, "not-found");
    assert.deepEqual((await hiddenRig.inner.getObject(REF))?.members, { label: "keep" });
    assert.deepEqual(hiddenRig.writes, []);
  });

  it("a seal that fits the cap is 404 at the existing object and never reaches the backend", async () => {
    const { hiddenRig, free, hidden } = await pair(
      { value: VALUE },
      { ownerQuota: { objectBytes: 1000 } },
      SEAL,
    );
    assert.equal(free.status, 200);
    await assertProblem(hidden, 404, "not-found");
    assert.deepEqual(hiddenRig.b.ops, []);
  });
});

describe("an over-quota write at a mount path is refused before the backend holds the value", () => {
  const nothing = async (r: MRig, path: string) => {
    assert.deepEqual(r.b.ops, [], "no backend call");
    assert.deepEqual(r.writes, [], "no store write");
    assert.equal(r.b.kept.size, 0);
    return r.inner.getObject(path);
  };

  for (const [name, quota] of [
    ["objects", { objects: 0 }],
    ["objectBytes", { objectBytes: 10 }],
  ] as const) {
    it(`create: a seal over the ${name} cap is 429 with nothing stored`, async () => {
      const r = mounted({ ownerQuota: quota });
      await assertProblem(await SEAL(r, "alice", { value: VALUE }), 429, "quota");
      assert.equal(await nothing(r, REF), undefined);
    });
  }

  it("growth: a seal that grows the object past the cap is 429 and writes nothing", async () => {
    // The cap holds the labelled object and not the version a first seal adds.
    const r = mounted({ ownerQuota: { objectBytes: JSON.stringify({ label: "a" }).length } });
    assert.equal((await PUT(r, "alice", { label: "a" })).status, 201);
    const before = (await r.inner.getObject(REF))?.members;
    r.b.ops.length = 0;
    r.writes.length = 0;
    await assertProblem(await SEAL(r, "alice", { value: "v2" }), 429, "quota");
    assert.deepEqual(r.b.ops, [], "no backend put");
    assert.deepEqual(r.writes, []);
    assert.deepEqual((await r.inner.getObject(REF))?.members, before);
  });

  it("the cap is tight, not absent: a rotation that grows nothing still lands", async () => {
    // {"label":"a","version":<22 chars>} is what the first seal stores; the cap is exactly that.
    const full = JSON.stringify({ label: "a", version: "x".repeat(22) }).length;
    const r = mounted({ ownerQuota: { objectBytes: full } });
    assert.equal((await PUT(r, "alice", { label: "a" })).status, 201);
    await sealed(r);
    await sealed(r, "alice", "v3");
  });
});

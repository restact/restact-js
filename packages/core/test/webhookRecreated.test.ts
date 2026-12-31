// ADR 0032 section 3: a key kept for a secret serves only the record and version it was read for. A secret deleted and
// created again at the same path, by anyone, is another record: neither its kept key nor a remembered failure carries over.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Rig } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { dep, listing, putRef } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";
import {
  KEY,
  keyReads,
  type PRig,
  pipeRig,
  REF,
  ROUTE,
  ready,
  send,
} from "./webhookPipeline.helpers.ts";

const NEXT = `whsec_${Buffer.alloc(32, 9).toString("base64")}`;
const verifiers = listing({ route: ROUTE, owner: "alice" });

let n = 0;
// A delivery no other test sent, so a refusal is the key's and never the replay guard's.
const deliver = (r: PRig, key: string) => {
  const body = new TextEncoder().encode(`{"n":${++n}}`);
  const t = Math.floor(Date.now() / 1000);
  return send(r, { body, headers: signed(r.scheme, key, body, { t }) });
};
const versionOf = async (r: PRig) => (await r.inner.getObject(`/@secrets${REF}`))?.members.version;
const remove = async (r: PRig, as = "alice") =>
  assert.equal((await r.call("DELETE", `/secrets${REF}`, { as, root: true })).status, 204);

// Bob's own secret at the path, which lists alice's route and lets alice read it.
async function bobs(r: PRig, value: string) {
  await putRef(r as unknown as Rig, { as: "bob", value, verifiers });
  const $policy = { read: ["owner", "sub:alice"], write: ["owner"], delete: ["owner"] };
  const res = await r.call("PUT", `/secrets${REF}`, {
    as: "bob",
    root: true,
    body: { $policy },
  });
  assert.ok(res.ok, await res.clone().text());
}

describe("a secret deleted and created again never meets the key kept for the old one", () => {
  const again: [string, (r: PRig) => Promise<void>][] = [
    ["by the same owner", (r) => putRef(r as unknown as Rig, { value: NEXT })],
    ["by another owner", (r) => bobs(r, NEXT)],
  ];
  for (const [who, create] of again) {
    it(`${who}: the old key stops at once and the new one verifies at once`, async () => {
      const r = pipeRig();
      await ready(r);
      assert.equal((await deliver(r, KEY)).status, 200, "the old key is now kept");
      const old = await versionOf(r);
      await remove(r);
      await assertProblem(await deliver(r, KEY), 503, "unavailable");
      assert.equal(r.audits.at(-1)?.reason, "secret-denied", "no record, no key");

      await create(r);
      assert.notEqual(await versionOf(r), old);
      await assertProblem(await deliver(r, KEY), 403, "signature-invalid");
      const res = await deliver(r, NEXT);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(r.runs.length, 2);
    });
  }

  it("with no value yet: the old key does not stand in for the missing one", async () => {
    const r = pipeRig();
    await ready(r);
    assert.equal((await deliver(r, KEY)).status, 200);
    await remove(r);
    const put = await r.call("PUT", `/secrets${REF}`, {
      as: "alice",
      root: true,
      body: { verifiers },
    });
    assert.equal(put.status, 201, await put.clone().text());
    await assertProblem(await deliver(r, KEY), 503, "unavailable");
    assert.equal(r.audits.at(-1)?.reason, "secret-unavailable");
    assert.equal(r.runs.length, 1);
  });

  it("by another owner who grants alice nothing: the old key does not stand in for the refusal", async () => {
    const r = pipeRig();
    await ready(r);
    assert.equal((await deliver(r, KEY)).status, 200);
    await remove(r);
    await putRef(r as unknown as Rig, { as: "bob", value: KEY, verifiers });
    await assertProblem(await deliver(r, KEY), 503, "unavailable");
    assert.equal(r.audits.at(-1)?.reason, "secret-denied");
  });

  // The owner asked for the removal, so the value is out of use from the claim on, whatever the backend answers.
  it("a DELETE that failed at the backend stops deliveries and deploys, and a new value starts them again", async () => {
    const r = pipeRig();
    await ready(r);
    assert.equal((await deliver(r, KEY)).status, 200, "the key is now kept");
    r.b.opts.failDelete = true;
    const del = await r.call("DELETE", `/secrets${REF}`, { as: "alice", root: true });
    await assertProblem(del, 503, "unavailable");
    r.b.opts.failDelete = false;
    assert.ok([...r.b.kept.values()].includes(KEY), "the backend still holds the value");
    const reads = keyReads(r);
    await assertProblem(await deliver(r, KEY), 503, "unavailable");
    assert.equal(r.audits.at(-1)?.reason, "secret-unavailable");
    await assertProblem(await dep(r, { over: { verify: r.scheme } }), 403, "secret-too-short");
    assert.equal(keyReads(r), reads, "the backend is not asked for it");

    await putRef(r as unknown as Rig, { value: NEXT });
    assert.equal((await r.inner.getObject(`/@secrets${REF}`))?.members.deleting, undefined);
    assert.deepEqual([...r.b.kept.values()], [NEXT], "the old value went with the rotation");
    assert.equal((await deliver(r, NEXT)).status, 200);
  });

  it("a failure remembered for the old one does not hold back the new one", async () => {
    const r = pipeRig();
    await ready(r);
    r.b.kept.clear();
    await assertProblem(await deliver(r, KEY), 503, "unavailable");
    assert.equal(r.audits.at(-1)?.reason, "secret-unavailable");
    await remove(r);
    await putRef(r as unknown as Rig, { value: NEXT });
    assert.equal((await deliver(r, NEXT)).status, 200);
  });
});

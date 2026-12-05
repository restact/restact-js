// ADR 0036 section 17 as ruled on 2026-12-05: a verified delivery's run, and the bytes it holds, are charged to the
// verb owner's webhook-account key, a key of its own with a share of the caller's size, never to the owner's own key.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adm, MiB, refusedRoot, until } from "./admission.helpers.ts";
import { CALLER_FULL, WEBHOOK_FULL } from "./clientTexts.helpers.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { dep, putRef } from "./webhook.helpers.ts";
import { type PRig, pipeRig, ready, send } from "./webhookPipeline.helpers.ts";

const OTHER = "OTHER";
// Bob's webhook verb runs this source, so a hold on alice's deliveries leaves his runs free.
const BOB = "BOB";
const id = (n: number) => `msg_${n}`;
const msg = (n: number) => new Uint8Array([n, 0x7b, 0x7d]);
const big = (n: number) => new Uint8Array(9 * MiB).fill(n);

// Runs of the sources `held` picks wait for open(); the rest answer at once. A valve opens it after 3 s so a call that
// should have been refused fails its assertion instead of hanging the suite.
function hold(r: PRig, held: (source: string) => boolean) {
  let open: () => void = () => {};
  const gate = new Promise<void>((res) => {
    open = res;
  });
  setTimeout(() => open(), 3000).unref();
  r.run(async (_o, c) => {
    if (held(c.source)) await gate;
    return "ok";
  });
  return () => open();
}
const holdDeliveries = (r: PRig) => hold(r, (s) => s !== OTHER && s !== BOB);
const holdOwnerCall = (r: PRig) => hold(r, (s) => s === OTHER);

// alice's own verb, not a webhook one: her calls to it are charged to her own key.
async function ownerVerb(r: PRig) {
  const res = await deploy(r, "c/d:w", {
    as: "alice",
    kind: "action",
    query: "http=true&exec=public",
    src: OTHER,
  });
  assert.equal(res.status, 201, await res.clone().text());
}
const ownerCall = (r: PRig, body: string | Uint8Array = "x") =>
  r.call("POST", "/c/d:w", { as: "alice", body });

// bob's webhook verb at e/f:v, with a reference of his own.
async function bobVerb(r: PRig) {
  await putRef(r as unknown as Rig, {
    as: "bob",
    path: "/vault/bob",
    verifiers: JSON.stringify([{ route: "e/f:v", owner: "bob" }]),
  });
  const res = await dep(r, {
    as: "bob",
    route: "e/f:v",
    src: BOB,
    over: { verify: r.scheme, verify_secret: "/vault/bob" },
  });
  assert.equal(res.status, 201, await res.clone().text());
}

describe("a verified delivery is admitted under the owner's webhook account, not the owner's key", () => {
  it("a delivery burst that fills the webhook share is 429 past it, while the owner's own call is admitted", async () => {
    const r = pipeRig({ admission: adm({ calls: 1, anonCalls: 8 }) });
    await ready(r);
    await ownerVerb(r);
    const open = holdDeliveries(r);
    const first = send(r, { id: id(1), body: msg(1) });
    await until(() => r.runs.length === 1, "the first delivery holds the webhook share");
    const refused = await send(r, { id: id(2), body: msg(2) });
    const rb = await refusedRoot(refused, 429, "quota");
    assert.ok(
      String(rb.detail).includes(WEBHOOK_FULL),
      "the delivery's 429 names the webhook account",
    );
    // The owner's key was never charged, so her one call is admitted.
    const own = await ownerCall(r);
    assert.equal(own.status, 200, "the owner's call is not refused by her deliveries");
    open();
    assert.equal((await first).status, 200);
  });

  it("the owner filling her own share does not refuse a signed delivery", async () => {
    const r = pipeRig({ admission: adm({ calls: 1, anonCalls: 8 }) });
    await ready(r);
    await ownerVerb(r);
    const open = holdOwnerCall(r);
    const own = ownerCall(r);
    await until(() => r.runs.some((x) => x.source === OTHER), "the owner's call holds her share");
    // A second call of hers is refused, which shows her share is full.
    const own2 = await ownerCall(r);
    const d = String((await assertProblem(own2, 429, "quota")).detail);
    assert.ok(d.includes(CALLER_FULL), `her own 429 keeps the caller text: ${d}`);
    assert.ok(!d.includes(WEBHOOK_FULL), d);
    assert.equal((await send(r, { id: id(1), body: msg(1) })).status, 200);
    open();
    assert.equal((await own).status, 200);
  });

  it("charges a delivery's in-flight body bytes to the webhook account: held deliveries leave the owner's byte share free", async () => {
    const r = pipeRig({ admission: adm({ bytes: 16 * MiB, anonBytes: 16 * MiB }) });
    await ready(r);
    await ownerVerb(r);
    const open = holdDeliveries(r);
    const first = send(r, { id: id(1), body: big(1) });
    await until(() => r.runs.length === 1, "the delivery holds 9 MiB");
    // 9 MiB held under the owner's key would leave under 16 MiB for this one.
    const own = await ownerCall(r, big(2));
    assert.equal(own.status, 200, "the owner's 9 MiB call fits beside the delivery's 9 MiB");
    open();
    assert.equal((await first).status, 200);
  });

  it("charges the owner's in-flight bytes to her own key: they do not eat the webhook account's byte share", async () => {
    const r = pipeRig({ admission: adm({ bytes: 16 * MiB, anonBytes: 16 * MiB }) });
    await ready(r);
    await ownerVerb(r);
    const open = holdOwnerCall(r);
    const own = ownerCall(r, big(2));
    await until(() => r.runs.some((x) => x.source === OTHER), "the owner's call holds 9 MiB");
    assert.equal((await send(r, { id: id(1), body: big(1) })).status, 200);
    open();
    assert.equal((await own).status, 200);
  });

  it("still bounds a burst: deliveries past the webhook account's byte share are refused 429", async () => {
    const r = pipeRig({ admission: adm({ bytes: 16 * MiB, anonBytes: 64 * MiB }) });
    await ready(r);
    const open = holdDeliveries(r);
    const first = send(r, { id: id(1), body: big(1) });
    await until(() => r.runs.length === 1, "the first delivery holds 9 MiB");
    const refused = await send(r, { id: id(2), body: big(2) });
    const rb = await refusedRoot(refused, 429, "quota");
    assert.ok(
      String(rb.detail).includes(WEBHOOK_FULL),
      "the byte refusal names the webhook account",
    );
    assert.equal(r.runs.length, 1, "the refused delivery did not run");
    open();
    assert.equal((await first).status, 200);
  });

  it("keeps each owner's webhook account apart: one owner's full account does not refuse another's delivery", async () => {
    const r = pipeRig({ admission: adm({ calls: 1, anonCalls: 8 }) });
    await ready(r);
    await bobVerb(r);
    const open = holdDeliveries(r);
    const first = send(r, { id: id(1), body: msg(1) });
    await until(() => r.runs.length === 1, "alice's account is full");
    await refusedRoot(await send(r, { id: id(2), body: msg(2) }), 429, "quota");
    const bobs = await send(r, { id: id(3), body: msg(3), path: "/e/f:v" });
    assert.equal(bobs.status, 200, await bobs.clone().text());
    open();
    assert.equal((await first).status, 200);
  });

  it("a refusal past the webhook share holds no claim and charges no account", async () => {
    const r = pipeRig({ admission: adm({ calls: 1, anonCalls: 8 }) });
    await ready(r);
    const open = holdDeliveries(r);
    const first = send(r, { id: id(1), body: msg(1) });
    await until(() => r.runs.length === 1, "the first delivery holds the share");
    await assertProblem(await send(r, { id: id(2), body: msg(2) }), 429, "quota");
    assert.equal(r.rec.claims.length, 1);
    assert.equal(r.rec.charges.length, 1);
    open();
    assert.equal((await first).status, 200);
  });
});

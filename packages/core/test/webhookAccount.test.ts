// ADR 0032 section 5 step 8: the verb owner's webhook account. A delivery that holds a claim is charged to the owner
// for the UTC day; one past deliveriesPerDay is 429 quota with its claim released and nothing run.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { memoryLedger } from "../src/ledger.ts";
import { clock, MS, until } from "./deadline.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { fail } from "./object.helpers.ts";
import { pipeRig, ready, send } from "./webhookPipeline.helpers.ts";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const msg = (n: number) => new Uint8Array([n, 0x7b, 0x7d]);

describe("the webhook account (step 8)", () => {
  afterEach(() => mock.timers.reset());

  it("charges the verb owner for the UTC day with the configured bound, once per claimed delivery", async () => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    const r = pipeRig({ webhooks: { deliveriesPerDay: 2 } });
    await ready(r);
    assert.equal((await send(r, { body: msg(1) })).status, 200);
    assert.deepEqual(r.rec.charges, [{ owner: "alice", window: Math.floor(NOW / DAY), bound: 2 }]);
  });

  it("a delivery past the bound is 429 quota, audited, its claim released, and the verb does not run", async () => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    const r = pipeRig({ webhooks: { deliveriesPerDay: 2 } });
    await ready(r);
    assert.equal((await send(r, { body: msg(1) })).status, 200);
    assert.equal((await send(r, { body: msg(2) })).status, 200);
    const third = await send(r, { body: msg(3) });
    const b = await assertProblem(third, 429, "quota");
    assert.match(String(b.detail), /the verb owner's webhook account is exhausted for today/);
    assert.equal(r.runs.length, 2, "the third did not run");
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["quota"],
    );
    await r.rec.until(() => r.rec.releases.length >= 1, 5000, "the release");
    assert.equal(r.rec.releases.length, 1, "the refused delivery's claim was released");
    assert.equal(r.rec.accepts.length, 2);
  });

  it("a charge that never settles is 504 with the verb's restact_verb, and nothing ran", async (t) => {
    const c = clock(t);
    const r = pipeRig({
      webhooks: { deliveriesPerDay: 2 },
      ledger: { inner: { ...memoryLedger(), charge: () => new Promise<never>(() => {}) } },
      requestTimeoutMs: MS,
    });
    await ready(r);
    const answer = send(r);
    await until(() => r.rec.charges.length === 1, "the charge");
    await c.advance(MS);
    await until(() => r.rec.releases.length === 1, "the release");
    await c.advance(5_000); // the bound on the release
    const body = await assertProblem(await answer, 504, "timeout");
    assert.equal(body.restact_verb, ":v");
    assert.equal(r.runs.length, 0);
  });

  it("every charge names the verb owner, whoever sent the delivery", async () => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    const r = pipeRig({ webhooks: { deliveriesPerDay: 1 } });
    await ready(r);
    assert.equal((await send(r, { body: msg(1) })).status, 200);
    await assertProblem(await send(r, { body: msg(2) }), 429, "quota");
    assert.ok(
      r.rec.charges.every((c) => c.owner === "alice"),
      "every charge names the verb owner",
    );
  });

  it("a replay is free: it is answered at step 7 and never charged", async () => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    const r = pipeRig({ webhooks: { deliveriesPerDay: 1 } });
    await ready(r);
    assert.equal((await send(r, { body: msg(1) })).status, 200);
    for (let i = 0; i < 3; i++) {
      const again = await send(r, { body: msg(1) });
      assert.equal(again.headers.get("restact-webhook-replay"), "1");
    }
    assert.equal(r.rec.charges.length, 1);
  });

  it("the account rolls over with the UTC day", async () => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    const r = pipeRig({ webhooks: { deliveriesPerDay: 1 } });
    await ready(r);
    assert.equal((await send(r, { body: msg(1) })).status, 200);
    await assertProblem(await send(r, { body: msg(2) }), 429, "quota");
    mock.timers.tick(DAY);
    assert.equal((await send(r, { body: msg(3) })).status, 200);
    assert.equal(r.rec.charges.at(-1)?.window, Math.floor((NOW + DAY) / DAY));
  });

  it("a delivery whose claim was released is charged again when it is retried", async () => {
    mock.timers.enable({ apis: ["Date"], now: NOW });
    const r = pipeRig({ webhooks: { deliveriesPerDay: 5 } });
    await ready(r);
    r.run(() => fail("trap", "boom", false));
    assert.ok((await send(r, { body: msg(1) })).status >= 400);
    r.run();
    assert.equal((await send(r, { body: msg(1) })).status, 200);
    assert.equal(r.rec.charges.length, 2);
  });

  it("an unsigned request is never charged and never claims", async () => {
    const r = pipeRig({ webhooks: { deliveriesPerDay: 5 } });
    await ready(r);
    await assertProblem(await send(r, { headers: {} }), 403, "signature-invalid");
    assert.equal(r.rec.claims.length, 0);
    assert.equal(r.rec.charges.length, 0);
  });
});

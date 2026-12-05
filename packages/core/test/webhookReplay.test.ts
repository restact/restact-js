// ADR 0032 section 5, steps 7 to 9: the replay guard's claim, the run as the anonymous root frame, and the answers a
// repeat, a concurrent duplicate and a full ledger get. Every case goes through the core's HTTP verb path.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { replayScope } from "../src/webhook.ts";
import { assertProblem } from "./helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { macOf, SCHEMES, signed } from "./webhookDelivery.helpers.ts";
import {
  BODY,
  code,
  KEY,
  PUBLIC,
  pipeRig,
  REF,
  ROUTE,
  ready,
  send,
  stored,
} from "./webhookPipeline.helpers.ts";

const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

describe("a genuine delivery runs the verb once, as anonymous, on the verified bytes", () => {
  for (const scheme of SCHEMES) {
    it(`${scheme}: 200, one run, the input is the exact body`, async () => {
      const r = pipeRig({ scheme });
      await ready(r);
      const res = await send(r);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(r.runs.length, 1, "the verb ran once");
      assert.ok(
        same(r.runs[0]?.input ?? new Uint8Array(), BODY),
        "the verified bytes, not a re-encoding",
      );
    });
  }

  // The credential on the request is not the run's principal, so a verb a bearer could write through cannot.
  it("runs as anonymous whatever credential the request carries", async () => {
    const r = pipeRig();
    await ready(r, { policy: { read: ["public"], write: ["sub:alice"] } });
    r.run((o) => o.set?.("hit", "by-alice"));
    const res = await send(r, { as: "alice" });
    assert.equal(
      res.status >= 400,
      true,
      "the write the anonymous principal may not make is refused",
    );
    assert.equal((await stored(r, "/a/b"))?.hit, undefined, "nothing was written as alice");
  });

  it("the control: the same verb writes where anonymous may", async () => {
    const r = pipeRig();
    await ready(r, { policy: PUBLIC });
    r.run((o) => o.set?.("hit", "yes"));
    const res = await send(r, { as: "alice" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await stored(r, "/a/b"))?.hit, "yes");
  });
});

describe("the replay guard", () => {
  it("claims once with the webhook shape: kind, owner, no fingerprint, no reserved bytes, the framed scope", async () => {
    const r = pipeRig({ scheme: "stripe" });
    await ready(r);
    const t = Math.floor(Date.now() / 1000);
    assert.equal((await send(r, { t })).status, 200);
    assert.equal(r.rec.claims.length, 1, "the ledger was reached (the intercept fired)");
    const c = r.rec.claims[0];
    assert.ok(c);
    assert.equal(c.kind, "webhook");
    assert.equal(c.owner, "alice", "the verb's owner, not the caller");
    assert.equal(c.fingerprint, undefined);
    assert.equal(c.reserveBytes, 0);
    const mac = macOf("stripe", KEY, BODY, t);
    assert.equal(
      c.scope,
      await replayScope(ROUTE, REF, mac),
      "SHA-256 framing of route, reference and MAC",
    );
    assert.equal(c.retainUntil, t * 1000 + 360_000, "the signed timestamp plus 360 s");
  });

  it("github has no timestamp: retained 72 hours from now", async () => {
    const r = pipeRig({ scheme: "github" });
    await ready(r);
    assert.equal((await send(r)).status, 200);
    const c = r.rec.claims[0];
    assert.ok(c);
    assert.ok(
      Math.abs(c.retainUntil - (c.now + 72 * 3600_000)) <= 1000,
      String(c.retainUntil - c.now),
    );
  });

  for (const scheme of SCHEMES) {
    it(`${scheme}: the same delivery again is 200, empty, marked a replay, and the verb does not run`, async () => {
      const r = pipeRig({ scheme });
      await ready(r);
      const t = Math.floor(Date.now() / 1000);
      assert.equal((await send(r, { t })).status, 200);
      const again = await send(r, { t });
      assert.equal(again.status, 200);
      assert.equal(again.headers.get("restact-webhook-replay"), "1");
      assert.equal(await again.text(), "");
      assert.equal(r.runs.length, 1, "the verb ran once");
      assert.deepEqual(
        r.audits.map((a) => a.reason),
        ["replay"],
      );
    });
  }

  it("a distinct delivery (another body) runs again", async () => {
    const r = pipeRig();
    await ready(r);
    assert.equal((await send(r)).status, 200);
    assert.equal((await send(r, { body: new Uint8Array([1, 2, 3]) })).status, 200);
    assert.equal(r.runs.length, 2);
  });

  it("a concurrent duplicate is 409 conflict while the first runs, then a replay once it finishes", async () => {
    const r = pipeRig();
    await ready(r);
    let open!: () => void;
    const gate = new Promise<void>((res) => {
      open = res;
    });
    r.run(async () => {
      await gate;
      return "ok";
    });
    const t = Math.floor(Date.now() / 1000);
    const first = send(r, { t });
    await r.rec.until(() => r.runs.length === 1, 5000, "the first run");
    const dup = await send(r, { t });
    await assertProblem(dup, 409, "conflict");
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["in-flight"],
    );
    assert.equal(r.runs.length, 1, "the duplicate did not run");
    open();
    assert.equal((await first).status, 200);
    const later = await send(r, { t });
    assert.equal(later.headers.get("restact-webhook-replay"), "1");
  });

  it("a full ledger is 503 unavailable, audited guard-full, and nothing runs", async () => {
    const r = pipeRig({ ledger: { claim: () => ({ state: "full" }) } });
    await ready(r);
    await assertProblem(await send(r), 503, "unavailable");
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["guard-full"],
    );
    assert.equal(r.runs.length, 0);
  });

  it("a ledger that throws is 503 with nothing run, and the next genuine delivery is not a replay", async () => {
    let broken = true;
    const r = pipeRig({
      ledger: {
        claim: (c, inner) => {
          if (broken) throw new Error("ledger down");
          return inner.claim(c);
        },
      },
    });
    await ready(r);
    const t = Math.floor(Date.now() / 1000);
    await assertProblem(await send(r, { t }), 503, "unavailable");
    assert.equal(r.runs.length, 0);
    broken = false;
    assert.equal((await send(r, { t })).status, 200);
    assert.equal(r.runs.length, 1);
  });

  it("Idempotency-Key is never read: two deliveries with different keys are one delivery", async () => {
    const idem = recordingLedger();
    const r = pipeRig({ idempotency: { ledger: idem.ledger } });
    await ready(r);
    const t = Math.floor(Date.now() / 1000);
    assert.equal(
      (await send(r, { t, headers: { ...sigOf(t), "idempotency-key": "k-1" } })).status,
      200,
    );
    const again = await send(r, { t, headers: { ...sigOf(t), "idempotency-key": "k-2" } });
    assert.equal(again.headers.get("restact-webhook-replay"), "1");
    assert.equal(r.runs.length, 1);
    assert.equal(idem.claims.length, 0, "the idempotency ledger was never asked");
    assert.ok(r.rec.claims.length > 0, "the webhook ledger was (the intercept fired)");
  });
});

const sigOf = (t: number) => signed("github", KEY, BODY, { t });

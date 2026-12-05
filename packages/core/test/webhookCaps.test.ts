// ADR 0032 sections 1 and 6 (Q7 (b)) and ADR 0029 section 1 as amended: the `webhooks.caps` option, and caps counted per
// kind, so a delivery never refuses a keyed request and a keyed request never refuses a delivery.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem } from "./helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { durableLedger, plain, whRig } from "./webhook.helpers.ts";
import { type PRig, pipeRig, ready, send } from "./webhookPipeline.helpers.ts";

const names = (cause: string) => (e: unknown) =>
  e instanceof TypeError && e.message.includes(cause);
const make = (caps: unknown) => () => whRig({ webhooks: { ledger: durableLedger(), caps } });
const MIB = 1024 * 1024;

describe("webhooks.caps is checked like idempotency.caps", () => {
  for (const v of [5, "x", [], [1], true]) {
    it(`${JSON.stringify(v)} is not a plain object: a TypeError naming caps`, () =>
      assert.throws(make(v), names("caps")));
  }
  for (const m of ["ownercount", "owner_count", "totalbytes", "extra"]) {
    it(`an unknown member ${m} is a TypeError naming it`, () =>
      assert.throws(make({ [m]: 1 }), names(m)));
  }
  const protoCaps = JSON.parse('{"__proto__": 1}') as Record<string, unknown>;
  for (const [label, caps, m] of [
    ["toString", { toString: 1 }, "toString"],
    ["constructor", { constructor: 5 }, "constructor"],
    ["a JSON-parsed __proto__", protoCaps, "__proto__"],
  ] as const) {
    it(`an inherited or reserved name (${label}) is a TypeError naming it`, () =>
      assert.throws(make(caps), names(m)));
  }
  for (const m of ["ownerCount", "ownerBytes", "totalCount", "totalBytes"]) {
    for (const v of [0, -1, 1.5, Number.NaN, "100", null, Number.MAX_SAFE_INTEGER + 1]) {
      it(`${m} of ${String(v)} is a TypeError naming it`, () =>
        assert.throws(make({ [m]: v }), names(m)));
    }
  }
  it("a null-prototype object, an empty one and every member at 1 are accepted", () => {
    assert.doesNotThrow(make(Object.assign(Object.create(null), { ownerCount: 3 })));
    assert.doesNotThrow(make({}));
    assert.doesNotThrow(make({ ownerCount: 1, ownerBytes: 1, totalCount: 1, totalBytes: 1 }));
  });
});

describe("what a delivery's claim carries as caps", () => {
  it("the defaults: ownerCount sized to the retention windows, totalCount to a claim's cost", async () => {
    const r = pipeRig();
    await ready(r);
    assert.equal((await send(r)).status, 200);
    assert.deepEqual(r.rec.claims[0]?.caps, {
      ownerCount: 262_144,
      ownerBytes: 16 * MIB,
      totalCount: 65_536,
      totalBytes: 256 * MIB,
    });
  });

  it("a given member replaces its default and the others keep theirs", async () => {
    const r = pipeRig({ webhooks: { caps: { ownerCount: 5 } } });
    await ready(r);
    assert.equal((await send(r)).status, 200);
    const caps = {
      ownerCount: 5,
      ownerBytes: 16 * MIB,
      totalCount: 65_536,
      totalBytes: 256 * MIB,
    };
    assert.deepEqual(r.rec.claims[0]?.caps, caps);
    await r.rec.until(() => r.rec.accepts.length >= 1, 1500, "the accept");
    assert.deepEqual(
      r.rec.accepts[0]?.caps,
      caps,
      "the delivery's accept carries the webhook caps",
    );
  });

  it("idempotency.caps does not reach a delivery's claim", async () => {
    const idem = recordingLedger();
    const r = pipeRig({
      webhooks: { caps: { ownerCount: 5 } },
      idempotency: { ledger: idem.ledger, caps: { ownerCount: 7, totalCount: 9 } },
    });
    await ready(r);
    assert.equal((await send(r)).status, 200);
    assert.equal(r.rec.claims[0]?.caps.ownerCount, 5);
    assert.equal(r.rec.claims[0]?.caps.totalCount, 65_536);
  });
});

// One ledger serves both options, as a host's store does. Each kind fills only its own caps.
describe("each kind counts only its own entries (ADR 0029 section 1 as amended)", () => {
  const KEYED = "c/d:w";
  async function shared(opts: { webhooks?: unknown; idempotency?: unknown }) {
    const rec = recordingLedger({ durable: true });
    const r = pipeRig({
      rec,
      webhooks: opts.webhooks as Record<string, unknown>,
      idempotency: { ledger: rec.ledger, ...(opts.idempotency as object) },
    });
    await ready(r);
    const d = await plain(r, [["out", "ok"]], KEYED);
    assert.equal(d.status, 201, await d.clone().text());
    return r;
  }
  let n = 0;
  const keyed = (r: PRig) =>
    r.call("POST", "/c/d:w", {
      as: "alice",
      body: "{}",
      headers: { "idempotency-key": `k${++n}` },
    });
  const delivery = (r: PRig) => send(r, { body: new Uint8Array([++n, 0x7b, 0x7d]) });

  for (const member of ["ownerCount", "totalCount"] as const) {
    it(`${member}: filling the webhook caps leaves an owner's keyed requests claiming`, async () => {
      const r = await shared({ webhooks: { caps: { [member]: 1 } } });
      assert.equal((await delivery(r)).status, 200);
      await assertProblem(await delivery(r), 503, "unavailable");
      assert.deepEqual(
        r.audits.map((a) => a.reason),
        ["guard-full"],
        "the same-kind control is full",
      );
      for (let i = 0; i < 3; i++) assert.equal((await keyed(r)).status, 200);
      assert.equal(r.rec.claims.filter((c) => c.kind === "idempotency").length, 3);
    });

    it(`${member}: filling the idempotency caps leaves an owner's deliveries claiming`, async () => {
      const r = await shared({ idempotency: { caps: { [member]: 1 } } });
      assert.equal((await keyed(r)).status, 200);
      await assertProblem(await keyed(r), 503, "unavailable");
      for (let i = 0; i < 3; i++) assert.equal((await delivery(r)).status, 200);
      assert.equal(r.rec.claims.filter((c) => c.kind === "webhook").length, 3);
    });
  }

  for (const member of ["ownerBytes", "totalBytes"] as const) {
    it(`${member}: the bytes an idempotency entry holds do not count against a delivery's caps`, async () => {
      const r = await shared({ webhooks: { caps: { [member]: 1 } } });
      assert.equal((await keyed(r)).status, 200);
      assert.equal(
        (await delivery(r)).status,
        200,
        "a webhook entry holds no bytes and meets no byte cap",
      );
    });
  }
});

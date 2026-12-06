// ADR 0029 section 8: the idempotency-key token follows the `idempotency` option, the one thing that makes the core honor
// Idempotency-Key. Without the option the header is ignored and nothing is advertised.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { discovery } from "./deploy.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { pipeRig } from "./webhookPipeline.helpers.ts";

const features = async (r: Parameters<typeof discovery>[0]) =>
  ((await (await discovery(r, "alice")).json()) as { service: { features: string[] } }).service
    .features;

describe("the idempotency-key token", () => {
  it("is advertised when idempotency is set", async () => {
    const rec = recordingLedger({ durable: true });
    const f = await features(pipeRig({ rec, idempotency: { ledger: rec.ledger } }));
    assert.ok(f.includes("idempotency-key"), f.join(","));
  });

  it("is not advertised without the option", async () => {
    const f = await features(pipeRig());
    assert.ok(!f.includes("idempotency-key"), f.join(","));
    // The rig is otherwise live, so a missing token is the option and not an empty list.
    assert.ok(f.includes("invocation-write-scope"));
  });
});

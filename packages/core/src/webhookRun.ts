// Webhook delivery steps 7 and 8 (ADR 0032 sections 5 to 7): the replay claim on the request ledger and the owner's
// webhook account. Steps 1 to 6 are webhookDelivery.ts; the finish is the caller's, from what it left in the hook.

import { type Deadline, RequestTimeout } from "./deadline.ts";
import { type Held, hex128, releaseClaim, sweepOnce } from "./idempotency.ts";
import { problem } from "./problem.ts";
import { retryAfterSeconds } from "./texts.ts";
import type { LedgerAnswer } from "./types.ts";
import type { DeliveryRecord, Verified } from "./webhookDelivery.ts";
import type { WebhooksCtx } from "./webhookDeploy.ts";

// A delivery's root frame and its claim: `req` is the request a delivery arrives on (absent for the MCP facet, which
// carries none), `held` is set once step 7 claimed, and `accept` says how the finish settles it (section 6).
export type Hook = { req?: Request; held?: Held; accept?: boolean };

const DAY_MS = 86_400_000;

// Step 7, then step 8, for a delivery whose signature step 6 accepted. A refusal is the answer; otherwise the claim is
// in `hook.held`, and whatever ends the delivery from here settles it through the finish.
export async function admitDelivery(
  wh: WebhooksCtx,
  dl: Deadline,
  rec: DeliveryRecord & { owner: string | null },
  v: Verified,
  hook: Hook,
): Promise<Response | undefined> {
  // Authentication refuses a record with no owner, so this only narrows the type.
  if (rec.owner === null) return problem(503, "unavailable");
  const owner = rec.owner;
  const now = Date.now();
  sweepOnce(wh, now);
  const held: Held = {
    scope: v.scope,
    holder: hex128(),
    retainUntil: v.retainUntil,
    ...(v.retainFloorMs === undefined ? {} : { retainFloorMs: v.retainFloorMs }),
  };
  let a: LedgerAnswer | undefined;
  // Set only if the gate reached the store, so a gate that threw first releases nothing.
  let pending: unknown;
  try {
    a = await dl.gate(
      (o) =>
        (pending = wh.ledger.claim(
          {
            kind: "webhook",
            scope: held.scope,
            owner,
            holder: held.holder,
            now,
            leaseUntil: now + wh.leaseMs,
            retainUntil: held.retainUntil,
            reserveBytes: 0,
            caps: wh.caps,
          },
          o,
        )),
    );
  } catch (e) {
    // The claim may land after the deadline; release acts only on this holder's claim.
    if (e instanceof RequestTimeout) {
      if (pending !== undefined) await releaseClaim(wh, held, pending, "webhook");
      throw e;
    }
    a = undefined;
  }
  switch ((a as { state?: unknown } | undefined)?.state) {
    case "claimed":
      hook.held = held;
      break;
    case "in-flight":
      wh.verifier.refused(rec, "in-flight");
      return problem(
        409,
        "request-in-flight",
        { "retry-after": retryAfterSeconds(undefined) },
        { detail: "a delivery with this signature is still in flight" },
      );
    case "done":
      wh.verifier.refused(rec, "replay");
      return new Response(null, { status: 200, headers: { "restact-webhook-replay": "1" } });
    case "full":
      wh.verifier.refused(rec, "guard-full");
      return problem(503, "unavailable");
    default:
      // A store failure or an answer the contract does not have: nothing ran.
      await releaseClaim(wh, held, undefined, "webhook");
      return problem(503, "unavailable");
  }

  // Step 8. A refusal leaves the claim in the hook, and the finish releases it (accept stays false).
  let charged: unknown;
  try {
    charged = await dl.gate((o) =>
      wh.ledger.charge(owner, Math.floor(now / DAY_MS), wh.deliveriesPerDay, o),
    );
  } catch (e) {
    if (e instanceof RequestTimeout) throw e;
  }
  if (charged === true) return undefined;
  if (charged === false) {
    wh.verifier.refused(rec, "quota");
    return problem(
      429,
      "quota",
      {},
      { detail: "the verb owner's webhook account is exhausted for today" },
    );
  }
  return problem(503, "unavailable");
}

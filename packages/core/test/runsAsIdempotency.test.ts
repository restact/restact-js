// ADR 0038 section 10: the Idempotency-Key claim is scoped to the request principal's subject, not the frame's. The
// claim reads the principal the switch replaces, so a wrong implementation makes every caller of an opted-in verb
// share the owner's key space. Each cell also checks the run was the owner's, so a missing switch is red here too.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectedPairwise } from "./identity.helpers.ts";
import { recordingLedger } from "./ledgerFakes.ts";
import { fRig, OWNER_WRITE, seed, trace, verbAt } from "./runsAsFrame.helpers.ts";

const R = "a/b:v";
async function make() {
  const led = recordingLedger();
  const r = fRig({ idempotency: { ledger: led.ledger } });
  await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
  await verbAt(r, R, [["id"]], { runs: true });
  return { r, led };
}
const send = (r: Awaited<ReturnType<typeof make>>["r"], as: string | null, key = "k-1") =>
  r.call("POST", `/${R}`, {
    ...(as === null ? {} : { as }),
    body: "x",
    headers: { "idempotency-key": key },
  });
// Reads the body once: a Response is consumed by its first read.
const ranAsOwner = async (res: Response) => {
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.equal(trace(JSON.parse(text)).view?.subject, expectedPairwise("alice", "alice"));
  return text;
};

describe("Idempotency-Key on a verb that runs as its owner", () => {
  it("bob and carol sending one key both run, each as the owner", async () => {
    const { r, led } = await make();
    const b = await send(r, "bob");
    const c = await send(r, "carol");
    assert.ok(led.claims.length >= 2, "the ledger was asked for each (the intercept fired)");
    assert.equal(r.calls.length, 2, "carol's request was not a replay of bob's");
    await ranAsOwner(b);
    await ranAsOwner(c);
  });
  it("bob repeating the key replays without running the verb again", async () => {
    const { r } = await make();
    const first = await ranAsOwner(await send(r, "bob"));
    const again = await send(r, "bob");
    assert.equal(r.calls.length, 1, "the repeat did not run");
    assert.equal(await again.text(), first);
  });
  it("the owner's own key is a different request from bob's", async () => {
    const { r } = await make();
    await send(r, "bob");
    await send(r, "alice");
    assert.equal(r.calls.length, 2);
  });
  it("an anonymous real caller's key is ignored: both calls run and the ledger is never asked", async () => {
    const { r, led } = await make();
    const a = await send(r, null);
    const b = await send(r, null);
    assert.equal(r.calls.length, 2, "no replay for the anonymous caller");
    assert.equal(led.claims.length, 0, "the ledger was never asked");
    await ranAsOwner(a);
    await ranAsOwner(b);
  });
});

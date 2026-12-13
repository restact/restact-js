// ADR 0038 section 10: the executor context of a frame that switched to its owner says runsAs "owner", and the
// caller stays the request's principal. Cell M1 (R2 re-review): a verified webhook delivery of an owner-run verb.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dep as raDep, raRig } from "./runsAs.helpers.ts";
import { dep, KEY, PATH, putRef, whRig } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";

type Ctx = { route: string; owner: string | null; caller: unknown; runsAs?: unknown };
const BODY = new Uint8Array([0x7b, 0x7d]);
const ctxOf = (core: unknown, opts: unknown) => {
  const id = (opts as { correlationId?: string } | undefined)?.correlationId;
  assert.equal(typeof id, "string", "the call carries a correlationId");
  return (core as { executorContext(id: string): Ctx | undefined }).executorContext(id as string);
};

async function deliver(runs: "owner" | "caller") {
  const r = whRig({ runsAsOwner: true, objectBinding: "implicit" });
  await putRef(r);
  const res = await dep(r, { over: { runs_as: runs } });
  assert.equal(res.status, 201, await res.clone().text());
  r.runner.calls.length = 0;
  const d = await r.call("POST", PATH, {
    as: null,
    body: BODY,
    headers: {
      "content-type": "application/octet-stream",
      ...signed("github", KEY, BODY, { t: Math.floor(Date.now() / 1000), id: "msg_exec" }),
    },
  });
  assert.equal(d.status, 200, await d.clone().text());
  // The intercept: the verified delivery reached the runner, so the context below is the run's own.
  assert.equal(r.runner.calls.length, 1, "the verified delivery ran once");
  return ctxOf(r.core, r.runner.calls[0]?.opts);
}

describe("executor context of a verified webhook delivery", () => {
  it("an owner-run verb's delivery says runsAs owner, and its caller does not name the owner", async () => {
    const c = await deliver("owner");
    assert.equal(c?.runsAs, "owner");
    assert.equal(c?.owner, "alice");
    // The caller is the request's principal: anonymous, since the sender holds no credential.
    assert.ok(!JSON.stringify(c?.caller).includes("alice"), JSON.stringify(c?.caller));
  });
  it("the control: a caller-run gated verb's delivery carries no runsAs", async () => {
    const c = await deliver("caller");
    assert.ok(c, "the context is known");
    assert.ok(!("runsAs" in c), JSON.stringify(c));
  });
});

describe("executor context of an authenticated call", () => {
  it("bob's call of alice's owner-run verb says runsAs owner and names bob as the caller", async () => {
    const r = raRig();
    assert.equal((await raDep(r, "alice", "runs_as=owner&exec=public")).status, 201);
    assert.equal(
      (await r.call("POST", "/animals/dogs/fido:noise", { as: "bob", body: "x" })).status,
      200,
    );
    assert.equal(r.stub.calls.length, 1, "the verb ran");
    const c = ctxOf(r.core, r.stub.calls[0]?.opts);
    assert.equal(c?.runsAs, "owner");
    assert.ok(JSON.stringify(c?.caller).includes("bob"), JSON.stringify(c?.caller));
  });
});

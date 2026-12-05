// ADR 0032 section 5: the steps run in order on the whole path, and a refusal at one step reaches none after it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProblem } from "./helpers.ts";
import { signed, WRONG_KEY } from "./webhookDelivery.helpers.ts";
import { keyReads, type PRig, patterned, pipeRig, ready, send } from "./webhookPipeline.helpers.ts";

// A stored requirement the server cannot meet makes step 3 refuse 501; the execute policy cannot, since a gated verb
// admits anonymous.
async function unmeetable(r: PRig) {
  const cur = (await r.innerVerbs.list()).items.at(0);
  if (!cur) throw new Error("no record");
  const { version, ...bare } = (await r.innerVerbs.get(cur.pattern, cur.name)) as {
    version: string;
    declarations: Record<string, unknown>;
  };
  bare.declarations = { ...bare.declarations, requiresFeatures: ["x-not-advertised"] };
  assert.notEqual(await r.innerVerbs.put?.(bare as never, version), false);
}

const none = (r: PRig) => {
  assert.equal(r.runs.length, 0, "the verb did not run");
  assert.equal(r.rec.claims.length, 0, "no claim");
  assert.equal(r.rec.charges.length, 0, "no charge");
};

describe("the order of the steps through the core", () => {
  it("1 before 3: a body over maxBytes is 413 even where step 3 would refuse", async () => {
    const r = pipeRig({ webhooks: { maxBytes: 8 } });
    await ready(r);
    await unmeetable(r);
    // The wire code is payload-too-large; "too-large" is the audit reason.
    await assertProblem(await send(r, { body: new Uint8Array(64) }), 413, "payload-too-large");
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["too-large"],
    );
    none(r);
  });

  it("3 before 4: a record whose requirement is unmet is 501 for a request with no signature fields", async () => {
    const r = pipeRig();
    await ready(r);
    await unmeetable(r);
    await assertProblem(await send(r, { headers: {} }), 501, "unsupported-feature");
    assert.equal(r.audits.length, 0, "step 4 never judged the request");
    none(r);
  });

  it("2 before 3: a delivery to a path that is not the record's pattern is 403 wrong-route", async () => {
    const r = pipeRig();
    await ready(r);
    const deployReads = keyReads(r);
    await patterned(r, "e/{id}");
    const b = await assertProblem(await send(r, { path: "/e/x:v" }), 403, "forbidden");
    assert.equal(b.detail, "this verb accepts only signed deliveries at its own route");
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["wrong-route"],
    );
    assert.equal(keyReads(r), deployReads, "no key was read beyond the deploy's");
    none(r);
  });

  it("4 before 5: a missing field is refused before any key is read", async () => {
    const r = pipeRig();
    await ready(r);
    const deployReads = keyReads(r);
    await assertProblem(await send(r, { headers: {} }), 403, "signature-invalid");
    assert.equal(keyReads(r), deployReads, "no key was read beyond the deploy's");
    none(r);
  });

  it("5 before 7: a key that does not resolve is 503 and claims nothing", async () => {
    const r = pipeRig();
    await ready(r);
    r.b.kept.clear();
    await assertProblem(await send(r), 503, "unavailable");
    none(r);
  });

  it("6 before 7: a forged MAC claims nothing, charges nothing and is audited mismatch", async () => {
    const r = pipeRig();
    await ready(r);
    const body = new Uint8Array([1, 2, 3]);
    const b = await assertProblem(
      await send(r, { body, headers: signed("github", WRONG_KEY, body) }),
      403,
      "signature-invalid",
    );
    assert.match(String(b.detail), /does not match/);
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["mismatch"],
    );
    none(r);
  });

  it("a forged delivery does not use up the genuine one: the genuine bytes still run once", async () => {
    const r = pipeRig();
    await ready(r);
    await assertProblem(
      await send(r, { headers: signed("github", WRONG_KEY, new Uint8Array([9])) }),
      403,
      "signature-invalid",
    );
    assert.equal((await send(r)).status, 200);
    assert.equal(r.runs.length, 1);
  });
});

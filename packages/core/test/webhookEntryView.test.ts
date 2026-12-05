// ADR 0032 section 5 step 3 (Q1 (a)): on a verify-gated verb entryView skips the scheme's fields, so step 4 judges
// their bytes and a bad byte there is malformed-header, not entryView's 400. Every other declared field is judged as
// on any verb.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Rig } from "./dataPlane.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { dep, putRef } from "./webhook.helpers.ts";
import { signed } from "./webhookDelivery.helpers.ts";
import { BODY, KEY, pipeRig, ready, send } from "./webhookPipeline.helpers.ts";

const readField =
  (name: string, into: { v?: unknown }) => (_o: unknown, c: { opts: { imports?: unknown } }) => {
    const q = (c.opts.imports as { request: { header(n: string): unknown } }).request;
    into.v = q.header(name);
    return "ok";
  };

async function declaring(over: Record<string, string>) {
  const r = pipeRig();
  await putRef(r as unknown as Rig);
  const res = await dep(r as unknown as Rig, { over: { verify: "github", ...over } });
  assert.equal(res.status, 201, await res.clone().text());
  return r;
}

describe("a gated verb that declares the scheme's own field (Q1 (a))", () => {
  it("a byte outside visible ASCII in the scheme's field is 403 signature-invalid malformed-header, never 400", async () => {
    const r = await declaring({ request_headers: "x-hub-signature-256" });
    const good = signed("github", KEY, BODY);
    const bad = { "x-hub-signature-256": `${good["x-hub-signature-256"]}\x7f` };
    const res = await send(r, { headers: bad });
    const b = await assertProblem(res, 403, "signature-invalid");
    assert.match(String(b.detail), /malformed-header/);
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["malformed-header"],
    );
    assert.equal(r.runs.length, 0);
    assert.equal(r.rec.claims.length, 0, "refused before the ledger");
  });

  it("the verb reads the value step 4 accepted, as sent", async () => {
    const r = await declaring({ request_headers: "x-hub-signature-256" });
    const seen: { v?: unknown } = {};
    r.run(readField("x-hub-signature-256", seen));
    const sig = signed("github", KEY, BODY);
    assert.equal((await send(r, { headers: sig })).status, 200);
    assert.equal(seen.v, sig["x-hub-signature-256"]);
  });

  it("a declared field that is not the scheme's is still judged by entryView: a bad byte is 400 invalid-input", async () => {
    const r = await declaring({ request_headers: "x-hub-signature-256,accept-language" });
    const res = await send(r, {
      headers: { ...signed("github", KEY, BODY), "accept-language": "en\x7f" },
    });
    await assertProblem(res, 400, "invalid-input");
    assert.equal(r.runs.length, 0);
  });

  it("a gated verb that declares no field behaves the same: a bad byte in the scheme's field is malformed-header", async () => {
    const r = pipeRig();
    await ready(r);
    const good = signed("github", KEY, BODY);
    const res = await send(r, {
      headers: { "x-hub-signature-256": `${good["x-hub-signature-256"]}\x7f` },
    });
    const b = await assertProblem(res, 403, "signature-invalid");
    assert.match(String(b.detail), /malformed-header/);
  });
});

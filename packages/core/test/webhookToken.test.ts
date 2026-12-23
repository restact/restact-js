// ADR 0032 section 1 and 5: the token, the scheme list, the discovery entry and the end of the 501 hold. All of it
// follows the `webhooks` option: without it nothing here appears and a gated record stays held.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { discovery } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { whRig } from "./webhook.helpers.ts";
import { KEY, pipeRig, REF, ready, send } from "./webhookPipeline.helpers.ts";

type Doc = {
  service: { features: string[]; httpVerbs?: { webhookSchemes?: string[] } };
  verbs?: { route: string; verb: { httpVerb?: { verify?: Record<string, unknown> } } }[];
};
const doc = async (r: Parameters<typeof discovery>[0], as: string | null = "alice") =>
  (await (await discovery(r, as)).json()) as Doc;

describe("the webhook-verification token", () => {
  it("is advertised exactly when webhooks is set", async () => {
    const on = await doc(pipeRig());
    assert.ok(on.service.features.includes("webhook-verification"));
    const off = await doc(whRig({ webhooks: null }));
    assert.ok(!off.service.features.includes("webhook-verification"));
    assert.equal(off.service.httpVerbs?.webhookSchemes, undefined);
  });

  it("service.httpVerbs.webhookSchemes names the four registered schemes", async () => {
    const d = await doc(pipeRig());
    assert.deepEqual([...(d.service.httpVerbs?.webhookSchemes ?? [])].sort(), [
      "github",
      "slack",
      "standard-webhooks",
      "stripe",
    ]);
  });
});

describe("the hold on a gated verb ends with the option", () => {
  it("a gated verb is listed, and a delivery to it is served, not 501", async () => {
    const r = pipeRig();
    await ready(r);
    const d = await doc(r);
    assert.ok(
      (d.verbs ?? []).some((v) => v.route.replace(/^\//, "") === "a/b:v"),
      "listed",
    );
    assert.equal((await send(r)).status, 200);
  });

  it("an unsigned request is the signature refusal, not unsupported-feature", async () => {
    const r = pipeRig();
    await ready(r);
    await assertProblem(await send(r, { headers: {} }), 403, "signature-invalid");
  });
});

describe("what discovery and list_verbs show of a gated verb", () => {
  const entryOf = (d: Doc) => d.verbs?.find((v) => v.route.replace(/^\//, "") === "a/b:v");

  for (const who of ["alice", null]) {
    it(`discovery for ${who ?? "anonymous"}: verify is the scheme alone, never the reference, key or owner`, async () => {
      const r = pipeRig();
      await ready(r);
      const d = await doc(r, who);
      const e = entryOf(d);
      assert.ok(e, "listed");
      assert.deepEqual(e.verb.httpVerb?.verify, { scheme: "github" });
      const text = JSON.stringify(e);
      assert.ok(!text.includes(REF) && !text.includes(KEY), "no reference path or key");
      assert.ok(!text.includes("acceptedBy") && !text.includes("accepted_by"), "no acceptedBy");
    });
  }

  it("list_verbs equals discovery's verbs but for the mount's seal, gated entry included", async () => {
    const r = pipeRig({ mcp: true });
    await ready(r);
    const verbs = (await doc(r)).verbs ?? [];
    const want = verbs.filter((e) => !e.route.endsWith(":seal"));
    assert.equal(verbs.length - want.length, 1, "discovery lists one seal, for the one mount");
    const res = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_verbs", arguments: {} },
        }),
      }),
      {},
      null,
    );
    const out = (await res.json()) as { result: { structuredContent: { verbs: unknown[] } } };
    assert.deepEqual(out.result.structuredContent.verbs, want);
    const text = JSON.stringify(out.result.structuredContent);
    assert.ok(
      text.includes('"scheme":"github"') && !text.includes(REF) && !text.includes("acceptedBy"),
    );
  });
});

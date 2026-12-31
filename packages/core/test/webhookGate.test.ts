// ADR 0032 section 5, "Entry gate": a verify-gated verb runs only for a signed delivery at its own route. A composed
// call, core.invoke and MCP call_action reach it with no delivery, so none of them runs it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calls } from "./compose.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { who } from "./invoke.helpers.ts";
import { keyReads, pipeRig, ready } from "./webhookPipeline.helpers.ts";

const DETAIL = "this verb accepts only signed deliveries at its own route";
const childRuns = (r: ReturnType<typeof pipeRig>) =>
  r.runs.filter((x) => x.source !== "PARENT").length;

describe("a composed call to a gated verb", () => {
  it("is 403 forbidden at the child, passed up, before the child runs, reads a key or claims", async () => {
    const r = pipeRig();
    await ready(r);
    const deployReads = keyReads(r);
    r.run((_o, c) => {
      if (c.source !== "PARENT") return "ok";
      const imp = (
        c.opts.imports as {
          compose: { invoke(r: string, i: Uint8Array, o: unknown): Promise<unknown> };
        }
      ).compose;
      return imp.invoke("a/b:v", new Uint8Array(), { remainingMs: c.opts.deadlineMs });
    });
    const d = await deploy(r, "p:v", {
      as: "alice",
      kind: "action",
      query: `${calls("a/b:v")}&exec=public`,
      src: "PARENT",
    });
    assert.equal(d.status, 201, await d.clone().text());
    const res = await r.call("POST", "/p:v", { as: "alice", body: "" });
    const b = await assertProblem(res, 403, "forbidden");
    assert.equal(b.detail, DETAIL);
    assert.equal(r.runs.length, 1, "only the parent ran (the intercept fired)");
    assert.equal(childRuns(r), 0);
    assert.equal(keyReads(r), deployReads, "no key was read beyond the deploy's");
    assert.equal(r.rec.claims.length, 0);
    assert.equal(r.audits.length, 0, "a call that is not a delivery is not audited as one");
  });
});

describe("core.invoke of a gated verb", () => {
  it("is 403 forbidden with the gate's detail and never runs", async () => {
    const r = pipeRig();
    await ready(r);
    const deployReads = keyReads(r);
    const out = await r.core.invoke("a/b:v", new Uint8Array(), { principal: who("alice") });
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.deepEqual([out.status, out.code, out.detail], [403, "forbidden", DETAIL]);
    assert.equal(r.runs.length, 0);
    assert.equal(keyReads(r), deployReads, "no key was read beyond the deploy's");
    assert.equal(r.rec.claims.length, 0);
  });

  it("an ungated verb beside it still runs (the gate is the verb's declaration, not the route's shape)", async () => {
    const r = pipeRig();
    await ready(r);
    const d = await deploy(r, "c/d:w", {
      as: "alice",
      kind: "action",
      query: "http=true&exec=public",
      src: "PLAIN",
    });
    assert.equal(d.status, 201);
    const out = await r.core.invoke("c/d:w", new Uint8Array(), { principal: who("alice") });
    assert.equal(out.ok, true, JSON.stringify(out));
  });
});

describe("MCP call_action on a gated verb", () => {
  const call = async (r: ReturnType<typeof pipeRig>, route: string, name = "call_action") => {
    const res = await r.core.fetch(
      new Request(`http://localhost${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-as": "alice" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: { route } },
        }),
      }),
      {},
      null,
    );
    const out = (await res.json()) as {
      result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
      error?: unknown;
    };
    assert.equal(out.error, undefined, JSON.stringify(out.error));
    assert.ok(out.result);
    return out.result;
  };

  it("is 403 signature-invalid missing-header, the answer a delivery with no fields gets, and never runs", async () => {
    const r = pipeRig({ mcp: true });
    await ready(r);
    const res = await call(r, "a/b:v");
    assert.equal(res.isError, true);
    assert.equal(res.structuredContent?.status, 403);
    assert.equal(res.structuredContent?.restact_code, "signature-invalid");
    assert.match(String(res.structuredContent?.detail), /missing-header/);
    assert.equal(r.runs.length, 0);
    assert.equal(r.rec.claims.length, 0);
    assert.deepEqual(
      r.audits.map((a) => a.reason),
      ["missing-header"],
    );
  });

  it("call_function of a gated action is 405 before the signature check: nothing audited, claimed or run", async () => {
    const r = pipeRig({ mcp: true });
    await ready(r);
    const res = await call(r, "a/b:v", "call_function");
    assert.equal(res.structuredContent?.status, 405);
    assert.equal(res.structuredContent?.restact_code, "method-not-allowed");
    assert.equal(r.runs.length, 0);
    assert.equal(r.rec.claims.length, 0);
    assert.equal(r.audits.length, 0);
  });

  it("an earlier step refuses first: a route no verb answers to is 404, not a signature refusal", async () => {
    const r = pipeRig({ mcp: true });
    await ready(r);
    const res = await call(r, "a/b:missing");
    assert.equal(res.isError, true);
    assert.equal(res.structuredContent?.status, 404);
    assert.equal(r.audits.length, 0);
  });
});

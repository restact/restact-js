// ADR 0023 section 5 through the Express adapter (both majors) over real HTTP: the detail texts, Retry-After and
// /mcp reach the client as the core made them.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Principal, PrincipalProvider } from "@restact/core";
import { createCore, memoryStore } from "../../core/src/index.ts";
import { restact } from "../src/index.ts";
import { BASE, deploy, listen, MAJORS } from "./harness.ts";

const NOTHING_RAN = "nothing ran, so the request can be retried";
const MAY_HAVE_WRITTEN = "the verb may have written, so check state before retrying";
const MARK = "DRIVER-TEXT-MARKER-7f3a";

// A runner whose answer the test sets; `calls` proves the core reached it.
function fakeRunner() {
  const s = {
    calls: 0,
    answer: undefined as unknown,
    preempts: true,
    invoke() {
      s.calls++;
      return Promise.resolve(s.answer as never);
    },
  };
  return s;
}
const minted = (code: string, extra: Record<string, unknown> = {}) => ({
  ok: false as const,
  error: { code, message: MARK, minted: true, ...extra },
});

const ALICE: Principal = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map() };

for (const [name, ex] of MAJORS) {
  describe(`client texts through ${name}`, () => {
    const runner = fakeRunner();
    let srv: Awaited<ReturnType<typeof listen>>;
    before(async () => {
      const m = memoryStore();
      const principal: PrincipalProvider = {
        configured: true,
        identityFields: ["authorization"],
        challenge: 'Bearer realm="restact"',
        authenticate: () => Promise.resolve({ principal: ALICE }),
      };
      const core = createCore({
        basePath: BASE,
        runner,
        etagKey: "k".repeat(32),
        objects: m.objects,
        verbs: m.verbs,
        artifacts: m.artifacts,
        principal,
        mcp: true,
      });
      const app = ex();
      app.use(BASE, restact(core));
      srv = await listen(app);
      await deploy(srv.origin, "a:v");
    });
    after(() => srv.close());

    const call = async (answer: unknown) => {
      runner.answer = answer;
      const before = runner.calls;
      const res = await fetch(`${srv.origin}${BASE}/act/a:v`, { method: "POST", body: "x" });
      assert.equal(runner.calls, before + 1, "the runner was reached");
      return { res, body: (await res.json()) as { detail?: string } };
    };
    const viaMcp = async (answer: unknown) => {
      runner.answer = answer;
      const res = await fetch(`${srv.origin}${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "call_action", arguments: { route: "a:v" } },
        }),
      });
      return (await res.json()) as {
        result: { structuredContent: { detail?: string }; _meta?: Record<string, unknown> };
      };
    };

    it("a driver's retryAfterMs of 2500 is Retry-After 3 and says nothing ran", async () => {
      const { res, body } = await call(minted("unavailable", { retryAfterMs: 2500 }));
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "3");
      assert.equal(body.detail, `the verb runner is unavailable; ${NOTHING_RAN}`);
      assert.ok(!JSON.stringify(body).includes(MARK));
    });

    it("a minted timeout is 504, says it may have written and has no Retry-After", async () => {
      const { res, body } = await call(minted("timeout", { retryAfterMs: 2500 }));
      assert.equal(res.status, 504);
      assert.equal(res.headers.get("retry-after"), null);
      assert.equal(body.detail, `the verb exceeded its time limit; ${MAY_HAVE_WRITTEN}`);
    });

    it("/mcp carries the same detail and no retry member", async () => {
      const out = await viaMcp(minted("unavailable", { retryAfterMs: 2500 }));
      assert.equal(
        out.result.structuredContent.detail,
        `the verb runner is unavailable; ${NOTHING_RAN}`,
      );
      const members = Object.keys(out.result.structuredContent).concat(
        Object.keys(out.result._meta ?? {}),
      );
      assert.deepEqual(
        members.filter((k) => /retry/i.test(k)),
        [],
      );
    });
  });
}

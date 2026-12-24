// The root path holds no object, so a one-segment "{id}" mount does not cover it and no way to reach a verb finds seal
// there: a value sealed at the root could not be read, shared or deleted.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSecrets } from "../src/secrets.ts";
import { composeRig } from "./compose.helpers.ts";
import { assertProblem, BASE } from "./helpers.ts";
import { who } from "./invoke.helpers.ts";
import { act, type Ctx, enc, post } from "./native.helpers.ts";
import { backendOf, type MRig, mounted, VALUE } from "./secrets.helpers.ts";

const ROOT = ":seal";
const input = JSON.stringify({ value: VALUE });
const oneSegment = (o: { mcp?: true } = {}) => mounted({ mounts: ["{id}"], ...o });

function untouched(r: MRig) {
  assert.deepEqual(r.b.ops, [], "no backend call");
  assert.deepEqual(r.spy.calls, [], "no object store call");
  assert.deepEqual(r.verbs.calls, [], "no verb store call");
}

describe("seal at the root path under a one-segment {id} mount", () => {
  for (const as of ["alice", undefined]) {
    it(`POST as ${as ?? "anonymous"} is 404 and touches nothing`, async () => {
      const r = oneSegment();
      const res = await r.call("POST", `/${ROOT}`, { ...(as ? { as } : {}), body: input });
      await assertProblem(res, 404, "not-found");
      untouched(r);
    });
  }

  for (const method of ["GET", "OPTIONS"]) {
    it(`${method} is 404, as off a mount`, async () => {
      const r = oneSegment();
      const res = await r.call(method, `/${ROOT}`, { as: "alice" });
      assert.equal(res.status, 404);
      untouched(r);
    });
  }

  it("core.invoke is not-found and touches nothing", async () => {
    const r = oneSegment();
    const out = await r.core.invoke(ROOT, enc(input), { principal: who("alice") });
    assert.deepEqual(
      { ok: out.ok, status: out.ok ? 200 : out.status, code: out.ok ? "" : out.code },
      { ok: false, status: 404, code: "not-found" },
    );
    untouched(r);
  });

  for (const name of ["call_action", "call_function"]) {
    it(`MCP ${name} is a 404 tool error and touches nothing`, async () => {
      const r = oneSegment({ mcp: true });
      const res = await r.core.fetch(
        new Request(`http://localhost${BASE}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-as": "alice" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: { route: ROOT, input: { value: VALUE } } },
          }),
        }),
        {},
        null,
      );
      const { result } = (await res.json()) as {
        result?: {
          isError?: boolean;
          structuredContent?: { status?: number; restact_code?: string };
        };
      };
      assert.equal(result?.isError, true);
      assert.equal(result?.structuredContent?.status, 404);
      assert.equal(result?.structuredContent?.restact_code, "not-found");
      untouched(r);
    });
  }

  it("a composed call gets not-found, and the backend is not called", async () => {
    const codes: string[] = [];
    const b = backendOf();
    const r = composeRig({
      nativeVerbs: [
        act(
          "n:a",
          async (c: Ctx) => {
            try {
              await c.compose(ROOT, enc(input));
              codes.push("ran");
            } catch (e) {
              codes.push((e as { code: string }).code);
            }
            return enc("done");
          },
          { calls: [{ route: ROOT, kind: "action" }] },
        ),
      ],
      secrets: { mounts: ["{id}"], backend: b },
    });
    const res = await post(r, "n:a");
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(codes, ["not-found"]);
    assert.deepEqual(b.ops, []);
    assert.deepEqual(r.spy.calls, [], "no object store call");
  });

  it("control: a one-segment path is sealed", async () => {
    const r = oneSegment();
    const res = await r.call("POST", "/other:seal", { as: "alice", body: input });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.b.ops.filter((o) => o.op === "put").length, 1);
  });
});

describe("isMount", () => {
  // [pattern, path, whether the pattern covers it]
  const cases: [string, string, boolean][] = [
    ["{id}", "/", false],
    ["{id}", "", false],
    ["{id}", "/a", true],
    ["vault/{id}", "/vault/", false],
    ["vault/{id}", "/vault/db", true],
    ["{id}/{id}", "//", false],
    ["{id}/key", "//key", false],
    ["{id}/key", "/a/key", true],
    ["vault", "/vault", true],
    ["vault", "/", false],
  ];
  for (const [pattern, path, want] of cases) {
    it(`${pattern} ${want ? "covers" : "does not cover"} ${JSON.stringify(path)}`, () => {
      assert.equal(
        checkSecrets({ mounts: [pattern], backend: backendOf() }, 1024).isMount(path),
        want,
      );
    });
  }
});

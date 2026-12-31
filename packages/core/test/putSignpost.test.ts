// A refused PUT that meant to create a verb says how one is created and edited (draft Verb invocation, Other methods).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VerbStore } from "../src/index.ts";
import { deploy, putCode, ROUTE, rig, SRC, stored, VERB } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";

const signposted = (body: Record<string, unknown>) => {
  assert.match(String(body.detail), /POST \/act\/modules/);
  assert.match(String(body.detail), /\/code/);
};
const putBare = (r: ReturnType<typeof rig>) =>
  r.call("PUT", VERB, { as: "alice", body: SRC, headers: { "content-type": "text/javascript" } });

describe("a refused PUT names POST /act/modules and /code", () => {
  for (const [kind, allow] of [
    ["action", "POST, OPTIONS"],
    ["function", "GET, HEAD, OPTIONS"],
  ] as const) {
    it(`on a bare ${kind}: 405 with Allow`, async () => {
      const r = rig();
      assert.equal((await deploy(r, ROUTE, { as: "alice", kind })).status, 201);
      const res = await putBare(r);
      assert.equal(res.headers.get("allow"), allow);
      signposted(await assertProblem(res, 405, "method-not-allowed"));
    });
  }

  it("on a bare address that selects no verb: 404", async () => {
    const r = rig();
    signposted(await assertProblem(await putBare(r), 404, "not-found"));
    assert.deepEqual(await stored(r), []);
  });

  it("on /code where no verb of the name is defined or inherited: 404", async () => {
    const r = rig();
    signposted(await assertProblem(await putCode(r, VERB, { as: "alice" }), 404, "not-found"));
    assert.deepEqual(await stored(r), []);
  });

  it("not for another method", async () => {
    const r = rig();
    const missing = await assertProblem(
      await r.call("DELETE", VERB, { as: "alice" }),
      404,
      "not-found",
    );
    assert.equal(missing.detail, undefined);
    const code = await r.call("GET", `${VERB}/code`, { as: "alice" });
    assert.equal((await assertProblem(code, 404, "not-found")).detail, undefined);
    assert.equal((await deploy(r, ROUTE, { as: "alice" })).status, 201);
    const known = await r.call("DELETE", VERB, { as: "alice" });
    assert.equal((await assertProblem(known, 405, "method-not-allowed")).detail, undefined);
  });

  it("not where the verb store is read-only, since neither request would be served", async () => {
    const readOnly = (s: VerbStore): VerbStore => {
      const { put: _p, putBound: _b, delete: _d, deleteBound: _db, ...rest } = s;
      return rest;
    };
    const r = rig({ verbs: readOnly, objectBinding: "implicit" });
    assert.equal((await assertProblem(await putBare(r), 404, "not-found")).detail, undefined);
  });
});

// ADR 0011 section 10 and H§http-codes (l.736-749): the two codes only the server attests. `settle` answers them
// the same on every server, so this runs on a core that does not advertise the token.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rig } from "./deploy.helpers.ts";
import { outErr } from "./helpers.ts";
import { put, verbProblem } from "./invoke.helpers.ts";

describe("a verb that returns a server-only HTTP verbs code itself is 422 invalid-input naming it", () => {
  for (const code of ["invalid-verb-response", "signature-invalid"]) {
    it(`an unminted ${code}`, async () => {
      const r = rig();
      await put(r, "a:v");
      r.stub.handler = () => outErr(code, "forged");
      const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
      assert.equal(r.stub.calls.length, 1, "the runner was reached");
      const body = await verbProblem(res, 422, "invalid-input");
      assert.equal(
        body.detail,
        `the verb returned ${code}, a code only the server attests: forged`,
      );
    });
  }
});

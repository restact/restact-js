// N1 review minor M2 (ADR 0038 section 1 and the amendment of 2026-12-07): on a host without the option, a delegated
// PUT :code on a held record gets what the owner's full-authority write gets there, the 501 the README promises.
// The delegation-bound refusal is for hosts that run the opt-in; here the record is held, not owner-run.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { putCode, putPolicy } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { HOLD_DETAIL, raRig } from "./runsAs.helpers.ts";

const R = "a/b:v";
const P = "/a/b:v";
const OPTED = { kind: "action", runsAs: "owner", runsAsBy: "alice" };
const DELEGATED = { sub: "alice", claims: { act: '{"sub":"svc"}' } };

for (const [what, over] of [
  ["absent", { runsAsOwner: undefined }],
  ["false", { runsAsOwner: false }],
] as const) {
  describe(`option ${what}: PUT :code on a held record`, () => {
    const held = async () => {
      const r = raRig(over);
      await putRaw(r, R, { declarations: OPTED, policy: { execute: ["public"] }, codeBy: "alice" });
      return r;
    };
    const refusedHold = async (res: Response) => {
      const b = await assertProblem(res, 501, "unsupported-feature");
      assert.equal(b.detail, HOLD_DETAIL);
    };
    it("the owner's full-authority write is 501 with the fixed detail (the reference)", async () => {
      const r = await held();
      await refusedHold(await putCode(r, P, { as: "alice" }));
    });
    it("the owner's delegated credential gets the same 501, not delegation-bound, and writes nothing", async () => {
      const r = await held();
      const before = await r.innerVerbs.get("a/b", "v");
      await refusedHold(await putCode(r, P, { as: DELEGATED }));
      assert.deepEqual(await r.innerVerbs.get("a/b", "v"), before);
    });
    // Re-review important 1: the policy write is no code write, so the 501 does not apply; a delegated credential
    // must still not widen who may run a verb that carries the opt-in, with or without the option on this host.
    it("the owner's delegated PUT :policy on it is 403 delegation-bound and the policy stays", async () => {
      const r = await held();
      const before = await r.innerVerbs.get("a/b", "v");
      const res = await putPolicy(
        r,
        P,
        { execute: ["public"], write: ["public"] },
        DELEGATED as never,
      );
      await assertProblem(res, 403, "delegation-bound");
      assert.deepEqual(await r.innerVerbs.get("a/b", "v"), before);
    });
    it("control: the owner's full-authority PUT :policy on it still succeeds", async () => {
      const r = await held();
      const res = await putPolicy(r, P, { execute: ["public"] }, "alice");
      assert.ok(res.status < 300, await res.clone().text());
    });
  });
}

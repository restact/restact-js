// ADR 0038 section 2, amended 2026-12-07 (#503): a delegated credential (an act claim, so no full-authority mark) may
// not replace the code or change the policy of a verb that runs as its owner, even when it is the owner's own.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CallInit } from "./dataPlane.helpers.ts";
import { putCode, putPolicy, SRC2 } from "./deploy.helpers.ts";
import { assertProblem, outErr, stubRunner } from "./helpers.ts";
import { declsOf, dep, OWNER_ONLY, PATH, problemWith, ROUTE, raRig } from "./runsAs.helpers.ts";
import { assertAdmitted, assertWithheld, thrown } from "./withheld.helpers.ts";

const DELEGATED = { sub: "alice", claims: { act: '{"sub":"svc"}' } };
const BOB_DELEGATED = { sub: "bob", claims: { act: '{"sub":"svc"}' } };
const CODE_DETAIL =
  "a delegated credential may not replace the code of a verb that runs as its owner";
const POLICY_DETAIL =
  "a delegated credential may not change the policy of a verb that runs as its owner";
const rec = (r: ReturnType<typeof raRig>) => r.innerVerbs.get("animals/dogs/fido", "noise");

const ownerRun = async () => {
  const r = raRig();
  assert.equal((await dep(r, "alice", "runs_as=owner")).status, 201);
  return r;
};
const callerRun = async () => {
  const r = raRig();
  assert.equal((await dep(r, "alice")).status, 201);
  return r;
};

describe("the owner's delegated credential on a verb that runs as its owner", () => {
  it("PUT :code is 403 delegation-bound with the fixed detail, and the record is untouched", async () => {
    const r = await ownerRun();
    const before = await rec(r);
    const res = await putCode(r, PATH, { as: DELEGATED, src: SRC2 });
    await problemWith(res, 403, "delegation-bound", CODE_DETAIL);
    // Whole-record equality covers the code, codeBy and every declaration.
    assert.deepEqual(await rec(r), before);
    const d = await declsOf(r);
    assert.deepEqual(
      { runsAs: d?.runsAs, runsAsBy: d?.runsAsBy },
      { runsAs: "owner", runsAsBy: "alice" },
    );
  });
  it("PUT :policy is 403 delegation-bound with the fixed detail, and the policy stands", async () => {
    const r = await ownerRun();
    const before = await rec(r);
    const res = await putPolicy(r, PATH, { execute: ["owner"] }, DELEGATED);
    await problemWith(res, 403, "delegation-bound", POLICY_DETAIL);
    assert.deepEqual(await rec(r), before);
  });
  it("a non-owner delegated credential with a write grant gets the owner check first: 403 forbidden", async () => {
    const r = await ownerRun();
    assert.equal((await putPolicy(r, PATH, { write: ["owner", "sub:bob"] })).status, 200);
    const before = await rec(r);
    await problemWith(
      await putCode(r, PATH, { as: BOB_DELEGATED, src: SRC2 }),
      403,
      "forbidden",
      OWNER_ONLY,
    );
    assert.deepEqual(await rec(r), before);
  });
  it("a non-owner delegated credential on :policy is refused as forbidden, never as delegation-bound", async () => {
    const r = await ownerRun();
    assert.equal((await putPolicy(r, PATH, { write: ["owner", "sub:bob"] })).status, 200);
    const res = await putPolicy(r, PATH, { execute: ["public"] }, BOB_DELEGATED);
    await assertProblem(res, 403, "forbidden");
  });
});

describe("controls that stay allowed", () => {
  it("the owner's full-authority credential replaces the code and keeps the opt-in", async () => {
    const r = await ownerRun();
    const res = await putCode(r, PATH, { as: "alice", src: SRC2 });
    assert.ok(res.status < 300, await res.clone().text());
    assert.equal((await declsOf(r))?.runsAs, "owner");
  });
  it("the owner's full-authority credential changes the policy", async () => {
    const r = await ownerRun();
    assert.equal((await putPolicy(r, PATH, { execute: ["owner"] })).status, 200);
  });
  it("a delegated owner credential replaces the code of a verb that runs as its caller", async () => {
    const r = await callerRun();
    const res = await putCode(r, PATH, { as: DELEGATED, src: SRC2 });
    assert.ok(res.status < 300, await res.clone().text());
  });
  it("a delegated owner credential changes the policy of a verb that runs as its caller", async () => {
    const r = await callerRun();
    assert.equal((await putPolicy(r, PATH, { execute: ["owner"] }, DELEGATED)).status, 200);
  });
  it("a delegated owner credential replaces an owner-run verb through POST /modules with runs_as omitted", async () => {
    // The replacement re-declares the verb as running as its caller, which lends nothing.
    const r = await ownerRun();
    const res = await dep(r, DELEGATED);
    assert.ok(res.status === 200 || res.status === 201, await res.clone().text());
    const d = await declsOf(r);
    assert.ok(d && !("runsAs" in d) && !("runsAsBy" in d), JSON.stringify(d));
  });
});

// ADR 0045: an owner-run verb that fails lent its own owner's authority to the frame that failed.
describe("the message of a failed verb that runs as its owner", () => {
  const failing = async (query: string) => {
    const r = raRig({
      runner: stubRunner(() => outErr("script-error", thrown(), false)),
    });
    assert.equal((await dep(r, "alice", query)).status, 201);
    const grant = await putPolicy(r, PATH, { execute: ["public"], write: ["owner", "sub:bob"] });
    assert.equal(grant.status, 200, await grant.clone().text());
    return r;
  };
  const post = (r: ReturnType<typeof raRig>, as: CallInit["as"]) =>
    r.call("POST", PATH, { as, body: "x" });

  it("goes to the owner with full authority", async () => {
    const r = await failing("runs_as=owner");
    await assertAdmitted(await post(r, "alice"), ROUTE);
  });
  it("never to a delegated owner credential or a write grantee", async () => {
    const r = await failing("runs_as=owner");
    await assertWithheld(await post(r, DELEGATED));
    await assertWithheld(await post(r, "bob"));
  });
  it("goes to a delegated owner credential when the verb runs as its caller, which may replace it", async () => {
    const r = await failing("");
    await assertAdmitted(await post(r, DELEGATED), ROUTE);
  });
});

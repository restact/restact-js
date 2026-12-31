// ADR 0038 section 1: with the option off, a stored record that carries the opt-in is held, as a record that needs a
// feature this core does not run. The control rows prove a plain record is none of this.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deploy, discovery, entryFor, putCode } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { HOLD_DETAIL, raRig } from "./runsAs.helpers.ts";

const R = "a/b:v";
const P = "/a/b:v";
const OPTED = { kind: "action", runsAs: "owner", runsAsBy: "alice" };
const stored = async (r: ReturnType<typeof raRig>) => r.innerVerbs.get("a/b", "v");

async function held(execute: string[] = ["public"]) {
  const r = raRig({ runsAsOwner: undefined });
  await putRaw(r, R, { declarations: OPTED, policy: { execute } });
  assert.ok(await stored(r), "the record is stored");
  return r;
}
const refusedHold = async (res: Response) => {
  const b = await assertProblem(res, 501, "unsupported-feature");
  assert.equal(b.detail, HOLD_DETAIL);
};

for (const [what, over] of [
  ["absent", { runsAsOwner: undefined }],
  ["false", { runsAsOwner: false }],
] as const) {
  describe(`option ${what}: a stored record with runsAs`, () => {
    const make = async () => {
      const r = raRig(over);
      await putRaw(r, R, { declarations: OPTED, policy: { execute: ["public"] } });
      return r;
    };
    it("an invocation by a caller execute admits is 501 unsupported-feature, and nothing ran", async () => {
      const r = await make();
      await refusedHold(await r.call("POST", P, { as: "bob", body: {} }));
      assert.equal(r.stub.calls.length, 0, "the verb did not run");
    });
    it("the anonymous caller, where execute admits it, gets the same 501", async () => {
      const r = await make();
      await refusedHold(await r.call("POST", P, { body: {} }));
    });
  });
}

describe("the hold comes after the execute check", () => {
  it("a caller execute refuses gets 403, not 501, and learns nothing of the record", async () => {
    const r = await held(["owner"]);
    const res = await r.call("POST", P, { as: "bob", body: {} });
    const b = await assertProblem(res, 403, "forbidden");
    assert.notEqual(b.detail, HOLD_DETAIL);
    assert.equal(r.stub.calls.length, 0);
  });
  it("the owner whom execute admits gets the 501", async () => {
    const r = await held(["owner"]);
    await refusedHold(await r.call("POST", P, { as: "alice", body: {} }));
  });
  it("the control: a record without runsAs runs for the same caller", async () => {
    const r = raRig({ runsAsOwner: undefined });
    await putRaw(r, R, { declarations: { kind: "action" }, policy: { execute: ["public"] } });
    const res = await r.call("POST", P, { as: "bob", body: {} });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(r.stub.calls.length, 1, "the verb ran");
  });
});

describe("discovery, replacement and removal of a held record", () => {
  it("discovery omits it for every caller, and lists a plain record beside it", async () => {
    const r = await held();
    await putRaw(r, "a/b:plain", {
      declarations: { kind: "action" },
      policy: { execute: ["public"] },
    });
    for (const who of ["alice", "bob", null]) {
      assert.equal(await entryFor(r, R, who), undefined, String(who));
      assert.ok(await entryFor(r, "a/b:plain", who), `the control is listed for ${who}`);
    }
    assert.equal((await discovery(r, "alice")).status, 200);
  });
  it("a replacement by its owner is 501 with the fixed detail and writes nothing", async () => {
    const r = await held();
    const before = await stored(r);
    await refusedHold(await deploy(r, R, { as: "alice" }));
    assert.deepEqual(await stored(r), before);
  });
  it("PUT :verb/code is 501 with the fixed detail and writes nothing", async () => {
    const r = await held();
    const before = await stored(r);
    await refusedHold(await putCode(r, P, { as: "alice" }));
    assert.deepEqual(await stored(r), before);
  });
  it("DELETE still removes it", async () => {
    const r = await held();
    assert.equal((await r.call("DELETE", `${P}/code`, { as: "alice" })).status, 204);
    assert.equal(await stored(r), undefined);
  });
});

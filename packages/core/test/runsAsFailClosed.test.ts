// R1's review minors (ADR 0038 sections 1 to 4): meta hides runsAs where the token is not advertised, and the
// fail-closed reading of a stored record is pinned so a stricter-looking check (=== "owner") is caught. Most cells
// here pass on purpose: each fails on the wrong implementation named beside it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { discovery, entryFor, putCode, SRC2 } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import {
  declsOf,
  dep,
  HOLD_DETAIL,
  OWNER_ONLY,
  PATH,
  problemWith,
  ROUTE,
  raRig,
} from "./runsAs.helpers.ts";
import { throwingMember } from "./runsAsFrame.helpers.ts";

const GRANTEE = { execute: ["public"], write: ["owner", "sub:bob"] };
const optedIn = (v: unknown) => ({ kind: "action", runsAs: v, runsAsBy: "alice" });

describe("meta of a held record (option off)", () => {
  it("answers without runsAs or runsAsBy, as httpVerb and verify are hidden where their token is off", async () => {
    const r = raRig({ runsAsOwner: undefined });
    await putRaw(r, ROUTE, { declarations: optedIn("owner"), policy: { execute: ["public"] } });
    const res = await r.call("GET", `${PATH}/meta`, { as: "alice" });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.ok(!text.includes("runsAs"), text);
  });
  it("control: with the option on the same record's meta shows runsAs owner", async () => {
    const r = raRig();
    await putRaw(r, ROUTE, { declarations: optedIn("owner"), policy: { execute: ["public"] } });
    const res = await r.call("GET", `${PATH}/meta`, { as: "alice" });
    assert.equal(((await res.json()) as { verb: Record<string, unknown> }).verb.runsAs, "owner");
  });
});

describe('any value of runsAs counts as opted in (wrong: === "owner")', () => {
  for (const v of ["caller", null]) {
    it(`option off: a record with runsAs ${JSON.stringify(v)} is held, 501 with nothing run, and not listed`, async () => {
      const r = raRig({ runsAsOwner: undefined });
      await putRaw(r, ROUTE, { declarations: optedIn(v), policy: { execute: ["public"] } });
      const b = await assertProblem(
        await r.call("POST", PATH, { as: "bob", body: {} }),
        501,
        "unsupported-feature",
      );
      assert.equal(b.detail, HOLD_DETAIL);
      assert.equal(r.stub.calls.length, 0);
      assert.equal(await entryFor(r, ROUTE, "alice"), undefined);
    });
    it(`option on: a grantee's replacement of a record with runsAs ${JSON.stringify(v)} is 403, and the owner's succeeds`, async () => {
      const r = raRig();
      await putRaw(r, ROUTE, { declarations: optedIn(v), policy: GRANTEE });
      await problemWith(await dep(r, "bob", ""), 403, "forbidden", OWNER_ONLY);
      await problemWith(
        await putCode(r, PATH, { as: "bob", src: SRC2 }),
        403,
        "forbidden",
        OWNER_ONLY,
      );
      assert.equal((await dep(r, "alice", "")).status, 200, "the owner may replace it");
    });
  }
});

describe("a getter that throws on runsAs is a failed store read (wrong: caught as not opted in)", () => {
  for (const [what, over] of [
    ["on", {}],
    ["off", { runsAsOwner: undefined }],
  ] as const) {
    it(`option ${what}: a replacement is 503 and PUT :code is 503`, async () => {
      const t = throwingMember("runsAs");
      const r = raRig({ ...over, verbs: t.wrap });
      await putRaw(r, ROUTE, { declarations: { kind: "action" }, policy: { execute: ["public"] } });
      const rep = await dep(r, "alice", "");
      assert.ok(t.st.hits > 0, "the getter was read (the intercept fired)");
      await assertProblem(rep, 503, "unavailable");
      await assertProblem(await putCode(r, PATH, { as: "alice", src: SRC2 }), 503, "unavailable");
    });
  }
});

describe("a null owner refuses replacement to everyone (wrong: a null owner is open to any deployer)", () => {
  it("alice, bob and the anonymous caller are all refused, and the record keeps its opt-in", async () => {
    const r = raRig();
    await putRaw(r, ROUTE, {
      owner: null,
      declarations: optedIn("owner"),
      policy: { execute: ["public"], write: ["public"] },
    });
    for (const who of ["alice", "bob"]) {
      await problemWith(await dep(r, who, ""), 403, "forbidden", OWNER_ONLY);
      await problemWith(
        await putCode(r, PATH, { as: who, src: SRC2 }),
        403,
        "forbidden",
        OWNER_ONLY,
      );
    }
    const anon = await dep(r, null, "");
    assert.ok(
      anon.status >= 400 && anon.status < 500,
      `anonymous replacement refused, got ${anon.status}`,
    );
    assert.equal((await declsOf(r))?.runsAs, "owner");
    assert.equal((await discovery(r, "alice")).status, 200);
  });
});

// #491: a code-only PUT can change declarations the writer never set (a component's imports, a script's dropped
// memory limit), so declBy must stop naming a principal who did not write the result (ADR 0034).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sameJson } from "../src/verbRecord.ts";
import type { Rig } from "./dataPlane.helpers.ts";
import {
  deploy,
  listing,
  putCode,
  putPolicy,
  ROUTE,
  routeOf,
  SRC2,
  stored,
  VERB,
} from "./deploy.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { COMPONENT, COMPONENT2, deployWasm, envelope, putWasm, wasmRig } from "./wasm.helpers.ts";

// An explicit write list replaces the default, so the owner is named to keep writing.
const GRANT = { write: ["owner", "sub:bob"] };
const OPEN = { write: ["owner", "public"] };
// Strict binding would refuse a grantee who does not own the anchor; these tests are about the verb's writers.
const loose = () => wasmRig({ objectBinding: "implicit" });

const owned = async (r: Rig, who: string | null) => {
  const e = (await listing(r, who)).find((x) => routeOf(x) === ROUTE);
  assert.ok(e, `${ROUTE} is listed for ${who ?? "anonymous"}`);
  return e.ownedByCaller;
};
const writers = async (r: Rig) => {
  const [h] = (await stored(r)).filter((x) => x !== undefined);
  assert.ok(h, "the verb is stored");
  return { codeBy: h.codeBy, declBy: h.declBy };
};
const ok = (res: Response) =>
  assert.ok(res.status >= 200 && res.status < 300, `status ${res.status}`);
const scriptWithLimit = async (r: Rig) =>
  ok(await deploy(r, ROUTE, { as: "alice", query: "mem_mb=8" }));

describe("declBy after a code-only PUT that changes derived declarations", () => {
  it("three steps: owner script with a limit, grantee component, owner script again; then the owner's full deploy", async () => {
    const r = loose();
    await scriptWithLimit(r);
    ok(await putPolicy(r, VERB, GRANT, "alice"));
    assert.equal(await owned(r, "alice"), true);
    assert.deepEqual(await writers(r), { codeBy: "alice", declBy: "alice" });

    ok(await putWasm(r, VERB, { as: "bob" }));
    assert.equal(await owned(r, "alice"), false);
    assert.equal(
      (await writers(r)).declBy,
      undefined,
      "bob changed the declarations, so declBy names no one",
    );

    ok(await putCode(r, VERB, { as: "alice", src: SRC2 }));
    assert.equal(
      await owned(r, "alice"),
      false,
      "alice wrote the code, not the limit she once set",
    );
    assert.deepEqual(await writers(r), { codeBy: "alice", declBy: undefined });

    ok(await deploy(r, ROUTE, { as: "alice", query: "mem_mb=8" }));
    assert.equal(await owned(r, "alice"), true);
    assert.deepEqual(await writers(r), { codeBy: "alice", declBy: "alice" });
  });

  it("the owner's own code-only PUT that changes them keeps declBy", async () => {
    const r = wasmRig();
    await scriptWithLimit(r);
    ok(await putWasm(r, VERB, { as: "alice" }));
    assert.deepEqual(await writers(r), { codeBy: "alice", declBy: "alice" });
    assert.equal(await owned(r, "alice"), true);
  });

  it("a grantee's code-only PUT that leaves the declarations equal keeps declBy", async () => {
    const r = loose();
    await scriptWithLimit(r);
    ok(await putPolicy(r, VERB, GRANT, "alice"));
    ok(await putCode(r, VERB, { as: "bob", src: SRC2 }));
    assert.deepEqual(await writers(r), { codeBy: "bob", declBy: "alice" });
  });

  it("a grantee's component over a component with other imports clears declBy", async () => {
    const r = loose();
    ok(await deployWasm(r, ROUTE));
    ok(await putPolicy(r, VERB, GRANT, "alice"));
    r.wasm.next = () =>
      envelope({
        imports: ["rest-act:plugin/host@0.1.0", "rest-act:plugin/types@0.1.0"],
        functions: ["rest-act:plugin/host@0.1.0#log"],
      });
    ok(await putWasm(r, VERB, { as: "bob", src: COMPONENT2 }));
    assert.equal((await writers(r)).declBy, undefined);
    assert.equal(await owned(r, "alice"), false);
  });

  it("a grantee's component with the same imports keeps declBy", async () => {
    const r = loose();
    ok(await deployWasm(r, ROUTE));
    ok(await putPolicy(r, VERB, GRANT, "alice"));
    ok(await putWasm(r, VERB, { as: "bob", src: COMPONENT2 }));
    assert.deepEqual(await writers(r), { codeBy: "bob", declBy: "alice" });
  });

  it("an anonymous code PUT that changes them leaves declBy unset", async () => {
    // configured:false lets the anonymous principal past the 401; the policy then has to admit it too.
    const r = wasmRig({ configured: false, objectBinding: "implicit" });
    await scriptWithLimit(r);
    ok(await putPolicy(r, VERB, OPEN, "alice"));
    ok(await putWasm(r, VERB, { as: null }));
    assert.equal((await writers(r)).declBy, undefined);
    assert.equal(await owned(r, "alice"), false);
  });

  it("a creating PUT code: both writers name the creator", async () => {
    const r = wasmRig();
    await putRaw(r, "animals:noise", { owner: "bob", policy: { read: "public" } });
    ok(await putWasm(r, VERB, { as: "alice", src: COMPONENT }));
    const made = await r.innerVerbs.get("animals/dogs/fido", "noise");
    assert.equal(made?.codeBy, "alice");
    assert.equal(made?.declBy, "alice");
  });

  it("a grantee's script over a component with a limit clears declBy; the owner's component PUT back stays false", async () => {
    const r = loose();
    ok(await deployWasm(r, ROUTE, { query: "mem_mb=256" }));
    ok(await putPolicy(r, VERB, GRANT, "alice"));
    ok(await putCode(r, VERB, { as: "bob", src: SRC2 }));
    assert.equal((await writers(r)).declBy, undefined);
    ok(await putWasm(r, VERB, { as: "alice" }));
    assert.equal(await owned(r, "alice"), false);
  });
});

describe("sameJson", () => {
  it("ignores key order, tells arrays from objects, and tells an undefined member from an absent one", () => {
    assert.equal(sameJson({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 }), true);
    assert.equal(sameJson([1, 2], [2, 1]), false);
    assert.equal(sameJson([], {}), false);
    assert.equal(sameJson({ 0: 1 }, [1]), false);
    assert.equal(sameJson({ a: undefined }, {}), false);
  });
});

// Accessor names behind the `accessors` option (ADR 0039, #532): a code PUT must not create an accessor of the wrong
// kind, the 3xx rule must hold for a stored record too, and the run-time compose check and host invoke follow the
// option. O is draft-byrd-restact-objects-00.md, P the protocol draft.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { act, composeRig, fn, post, prog } from "./compose.helpers.ts";
import { putCode, rig, stored } from "./deploy.helpers.ts";
import { assertProblem } from "./helpers.ts";
import { hput, httpRig, send } from "./http.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";

afterEach(() => mock.restoreAll());

const P = { sub: "alice", roles: [], groups: [], scopes: [], claims: new Map<string, string>() };

describe("PUT .../code never creates an accessor of the wrong kind (O l.1015-1018)", () => {
  // A bare code write carries no kind, so creating get or list would store an action: the objects draft's MUST-reject
  // (O l.1015-1018). P l.900-904 names 404 for a code PUT that would create, so the 400 here rests on O and on ADR 0039
  // section 2, not on P: the refusal is 400 invalid-input naming the kind.
  for (const name of ["get", "list"]) {
    it(`creating ${name} by code PUT is 400 naming kind and stores nothing`, async () => {
      const r = rig({ accessors: true });
      const res = await putCode(r, `/obj:${name}`, { as: "alice" });
      const b = await assertProblem(res, 400, "invalid-input");
      const errs = b.errors as { source?: { parameter?: string } }[] | undefined;
      assert.equal(errs?.[0]?.source?.parameter, "kind", "the problem names the kind");
      assert.deepEqual(await stored(r), [], "no record was written");
    });
  }

  it("creating create by code PUT (an action) still answers 201 and stores an action", async () => {
    const r = rig({ accessors: true });
    const res = await putCode(r, "/obj:create", { as: "alice" });
    assert.equal(res.status, 201, await res.clone().text());
    const recs = await stored(r);
    assert.equal(recs.length, 1);
    assert.equal(recs[0]?.declarations?.kind, "action");
  });
});

describe("a stored accessor record answers no 3xx, with the option on or off (H l.450-452)", () => {
  // Written with putRaw so the deploy-time refusal of redirects on an accessor name cannot hide a missing run-time rule.
  for (const accessors of [true, undefined]) {
    it(`create granted redirects=same-origin answering 303 is 500 (accessors ${accessors ?? "off"})`, async () => {
      const r = httpRig(accessors ? { accessors } : {});
      const steps = [
        ["res", "status", 303],
        ["res", "field", "Location", "/x"],
      ] as Parameters<typeof prog>;
      // An ordinary name proves the grant lets this 303 through, so the 500 below is the accessor rule alone.
      await hput(r, "obj:feed", steps, "redirects=same-origin");
      const rec = (await stored(r)).find((x) => x?.name === "feed");
      assert.ok(rec?.declarations, "the control verb was stored");
      const ok = await send(r, "POST", "/obj:feed");
      assert.equal(ok.status, 303, "control: an ordinary name with the grant redirects");
      await putRaw(r, "obj:create", { declarations: rec.declarations, src: prog(...steps) });
      await assertProblem(await send(r, "POST", "/obj:create"), 500, "invalid-verb-response");
    });
  }
});

describe("run-time compose to an accessor name follows the option and the declared edge", () => {
  it("a declared edge to obj:get answers 200, an undeclared one 403", async () => {
    const r = composeRig({ accessors: true });
    await fn(r, "obj:get", [["out", "child"]]);
    await fn(r, "obj:list", [["out", "other"]]);
    await act(r, "x:v", [["call", "obj:get"]], ["obj:get"]);
    await act(r, "y:v", [["call", "obj:list"]], ["obj:get"]);
    const ok = await post(r, "x:v");
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal(await ok.text(), "child");
    await assertProblem(await post(r, "y:v"), 403, "not-declared");
  });
});

describe("host core.invoke of an accessor name", () => {
  it("is 400 with the option off", async () => {
    const r = composeRig();
    const out = await r.core.invoke("obj:get", new TextEncoder().encode("x"), { principal: P });
    assert.equal(out.ok, false);
    assert.equal((out as { status: number }).status, 400);
  });

  it("runs the verb with the option on", async () => {
    const r = composeRig({ accessors: true });
    await fn(r, "obj:get", [["out", "hosted"]]);
    const out = await r.core.invoke("obj:get", new TextEncoder().encode("x"), { principal: P });
    assert.equal(out.ok, true, JSON.stringify(out));
  });
});

describe("the option's object form is read from own properties only", () => {
  const inherited = () => Object.create({ implicitBinding: "allow" });
  // strict binding, so only the shape check can throw.
  it("an inherited implicitBinding plus another own key throws TypeError", () => {
    mock.method(console, "warn", () => {});
    const odd = Object.assign(inherited(), { x: 1 });
    assert.throws(() => rig({ accessors: odd, objectBinding: "strict" }), TypeError);
  });
  it("an inherited implicitBinding alone throws TypeError", () => {
    mock.method(console, "warn", () => {});
    assert.throws(() => rig({ accessors: inherited(), objectBinding: "strict" }), TypeError);
  });
});

// Restact-Write-Scope and HTTP verbs (#323, ruling R4): the field is the core's, never a verb's.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCore, memoryStore } from "../src/index.ts";
import { prog } from "./compose.helpers.ts";
import { assertProblem, BASE, fakeProvider, stubRunner } from "./helpers.ts";
import { hput, httpRig, send } from "./http.helpers.ts";
import { putRaw } from "./invoke.helpers.ts";
import { FIELD } from "./writeScopeRig.helpers.ts";

const SCOPE = '"ws/1"';
const HTTP = { requestHeaders: [], produces: ["application/octet-stream"], redirects: "none" };

const build = (httpVerbs: unknown) => {
  const m = memoryStore();
  return createCore({
    basePath: BASE,
    runner: Object.assign(stubRunner(), { httpFrames: true, preempts: true }),
    etagKey: "k".repeat(32),
    objects: m.objects,
    verbs: m.verbs,
    artifacts: m.artifacts,
    principal: fakeProvider(),
    httpVerbs: httpVerbs as never,
  });
};

describe("the field is on the fixed deny list of request fields (ruling R4)", () => {
  it("createCore refuses restact-write-scope in httpVerbs.requestHeaders, in any case", () => {
    assert.throws(() => build({ requestHeaders: [FIELD] }), TypeError);
    assert.throws(() => build({ requestHeaders: ["Restact-Write-Scope"] }), TypeError);
    // control: another name builds, so the refusal is about this field
    assert.doesNotThrow(() => build({ requestHeaders: ["accept"] }));
  });

  it("a stored HTTP verb that declares it answers 501 and does not run", async () => {
    const r = httpRig();
    await putRaw(r, "a:v", {
      declarations: { kind: "action", httpVerb: { ...HTTP, requestHeaders: [FIELD] } },
      src: prog(["out", "x"]),
    });
    await assertProblem(await send(r, "POST", "/a:v"), 501, "unsupported-feature");
    assert.equal(r.runner.calls.length, 0, "the verb did not run");
    // control: the same verb declaring an allowed field runs, so the 501 is about the declared name
    await putRaw(r, "b:v", {
      declarations: { kind: "action", httpVerb: { ...HTTP, requestHeaders: ["accept"] } },
      src: prog(["out", "x"]),
    });
    assert.equal((await send(r, "POST", "/b:v")).status, 200);
  });
});

describe("a verb cannot forge the response field (P l.1839-1842)", () => {
  it("setHeader of Restact-Write-Scope is 500 invalid-verb-response", async () => {
    const r = httpRig();
    await hput(r, "a:v", [
      ["res", "field", "Restact-Write-Scope", '"forged"'],
      ["out", "x"],
    ]);
    const res = await send(r, "POST", "/a:v");
    await assertProblem(res.clone(), 500, "invalid-verb-response");
    assert.equal(res.headers.get(FIELD), null, "the verb's value reached no response");
    // the setter was reached, so the refusal is the setter's and not a missing verb
    const seen = r.runner.seen[0];
    assert.equal((seen?.error as { code?: string } | undefined)?.code, "invalid-verb-response");
  });

  it("under a scoped request the response carries the request's scope, never the verb's value", async () => {
    const r = httpRig();
    await hput(r, "a:v", [
      ["res", "field", "Restact-Write-Scope", '"forged"'],
      ["out", "x"],
    ]);
    const res = await send(r, "POST", "/a:v", [[FIELD, SCOPE]]);
    await assertProblem(res.clone(), 500, "invalid-verb-response");
    assert.equal(res.headers.get(FIELD), SCOPE);
  });

  it("a scoped call of a well-behaved HTTP verb answers 200 with the request's scope", async () => {
    const r = httpRig();
    await hput(r, "a:v", [["out", "x"]]);
    const res = await send(r, "POST", "/a:v", [[FIELD, SCOPE]]);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get(FIELD), SCOPE);
    const plain = await send(r, "POST", "/a:v");
    assert.equal(plain.headers.get(FIELD), null, "an unscoped call carries no field");
  });
});

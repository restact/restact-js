// ADR 0011 section 7: an HTTP verb's own answer is never Problem Details, so the core's tagging of its own problems
// (`restact_verb`) must leave it alone. Deploy refuses problem+json as a declared type, so the records here are
// written straight into the verb store.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rig } from "./dataPlane.helpers.ts";
import { outOk, stubRunner } from "./helpers.ts";
import { putRaw, verbProblem } from "./invoke.helpers.ts";
import { fail, json, objectRig, run } from "./object.helpers.ts";

const PROBLEM = "application/problem+json";
const HTTP = { requestHeaders: [], produces: [PROBLEM], redirects: "same-origin" };

type Res = {
  setStatus(n: number): void;
  setHeader(n: string, v: string): void;
  setContentType(t: string): void;
};
type Imp = { object: { set(n: string, v: unknown): Promise<void> }; response: Res };

// A rig whose stub verb writes n=2, answers `status` (with Location when asked) and returns `body` as raw bytes typed
// problem+json; objectRig JSON-encodes its handler's value, so it cannot return a body that is not JSON.
async function rawRig(status: number, body: string, redirect = false) {
  const runner = Object.assign(
    stubRunner(async (c) => {
      const i = c.opts.imports as Imp;
      await i.object.set("n", json("2"));
      i.response.setContentType(PROBLEM);
      i.response.setStatus(status);
      if (redirect) i.response.setHeader("Location", "/x");
      return outOk(body);
    }),
    { asyncImports: true, preempts: true, httpFrames: true },
  );
  const r = rig({ runner, httpVerbs: {} });
  await putRaw(r, "a/b:h", { declarations: { kind: "action", httpVerb: HTTP } });
  return r;
}

describe("an HTTP verb's own problem+json answer passes through untouched (ADR 0011 section 7)", () => {
  it("a 303 with Location and a non-JSON body reaches the caller, and the commit stands", async () => {
    const r = await rawRig(303, "not json at all", true);
    const { res } = await run(r, "a/b:h");
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/x");
    assert.equal(await res.text(), "not json at all");
    assert.deepEqual((await r.inner.getObject("/a/b"))?.members, { n: 2 });
  });

  it("a 409 with a JSON body keeps the body byte for byte, with no restact_verb", async () => {
    const body = '{"0":"x"}';
    const r = await rawRig(409, body);
    const { res } = await run(r, "a/b:h");
    assert.equal(res.status, 409);
    assert.equal(await res.text(), body);
  });
});

// A stored function verb whose stub answers `status` typed problem+json with `body`, and writes nothing.
async function fnRig(status: number, body: string) {
  const runner = Object.assign(
    stubRunner(async (c) => {
      const i = c.opts.imports as Imp;
      i.response.setContentType(PROBLEM);
      i.response.setStatus(status);
      return outOk(body);
    }),
    { asyncImports: true, preempts: true, httpFrames: true },
  );
  const r = rig({ runner, httpVerbs: {} });
  await putRaw(r, "a/b:h", { declarations: { kind: "function", httpVerb: HTTP } });
  return r;
}

describe("an HTTP function verb's own problem+json answer passes through untouched", () => {
  it("GET: a 404 with a non-JSON body reaches the caller byte for byte", async () => {
    const r = await fnRig(404, "not json");
    const { res } = await run(r, "a/b:h", "alice", "GET");
    assert.equal(res.status, 404);
    assert.equal(await res.text(), "not json");
  });

  it("HEAD: a 404 keeps its status and content type", async () => {
    const r = await fnRig(404, "not json");
    const res = await r.call("HEAD", "/a/b:h", { as: "alice" });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("content-type"), PROBLEM);
  });
});

describe("a problem the core builds still names the verb", () => {
  it("a 412 the core builds for an HTTP function verb carries restact_verb", async () => {
    const r = await fnRig(200, "{}");
    const res = await r.call("GET", "/a/b:h", { as: "alice", headers: { "if-match": '"x"' } });
    await verbProblem(res, 412, "precondition-failed", ":h");
  });

  it("an HTTP verb refused to a caller without execute is 403 forbidden with restact_verb", async () => {
    const r = objectRig({ http: true });
    r.use(() => "never");
    await putRaw(r, "a/b:h", {
      declarations: { kind: "action", httpVerb: HTTP },
      policy: { execute: "owner" },
    });
    await verbProblem((await run(r, "a/b:h", "bob")).res, 403, "forbidden", ":h");
  });

  it("an HTTP verb the runner fails with a minted code is a core problem with restact_verb", async () => {
    const r = objectRig({ http: true });
    r.use(() => fail("timeout", "t", true));
    await putRaw(r, "a/b:h", { declarations: { kind: "action", httpVerb: HTTP } });
    const { res: out } = await run(r, "a/b:h");
    await verbProblem(out, 504, "timeout", ":h");
  });

  it("a function verb refused to a caller without execute carries restact_verb", async () => {
    const r = objectRig();
    r.use(() => "never");
    await putRaw(r, "a/b:f", { declarations: { kind: "function" }, policy: { execute: "owner" } });
    await verbProblem((await run(r, "a/b:f", "bob", "GET")).res, 403, "forbidden", ":f");
  });
});

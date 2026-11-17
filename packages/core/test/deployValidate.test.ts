// #106: a deploy of JavaScript is parsed by the runner's optional validate before the write. Syntax errors are 422
// invalid-source; any other failure of validate is 503 (fail closed); a runner without validate deploys as before.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deploy, putCode, ROUTE, rig, SRC, SRC2, stored, VERB } from "./deploy.helpers.ts";
import { assertProblem, stubRunner } from "./helpers.ts";

const BAD = "export default (";
const MSG = "unexpected end of input at line 1, column 17";
type Verdict =
  | { ok: true }
  | { ok: false; error: { code: string; message: string; minted: boolean } };
const verdictFor = (s: string): Verdict =>
  s === BAD
    ? { ok: false, error: { code: "syntax-error", message: MSG, minted: true } }
    : { ok: true };

// A runner whose validate answers per source and records what it was asked. `asyncImports` lets calls= pass the
// feature check, so the call-graph refusal is reachable.
function validating(answer: (src: string) => Verdict | Promise<Verdict> = verdictFor) {
  const seen: string[] = [];
  const runner = Object.assign(stubRunner(), {
    preempts: true,
    asyncImports: true,
    validate(src: string) {
      seen.push(src);
      return Promise.resolve(answer(src));
    },
  });
  return { runner, seen };
}
const text = (rec: { code?: unknown } | undefined) =>
  new TextDecoder().decode(rec?.code as Uint8Array);

describe("deploy validates JavaScript source (#106)", () => {
  it("POST of a syntax error is 422 invalid-source carrying the runner's message, and stores nothing", async () => {
    const v = validating();
    const r = rig({ runner: v.runner });
    const res = await deploy(r, ROUTE, { as: "alice", src: BAD });
    const b = await assertProblem(res, 422, "invalid-source");
    assert.match(String(b.detail), /line 1, column 17/);
    assert.deepEqual(v.seen, [BAD], "validate was asked, once, with the source");
    assert.deepEqual(await stored(r), []);
    assert.equal((await r.call("GET", VERB, { as: "alice" })).status, 404);
  });

  it("PUT of a syntax error is 422 invalid-source and leaves the stored code as it was", async () => {
    const v = validating();
    const r = rig({ runner: v.runner });
    assert.equal((await deploy(r, ROUTE, { as: "alice", src: SRC })).status, 201);
    const res = await putCode(r, VERB, { as: "alice", src: BAD });
    const b = await assertProblem(res, 422, "invalid-source");
    assert.match(String(b.detail), /line 1, column 17/);
    assert.deepEqual(v.seen, [SRC, BAD]);
    assert.equal(text((await stored(r))[0]), SRC);
  });

  it("valid source still deploys: 201 on POST, 200 on a replacing PUT", async () => {
    const v = validating();
    const r = rig({ runner: v.runner });
    assert.equal((await deploy(r, ROUTE, { as: "alice", src: SRC })).status, 201);
    assert.equal((await putCode(r, VERB, { as: "alice", src: SRC2 })).status, 200);
    assert.deepEqual(v.seen, [SRC, SRC2], "validate fired on both");
  });

  it("a runner without validate deploys bad source as before", async () => {
    const r = rig();
    assert.equal(
      (r.stub as { validate?: unknown }).validate,
      undefined,
      "the default stub has none",
    );
    assert.equal((await deploy(r, ROUTE, { as: "alice", src: BAD })).status, 201);
    assert.equal((await stored(r)).length, 1);
  });

  // Fail closed: a validator that cannot answer must not let unchecked source in.
  const failures: [string, () => Verdict | Promise<Verdict>][] = [
    [
      "an error other than syntax-error",
      () => ({
        ok: false,
        error: { code: "internal", message: "worker crashed: /secret/path", minted: true },
      }),
    ],
    ["a rejection", () => Promise.reject(new Error("pool closed: /secret/path"))],
    [
      "a synchronous throw",
      () => {
        throw new Error("boom: /secret/path");
      },
    ],
  ];
  for (const [name, answer] of failures) {
    it(`POST with ${name} from validate is 503 unavailable, names no runner text, and stores nothing`, async () => {
      const v = validating(answer);
      const r = rig({ runner: v.runner });
      const b = await assertProblem(
        await deploy(r, ROUTE, { as: "alice", src: SRC }),
        503,
        "unavailable",
      );
      assert.equal(v.seen.length, 1, "validate fired");
      assert.doesNotMatch(JSON.stringify(b), /secret|boom|pool closed|crashed/);
      assert.deepEqual(await stored(r), []);
    });
    it(`PUT with ${name} from validate is 503 unavailable and leaves the stored code as it was`, async () => {
      let failing = false;
      const v = validating((s) => (failing ? answer() : verdictFor(s)));
      const r = rig({ runner: v.runner });
      assert.equal((await deploy(r, ROUTE, { as: "alice", src: SRC })).status, 201);
      failing = true;
      const res = await putCode(r, VERB, { as: "alice", src: SRC2 });
      await assertProblem(res, 503, "unavailable");
      assert.equal(v.seen.length, 2, "validate fired on the PUT");
      assert.equal(text((await stored(r))[0]), SRC);
    });
  }
});

describe("deploy validation runs after every earlier refusal and the size cap (#106)", () => {
  type Rig = ReturnType<typeof rig>;
  // Each case deploys BAD, so a validate that ran early would answer 422 instead of the refusal named.
  const cases: [string, (r: Rig) => Promise<Response>, number, string][] = [
    [
      "an unknown query parameter, 400",
      (r) => deploy(r, ROUTE, { as: "alice", src: BAD, query: "frobnicate=1" }),
      400,
      "invalid-input",
    ],
    [
      "fuel, 501",
      (r) => deploy(r, ROUTE, { as: "alice", src: BAD, query: "fuel=1000" }),
      501,
      "unsupported-feature",
    ],
    [
      "a wrong Content-Type, 415",
      (r) => deploy(r, ROUTE, { as: "alice", src: BAD, ct: "text/plain" }),
      415,
      "unsupported-language",
    ],
    [
      "invalid-call-graph, 400",
      (r) =>
        deploy(r, "n:fv", {
          as: "alice",
          kind: "function",
          src: BAD,
          query: "calls=g%3Aact",
        }),
      400,
      "invalid-call-graph",
    ],
  ];
  for (const [name, run, status, code] of cases) {
    it(`${name} wins over a syntax error, and validate is not called`, async () => {
      const v = validating();
      const r = rig({ runner: v.runner });
      assert.equal((await deploy(r, "g:act", { as: "alice", src: SRC })).status, 201);
      v.seen.length = 0;
      await assertProblem(await run(r), status, code);
      assert.deepEqual(v.seen, []);
      assert.equal((await stored(r)).length, 1, "only g:act");
    });
  }

  const big = BAD.padEnd(200, " ");
  it("an oversized POST is 413 and validate is not called", async () => {
    const v = validating();
    const r = rig({ runner: v.runner, maxObjectBytes: 64 });
    await assertProblem(
      await deploy(r, ROUTE, { as: "alice", src: big }),
      413,
      "payload-too-large",
    );
    assert.deepEqual(v.seen, []);
    assert.deepEqual(await stored(r), []);
  });

  it("an oversized PUT is 413 and validate is not called", async () => {
    const v = validating();
    const r = rig({ runner: v.runner, maxObjectBytes: 64 });
    assert.equal((await deploy(r, ROUTE, { as: "alice", src: SRC })).status, 201);
    v.seen.length = 0;
    await assertProblem(
      await putCode(r, VERB, { as: "alice", src: big }),
      413,
      "payload-too-large",
    );
    assert.deepEqual(v.seen, []);
  });

  it("a wrong Content-Type on PUT is refused before validate", async () => {
    const v = validating();
    const r = rig({ runner: v.runner });
    assert.equal((await deploy(r, ROUTE, { as: "alice", src: SRC })).status, 201);
    v.seen.length = 0;
    const res = await putCode(r, VERB, { as: "alice", src: BAD, ct: "text/plain" });
    assert.ok(res.status >= 400 && res.status !== 422, String(res.status));
    assert.deepEqual(v.seen, []);
  });
});

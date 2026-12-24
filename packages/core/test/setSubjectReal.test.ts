// ADR 0028 section 8 against the real, vendored js_runner.wasm, on the Node pool and in process: the functions in
// deployed JavaScript, the refusal of a caller who has not consented, the stand-in while identity is off, and a
// runaway verb after a held write. The stub-runner tests are setSubject.test.ts.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { KEY } from "./identity.helpers.ts";
import { put, putPublic, verbProblem } from "./invoke.helpers.ts";
import { keepEvidence, run, tracedPool, tracedRunner } from "./object.helpers.ts";

keepEvidence();

type Pool = Awaited<ReturnType<typeof tracedPool>>;
type Runner = Awaited<ReturnType<typeof tracedRunner>>;
const OPEN = { read: ["public"], write: ["public"] };
const ID = { pairwiseKey: KEY };
const members = async (r: ReturnType<typeof rig>, p = "/a/b") =>
  (await r.inner.getObject(p))?.members as Record<string, unknown> | undefined;

function cases(name: string, mk: () => Pool | Runner) {
  const world = async (identity: unknown) => {
    const r = rig({
      runner: mk() as never,
      objectBinding: "implicit",
      noAnchors: true,
      ...(identity === undefined ? {} : { identity }),
    });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OPEN, members: {} });
    await seed(r.inner, "/x/y", { owner: "alice", policy: OPEN, members: {} });
    return r;
  };

  describe(`setSubject and setSubjectAt on ${name}`, () => {
    it("a caller who owns the verb stores their real sub as text, on the bound path and on another", async () => {
      const r = await world(ID);
      await put(r, "a/b:v", {
        src: verb("obj.setSubject('for'); obj.setSubjectAt('/x/y', 'for'); return 'ok'"),
      });
      const res = await run(r, "a/b:v", "alice");
      assert.deepEqual([res.status, res.out], [200, "ok"]);
      assert.equal((await members(r))?.for, "alice");
      assert.equal((await members(r, "/x/y"))?.for, "alice");
    });

    for (const call of ["obj.setSubject('for')", "obj.setSubjectAt('/x/y', 'for')"]) {
      it(`a caller of another owner's verb is forbidden by ${call}, and nothing is written`, async () => {
        const r = await world(ID);
        await putPublic(r, "a/b:v", { src: verb(`${call}; return 'ok'`) });
        await verbProblem(
          await r.call("POST", "/a/b:v", { as: "bob", body: "x" }),
          403,
          "forbidden",
        );
        assert.ok(!("for" in ((await members(r)) ?? {})));
        assert.ok(!("for" in ((await members(r, "/x/y")) ?? {})));
      });
    }

    it("a function verb is forbidden-side-effect, and the verb never sees the real sub", async () => {
      const r = await world(ID);
      await put(r, "a/b:f", {
        kind: "function",
        src: verb(
          "try { obj.setSubject('for'); return 'wrote'; } catch (e) { return String(e.message).indexOf('forbidden-side-effect') >= 0 ? 'refused:' + caller.subject() : e.message; }",
        ),
      });
      const res = await run(r, "a/b:f", "alice", "GET");
      assert.equal(res.status, 200, JSON.stringify(res.out));
      assert.ok(String(res.out).startsWith("refused:"), String(res.out));
      assert.ok(
        !String(res.out).includes("alice"),
        "pairwise mode: the verb's own subject() is not the real sub",
      );
    });

    // Without identity the interface carries no setSubject: the runner's stand-in answers.
    it("without identity the call is unsupported-feature, catchable, and ends 501 when not caught", async () => {
      const r = await world(undefined);
      await put(r, "a/b:c", {
        src: verb(
          "try { obj.setSubject('for') } catch (e) { return String(e.message).indexOf('unsupported-feature') >= 0 ? 'refused' : e.message } return 'ran'",
        ),
      });
      await put(r, "a/b:u", { src: verb("obj.setSubjectAt('/x/y', 'for'); return 'ran'") });
      assert.equal((await run(r, "a/b:c", "alice")).out, "refused");
      await verbProblem(
        await r.call("POST", "/a/b:u", { as: "alice", body: "x" }),
        501,
        "unsupported-feature",
        ":u",
      );
      assert.ok(!("for" in ((await members(r)) ?? {})));
    });

    // A runaway verb after a held write: the structured error, the buffer dropped, the host answering.
    for (const [what, src, status] of [
      ["a loop", "for (;;) {}", 504],
      ["a heap bomb", "var a = []; for (;;) a.push(new Array(100000).fill(1))", 0],
    ] as const) {
      it(`${what} after setSubject: ${status ? `${status} timeout` : "a failure"}, nothing stored, the host answers`, async () => {
        const r = await world(ID);
        await put(r, "a/b:v", {
          src: verb(`obj.setSubject('for'); ${src}`),
          query: "wall_ms=300",
        });
        await put(r, "ok:v", { src: verb("return 'up'") });
        const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
        if (status) await verbProblem(res, status, "timeout");
        // Not 501: that is the missing function, not the heap limit.
        else assert.ok(res.status >= 400 && res.status !== 501, `a failure, got ${res.status}`);
        assert.ok(!("for" in ((await members(r)) ?? {})), "the held write is dropped");
        assert.equal((await run(r, "ok:v", "alice")).out, "up");
      });
    }
  });
}

describe("setSubject on the Node pool", () => {
  let pool: Pool;
  before(async () => {
    pool = await tracedPool();
  });
  after(() => pool.close());
  cases("the pool", () => pool);
});

describe("setSubject in process", () => {
  let runner: Runner;
  before(async () => {
    runner = await tracedRunner();
  });
  after(() => runner.close());
  cases("in process", () => runner);
});

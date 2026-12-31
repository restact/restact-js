// ADR 0038 sections 5, 6 and 10 against the real, vendored js_runner.wasm, on the Node pool and in process: a verb that
// runs as its owner writes what its caller may not, reads the owner's identifier, and a runaway one ends in the
// structured error with the host still answering. Composition is the pool's only. The stub-runner tests are
// runsAsFrame.test.ts and runsAsCompose.test.ts.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import { calls } from "./compose.helpers.ts";
import { rig, seed } from "./dataPlane.helpers.ts";
import { expectedPairwise, KEY } from "./identity.helpers.ts";
import { deploy, put, putPublic, verbProblem } from "./invoke.helpers.ts";
import { keepEvidence, run, tracedPool, tracedRunner } from "./object.helpers.ts";

keepEvidence();

type Pool = Awaited<ReturnType<typeof tracedPool>>;
type Runner = Awaited<ReturnType<typeof tracedRunner>>;
const OWNER_WRITE = { read: ["public"], write: ["owner"] };
const members = async (r: ReturnType<typeof rig>, p = "/a/b") =>
  (await r.inner.getObject(p))?.members as Record<string, unknown> | undefined;

function cases(name: string, mk: () => Pool | Runner, composes: boolean) {
  const world = async () => {
    const r = rig({
      runner: mk() as never,
      objectBinding: "implicit",
      noAnchors: true,
      runsAsOwner: true,
      identity: { pairwiseKey: KEY },
    });
    await seed(r.inner, "/a/b", { owner: "alice", policy: OWNER_WRITE, members: {} });
    await seed(r.inner, "/a/c", { owner: "alice", policy: OWNER_WRITE, members: {} });
    return r;
  };

  describe(`a verb that runs as its owner on ${name}`, () => {
    it("bob's call writes an object only alice may write, and reads alice's identifier", async () => {
      const r = await world();
      await putPublic(r, "a/b:v", {
        src: verb("obj.set('n', 'x'); return String(caller.subject())"),
        query: "runs_as=owner",
      });
      const res = await run(r, "a/b:v", "bob");
      assert.deepEqual([res.status, res.out], [200, expectedPairwise("alice", "alice")]);
      assert.equal((await members(r))?.n, "x");
    });

    it("control: without the opt-in bob's write is refused, 403, and nothing is stored", async () => {
      const r = await world();
      await putPublic(r, "a/b:v", { src: verb("obj.set('n', 'x'); return 'ran'") });
      await verbProblem(await r.call("POST", "/a/b:v", { as: "bob", body: "x" }), 403, "forbidden");
      assert.deepEqual(await members(r), {});
    });

    // A runaway verb after a held write: the structured error, the buffer dropped, the host answering. The write
    // comes first, so a verb that never switched ends 403 here instead and the cell is red.
    for (const [what, src, status] of [
      ["a loop", "for (;;) {}", 504],
      ["a heap bomb", "var a = []; for (;;) a.push(new Array(100000).fill(1))", 0],
    ] as const) {
      it(`${what} after a write: ${status ? `${status} timeout` : "a failure"}, nothing stored, the host answers`, async () => {
        const r = await world();
        await putPublic(r, "a/b:v", {
          src: verb(`obj.set('n', 'x'); ${src}`),
          query: "runs_as=owner&wall_ms=300",
        });
        await putPublic(r, "ok:v", { src: verb("return 'up'") });
        const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
        if (status) await verbProblem(res, status, "timeout");
        // Not 501 or 403: those are a missing function and a missing switch, not the limit.
        else
          assert.ok(
            res.status >= 400 && ![501, 403].includes(res.status),
            `a failure, got ${res.status}`,
          );
        assert.deepEqual(await members(r), {}, "the held write is dropped");
        assert.equal((await run(r, "ok:v", "bob")).out, "up");
      });
    }

    if (composes) {
      // ADR 0043 end to end: carol's definition at the exact edge alice's owner-run verb declared is refused, and runs nothing.
      it("a shadow carol deploys at an owner-run verb's declared edge is 503 unavailable, with the fixed detail and no Retry-After", async () => {
        const r = await world();
        await seed(r.inner, "/ws", { owner: "alice", policy: OWNER_WRITE, members: {} });
        await seed(r.inner, "/ws/1", {
          owner: "carol",
          policy: { read: ["public"], write: ["public"] },
          members: {},
        });
        await put(r, "ws/{id}:render", { src: verb("return 'alice'") });
        await putPublic(r, "a/b:v", {
          src: verb("return compose('ws/1:render', '')"),
          query: `${calls("ws/1:render")}&wall_ms=30000&runs_as=owner`,
        });
        const before = await run(r, "a/b:v", "bob");
        assert.deepEqual([before.status, before.out], [200, "alice"]);
        const shadow = await deploy(r, "ws/1:render", {
          as: "carol",
          src: verb("obj.set('ran', 'carol'); return 'carol'"),
          query: "exec=public",
        });
        assert.equal(shadow.status, 201, await shadow.clone().text());
        const res = await r.call("POST", "/a/b:v", { as: "bob", body: "x" });
        assert.equal(res.status, 503, await res.clone().text());
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(body.restact_code, "unavailable");
        assert.ok(
          String(body.detail).startsWith(
            "a verb in this request would run with lent authority, but the verb it reaches belongs to another principal that neither lends this authority nor was chosen by the calling verb's owner",
          ),
          String(body.detail),
        );
        assert.equal(res.headers.get("retry-after"), null);
        assert.equal((await members(r, "/ws/1"))?.ran, undefined, "carol's code ran nothing");
      });

      const TREE = (extra: string) => `${calls("a/c:v")}&wall_ms=30000${extra}`;
      it("a child that admits only its owner runs under the switched parent, and is 403 under bob's unswitched one", async () => {
        const r = await world();
        await put(r, "a/c:v", {
          src: verb("obj.set('m', 'y'); return 'child'"),
          query: "exec=owner",
        });
        await putPublic(r, "a/b:v", {
          src: verb("return compose('a/c:v', '')"),
          query: TREE("&runs_as=owner"),
        });
        await putPublic(r, "a/b:plain", {
          src: verb("return compose('a/c:v', '')"),
          query: TREE(""),
        });
        const ok = await run(r, "a/b:v", "bob");
        assert.deepEqual([ok.status, ok.out], [200, "child"]);
        assert.equal((await members(r, "/a/c"))?.m, "y");
        const refused = await r.call("POST", "/a/b:plain", { as: "bob", body: "x" });
        assert.equal(refused.status, 403, await refused.clone().text());
      });
    }
  });
}

describe("runs as owner on the Node pool", () => {
  let pool: Pool;
  before(async () => {
    pool = await tracedPool();
  });
  after(() => pool.close());
  cases("the pool", () => pool, true);
});

describe("runs as owner in process", () => {
  let runner: Runner;
  before(async () => {
    runner = await tracedRunner();
  });
  after(() => runner.close());
  cases("in process", () => runner, false);
});

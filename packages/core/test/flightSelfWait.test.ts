// A cold build never waits on its leader's cap (restact-js #301): it is counted and ordered under the leader's key,
// so neither a composing tree nor another caller is held behind the leader's own running share.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { rig } from "./dataPlane.helpers.ts";
import { deploy } from "./deploy.helpers.ts";
import { put, putPublic } from "./invoke.helpers.ts";
import { fixture, steerStore, WASM } from "./wasm.helpers.ts";

const INPUT = new Uint8Array([0, 104, 105]);
const sleep = (ms: number) => new Promise((f) => setTimeout(f, ms));

describe("a cold build on the real pool", () => {
  it("a tree that composes into a cold component its own caller is also leading is not held to its wall", {
    timeout: 90_000,
  }, async () => {
    const pool = await makePool();
    try {
      const store = steerStore();
      const r = rig({ runner: pool as never, artifacts: store.wrap, requestTimeoutMs: 60_000 });
      const d = await deploy(r, "x:v", {
        as: "alice",
        ct: WASM,
        src: fixture("probe"),
        query: "calls=x2%3Av",
      });
      assert.equal(d.status, 201, await d.clone().text());
      // The script spins about a second, holding alice's one running place, then composes the cold component.
      await put(r, "p:v", {
        src: verb(
          "var t = Date.now(); var i = 0; while (Date.now() - t < 1000 && i < 2e9) { i++; } return compose('x:v', '')",
        ),
        query: "calls=x%3Av&wall_ms=8000",
      });
      store.mode = "miss";
      const t0 = performance.now();
      const done = async (res: Response) => ({ status: res.status, ms: performance.now() - t0 });
      const p = r.call("POST", "/p:v", { as: "alice", body: "x" }).then(done);
      await sleep(400);
      // Alice leads x:v's build from a second root while her first tree is about to wait on the same build.
      const x = r.call("POST", "/x:v", { as: "alice", body: INPUT }).then(done);
      const [pr, xr] = await Promise.all([p, x]);
      assert.equal(pr.status, 200, `p:v answered ${pr.status} after ${Math.round(pr.ms)} ms`);
      assert.ok(pr.ms < 6000, `p:v returned well inside its 8 s wall: ${Math.round(pr.ms)} ms`);
      assert.equal(xr.status, 200, `x:v answered ${xr.status}`);
    } finally {
      await pool.close();
    }
  });

  it("another caller's call to a component whose build a busy caller leads returns quickly", {
    timeout: 90_000,
  }, async () => {
    const pool = await makePool();
    try {
      const store = steerStore();
      const r = rig({ runner: pool as never, artifacts: store.wrap, requestTimeoutMs: 60_000 });
      const d = await deploy(r, "x:v", {
        as: "carol",
        ct: WASM,
        src: fixture("probe"),
        query: "exec=public&calls=x2%3Av",
      });
      assert.equal(d.status, 201, await d.clone().text());
      await putPublic(r, "spin:v", { src: verb("while (true) {}"), query: "wall_ms=6000" });
      store.mode = "miss";
      const t0 = performance.now();
      const done = async (res: Response) => ({ status: res.status, ms: performance.now() - t0 });
      // Bob holds his share with a spin, then leads x:v's build; alice waits on that build.
      const spin = r.call("POST", "/spin:v", { as: "bob", body: "x" }).then(done);
      await sleep(300);
      const lead = r.call("POST", "/x:v", { as: "bob", body: INPUT }).then(done);
      await sleep(300);
      const alice = await r.call("POST", "/x:v", { as: "alice", body: INPUT }).then(done);
      assert.equal(alice.status, 200, `alice's x:v answered ${alice.status}`);
      assert.ok(
        alice.ms < 4000,
        `alice's call returned before bob's spin ended: ${Math.round(alice.ms)} ms`,
      );
      await Promise.all([spin, lead]);
    } finally {
      await pool.close();
    }
  });
});

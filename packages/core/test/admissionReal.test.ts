// The real Node pool under admission (restact-js #301, ADR 0036 sections 3 and 14): with the default option, anonymous
// callers cannot hold every executor, and an identified caller still gets one. The stub tests prove the counting; this
// one proves it is enough to protect the pool's own limit.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import { adm } from "./admission.helpers.ts";
import { rig } from "./deploy.helpers.ts";
import { put, putPublic, verbProblem } from "./invoke.helpers.ts";

// The rig knows alice, bob and carol by name; any other subject is passed as the JSON the rig's provider reads.
const who = (sub: string) => JSON.stringify({ sub });

describe("admission on the real pool", () => {
  it("twelve concurrent anonymous spinning calls on a pool sized for them: eight run, four are 429 quota, and an identified caller still gets an executor (#301)", async () => {
    // Flat calls run `size` at a time (the default is 4); `maxWorkers` only lets a composing tree's blocked parents
    // go beyond it. Eight admitted calls plus the identified caller's one need nine running at once.
    const pool = await makePool({ size: 9 });
    try {
      const r = rig({ runner: pool as never, requestTimeoutMs: 120_000 });
      await putPublic(r, "spin:v", { src: verb("while (true) {}"), query: "wall_ms=4000" });
      await put(r, "up:v", { src: verb("return 'up'") });
      const spins = Array.from({ length: 12 }, () => r.call("POST", "/spin:v", { body: "x" }));
      // The refused four answer at once; the admitted eight spin until their wall.
      await new Promise((f) => setTimeout(f, 1500));
      const alice = await r.call("POST", "/up:v", { as: "alice", body: "x" });
      assert.equal(
        alice.status,
        200,
        `an identified caller still gets an executor: ${alice.status}`,
      );
      assert.equal(await alice.text(), "up");
      const answers = await Promise.all(spins);
      const refused = answers.filter((x) => x.status === 429);
      assert.equal(refused.length, 4, answers.map((x) => x.status).join(","));
      for (const x of refused) await verbProblem(x, 429, "quota");
      assert.equal(
        answers.filter((x) => x.status === 503).length,
        0,
        "the pool's own limit was never reached",
      );
    } finally {
      await pool.close();
    }
  });

  it("at the default pool size an identified caller still gets an executor while one caller's spinning calls fill its share and queue (#301)", async () => {
    // Five spins of one key: its share of three run and two queue, so the fourth place is alice's.
    const pool = await makePool();
    try {
      const r = rig({ runner: pool as never, requestTimeoutMs: 120_000 });
      await putPublic(r, "spin:v", { src: verb("while (true) {}"), query: "wall_ms=3000" });
      await put(r, "up:v", { src: verb("return 'up'") });
      const ends: number[] = [];
      const spins = [0, 1, 2, 3, 4].map(() =>
        r
          .call("POST", "/spin:v", { as: who("mallory"), body: "x" })
          .finally(() => ends.push(performance.now())),
      );
      await new Promise((f) => setTimeout(f, 500));
      const alice = await r.call("POST", "/up:v", { as: "alice", body: "x" });
      assert.equal(
        alice.status,
        200,
        `an identified caller still gets an executor: ${alice.status}`,
      );
      // A first-in first-out queue answers her only after a spin's wall; a key's share leaves her a place at once.
      assert.equal(ends.length, 0, "alice was answered while no spin had ended");
      await Promise.all(spins);
    } finally {
      await pool.close();
    }
  });

  it("two callers each sending two spinning calls on a pool of two, one place per key: an identified caller is served ahead of their queued second spins (#301)", async () => {
    // One place per key: mallory and eve each run one spin (2 s wall) and queue a second (5 s wall, counted from its
    // request). First-in first-out serves alice only when the second spins end near 5 s; the key order serves her
    // when the first spins free their places near 2 s.
    const pool = await makePool({ size: 2 });
    try {
      const r = rig({ runner: pool as never, requestTimeoutMs: 120_000 });
      await putPublic(r, "spin:v", { src: verb("while (true) {}"), query: "wall_ms=2000" });
      await putPublic(r, "slow:v", { src: verb("while (true) {}"), query: "wall_ms=5000" });
      // A long wall of its own: a wall counts from the request, so a slow respawn of the two killed spins under load
      // would time alice out while she waits, and the order assertion below is the only proof wanted.
      await put(r, "up:v", { src: verb("return 'up'"), query: "wall_ms=20000" });
      const ends: Record<string, number> = {};
      const spin = (route: string, as: string) =>
        r
          .call("POST", `/${route}`, { as: who(as), body: "x" })
          .finally(() => (ends[`${route}/${as}`] = performance.now()));
      const spins = [spin("spin:v", "mallory"), spin("spin:v", "eve")];
      // The 2 s spins are in the pool before the 5 s ones queue, so the queued ones are older than alice's call.
      await new Promise((f) => setTimeout(f, 150));
      spins.push(spin("slow:v", "mallory"), spin("slow:v", "eve"));
      await new Promise((f) => setTimeout(f, 150));
      const alice = await r.call("POST", "/up:v", { as: "alice", body: "x" });
      const aliceEnd = performance.now();
      assert.equal(
        alice.status,
        200,
        `an identified caller still gets an executor: ${alice.status}`,
      );
      await Promise.all(spins);
      const firstSlow = Math.min(ends["slow:v/mallory"] as number, ends["slow:v/eve"] as number);
      assert.ok(
        aliceEnd < firstSlow,
        "alice was answered before the first queued 5 s spin ended: first-in first-out would serve them first",
      );
    } finally {
      await pool.close();
    }
  });

  it("calls: 2 on a real pool: a third concurrent call from one caller is 429 while a second caller is served", async () => {
    // Two of alice's calls and bob's one are three flat calls at once.
    const pool = await makePool({ size: 3 });
    try {
      const r = rig({
        runner: pool as never,
        requestTimeoutMs: 120_000,
        admission: adm({ calls: 2 }),
      } as never);
      await put(r, "spin:v", { src: verb("while (true) {}"), query: "wall_ms=3000" });
      await putPublic(r, "up:v", { src: verb("return 'up'") });
      const spins = [0, 1, 2].map(() => r.call("POST", "/spin:v", { as: "alice", body: "x" }));
      await new Promise((f) => setTimeout(f, 1000));
      assert.equal((await r.call("POST", "/up:v", { as: "bob", body: "x" })).status, 200);
      const answers = await Promise.all(spins);
      assert.equal(
        answers.filter((x) => x.status === 429).length,
        1,
        answers.map((x) => x.status).join(","),
      );
    } finally {
      await pool.close();
    }
  });
});

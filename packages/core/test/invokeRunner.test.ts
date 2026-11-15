// ADR 0009: the core against the real, vendored js_runner.wasm, in process and on the Node pool. Kept apart so the
// stub tests stay fast. `runner` is reached through the runner package's own test loaders, which transpile on demand.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { forge, makeRunner, verb } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { Runner } from "../src/index.ts";
import { rig } from "./deploy.helpers.ts";
import { put, putFn, verbProblem } from "./invoke.helpers.ts";

type Driver = {
  name: string;
  make: () => Promise<{ invoke: Runner["invoke"]; close(): Promise<void> }>;
};
const drivers: Driver[] = [
  { name: "in process", make: () => makeRunner() },
  { name: "pool", make: () => makePool() },
];

for (const d of drivers) {
  describe(`real runner, ${d.name}`, () => {
    let runner: Awaited<ReturnType<Driver["make"]>>;
    before(async () => {
      runner = await d.make();
    });
    after(() => runner.close());
    const mk = () => rig({ runner });

    // ADR 0011 section 1: the re-pinned runner reports the HTTP interfaces, which createCore's httpVerbs needs.
    it("reports httpFrames, so createCore accepts httpVerbs on it", () => {
      assert.equal((runner as { httpFrames?: boolean }).httpFrames, true);
      rig({ runner, httpVerbs: {} });
    });

    it("a JavaScript echo action answers through core.fetch", async () => {
      const r = mk();
      await put(r, "a:echo", { src: verb("return input") });
      const res = await r.call("POST", "/a:echo", { as: "alice", body: "hello" });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "hello");
    });

    it("a word-count function answers a GET with ?input=", async () => {
      const r = mk();
      await putFn(r, "a:wc", {
        src: verb("return String(input.trim().split(/\\s+/).filter(Boolean).length)"),
        query: "produces=text/plain",
      });
      const res = await r.call("GET", "/a:wc?input=one+two%20three", { as: "alice" });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "3");
      assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
    });

    it("a verb that throws is 422 script-error with its message", async () => {
      const r = mk();
      await put(r, "a:v", { src: verb("throw new Error('boom')") });
      const body = await verbProblem(
        await r.call("POST", "/a:v", { as: "alice", body: "x" }),
        422,
        "script-error",
      );
      assert.match(String(body.detail), /boom/);
    });

    it("a verb forging unauthorized is 422 invalid-input with no WWW-Authenticate (l.1704-1719)", async () => {
      const r = mk();
      await put(r, "a:v", { src: verb(forge("unauthorized", "let me in")) });
      const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
      await verbProblem(res, 422, "invalid-input");
      assert.equal(res.headers.get("www-authenticate"), null);
    });

    it("a verb that calls an identity function gets nothing, and the refusal is 501 unsupported-feature", async () => {
      const r = mk();
      await put(r, "a:v", { src: verb("return String(caller.subject())") });
      await verbProblem(
        await r.call("POST", "/a:v", { as: "alice", body: "x" }),
        501,
        "unsupported-feature",
      );
    });

    it("unbounded recursion is a structured error and the host stays responsive", async () => {
      const r = mk();
      await put(r, "a:v", { src: verb("function f() { return f() + 1 } return f()") });
      const res = await r.call("POST", "/a:v", { as: "alice", body: "x" });
      if (d.name === "in process") {
        await verbProblem(res, 507, "memory-limit");
      } else {
        // The worker's wasm stack overflows as a trap, not QuickJS's stack check: a runner gap, not the core's.
        assert.ok([507, 500].includes(res.status), `status ${res.status}`);
        assert.match(
          ((await res.json()) as { restact_code: string }).restact_code,
          /^(memory-limit|trap)$/,
        );
      }
      await put(r, "a:ok", { src: verb("return 'up'") });
      assert.equal(await (await r.call("POST", "/a:ok", { as: "alice", body: "x" })).text(), "up");
    });

    // restactd#1239: heap exhaustion surfaces as the verb's own error until the runner is re-pinned.
    it("heap exhaustion is 422 script-error, the known gap (restactd#1239), and the host stays responsive", async () => {
      const r = mk();
      await put(r, "a:v", { src: verb("var a = []; for (;;) a.push(new Array(100000).fill(1))") });
      const body = await verbProblem(
        await r.call("POST", "/a:v", { as: "alice", body: "x" }),
        422,
        "script-error",
      );
      assert.match(String(body.detail), /out of memory/);
      await put(r, "a:ok", { src: verb("return 'up'") });
      assert.equal(await (await r.call("POST", "/a:ok", { as: "alice", body: "x" })).text(), "up");
    });
  });
}

describe("a runaway verb ends in a structured 504 (l.1163-1165) and the host answers afterwards", () => {
  it("pool: while (true) {} with wall_ms=300 is 504 timeout, the event loop keeps running, and the next call works", async () => {
    const pool = await makePool();
    try {
      const r = rig({ runner: pool });
      await put(r, "a:spin", { src: verb("while (true) {}"), query: "wall_ms=300" });
      await put(r, "a:ok", { src: verb("return 'up'") });
      // proves the main thread is free while the worker spins: a timer set before the call fires during it
      let ticks = 0;
      const t = setInterval(() => ticks++, 20);
      const t0 = performance.now();
      const res = await r.call("POST", "/a:spin", { as: "alice", body: "x" });
      clearInterval(t);
      await verbProblem(res, 504, "timeout", ":spin");
      assert.ok(performance.now() - t0 < 10_000, "ended near the deadline");
      assert.ok(ticks >= 3, `the event loop ran ${ticks} ticks during the loop`);
      assert.equal(await (await r.call("POST", "/a:ok", { as: "alice", body: "x" })).text(), "up");
    } finally {
      await pool.close();
    }
  });

  // A pure loop in process runs to the tick cap (ADR 0003), minutes long; one that reads the clock ends at the deadline.
  it("in process: a clock-reading loop with wall_ms=300 is 504 timeout and the next call works", async () => {
    const runner = await makeRunner();
    try {
      const r = rig({ runner });
      await put(r, "a:spin", { src: verb("for (;;) Date.now()"), query: "wall_ms=300" });
      await put(r, "a:ok", { src: verb("return 'up'") });
      const res = await r.call("POST", "/a:spin", { as: "alice", body: "x" });
      await verbProblem(res, 504, "timeout", ":spin");
      assert.equal(await (await r.call("POST", "/a:ok", { as: "alice", body: "x" })).text(), "up");
    } finally {
      await runner.close();
    }
  });
});

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { LogEntry } from "../../runner/test/contract.ts";
import { makeRunner } from "../../runner/test/invoke-helpers.ts";
import { makePool } from "../../runner/test/pool-helpers.ts";
import type { VerbRunner } from "../src/index.ts";
import { put, verbProblem } from "./invoke.helpers.ts";
import { implicitRig, seed } from "./object.helpers.ts";

// A guest stack overflow ends the call as 507 memory-limit on every driver. The runner's limit cannot be caught: a
// verb that recurses inside try/catch never runs its catch body, so it cannot write or log after the overflow.
type Closable = { invoke: VerbRunner["invoke"]; close(): Promise<void> };
const logs: string[] = [];
const onLog = (e: LogEntry) => void logs.push(e.line);
const drivers: { name: string; make: () => Promise<Closable> }[] = [
  { name: "in process", make: () => makeRunner({ onLog } as Parameters<typeof makeRunner>[0]) },
  { name: "pool", make: () => makePool({ onLog }) },
];

for (const d of drivers) {
  describe(`unbounded recursion inside try/catch, ${d.name}`, () => {
    let runner: Closable;
    before(async () => {
      runner = await d.make();
    });
    after(() => runner.close());

    it("is 507 memory-limit, the catch body neither writes nor logs, and the host answers afterwards", async () => {
      logs.length = 0;
      const r = implicitRig({ runner });
      await seed(r.inner, "/a/b", { members: {} });
      await put(r, "a/b:v", {
        src:
          "function f() { return f() + 1 }" +
          " function invoke(input) { try { return f() } catch (e) { obj.set('caught', 'x'); console.log('CAUGHT-MARK'); return 'swallowed' } }",
      });
      const res = await r.call("POST", "/a/b:v", { as: "alice", body: "x" });
      await verbProblem(res, 507, "memory-limit");
      assert.deepEqual((await r.inner.getObject("/a/b"))?.members, {});
      assert.ok(!logs.some((l) => l.includes("CAUGHT-MARK")), "the catch body did not log");
      await put(r, "a/b:ok", { src: "function invoke(input) { return 'up' }" });
      assert.equal(
        await (await r.call("POST", "/a/b:ok", { as: "alice", body: "x" })).text(),
        "up",
      );
    });
  });
}

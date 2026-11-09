// CONTRACT, runaway loops that reach a host import are ended by the deadline (ADR 0003). Each runs in a
// child process with a hard timeout so a regression fails this test instead of hanging CI.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CHILD = fileURLToPath(new URL("fixtures/loop-child.ts", import.meta.url));

for (const scenario of ["clock-loop", "host.log-loop"]) {
  test(`${scenario} with a 200 ms deadline ends in timeout, minted, and quickly`, () => {
    const r = spawnSync(process.execPath, [CHILD, scenario], {
      timeout: 20_000,
      killSignal: "SIGKILL",
      encoding: "utf8",
    });
    if (r.error || r.signal) {
      assert.fail(
        `${scenario}: no result within 20 s (${r.error?.message ?? r.signal}); the loop was not stopped`,
      );
    }
    assert.equal(r.status, 0, `${scenario}: child failed: ${r.stderr}`);
    const out = JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
    assert.equal(out.code, "timeout", `${scenario}: ${r.stdout}`);
    assert.equal(out.minted, true);
    assert.ok(out.ms < 10_000, `${scenario} took ${out.ms} ms; it must end near the deadline`);
  });
}

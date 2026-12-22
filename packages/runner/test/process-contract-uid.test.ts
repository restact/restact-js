// 7j.K01: the contract suite on the uid pool (ADR 0024 slice 7, task 10). Skipped unless the container line sets
// RESTACT_PROOF_LIVE=1, RESTACT_UID=1 and RESTACT_UID_BASE, as test/process-pool.test.ts's 7h.K01 does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type ContractDriver, contractChecks, runContract } from "../src/contract/index.ts";
import { createProcessPool } from "../src/node/process/pool.ts";
import { MIN_MEMORY, newRec, startWith, wrapFactory } from "./process-contract-helpers.ts";

const UID_LIVE =
  process.env.RESTACT_PROOF_LIVE === "1" &&
  process.env.RESTACT_UID === "1" &&
  process.env.RESTACT_UID_BASE !== undefined
    ? false
    : "set RESTACT_PROOF_LIVE=1, RESTACT_UID=1 and RESTACT_UID_BASE: a uid test runs in the container only";

test("7j.K01 the suite on the uid pool: every check passes", {
  skip: UID_LIVE,
  timeout: 900_000,
}, async (t) => {
  const t0 = performance.now();
  const options = {
    launcher: "uid",
    uidBase: Number(process.env.RESTACT_UID_BASE),
    memoryLimitBytes: MIN_MEMORY,
    size: 2,
    maxProcesses: 4,
  };
  const rec = newRec();
  const made: ContractDriver[] = [];
  const make = async () => {
    const d = await createProcessPool(options);
    made.push(d);
    return d;
  };
  const makeGated = async (gate: Promise<void>) => {
    const d = await startWith(options, { createProcessFactory: wrapFactory(rec, { gate }) });
    made.push(d);
    return d;
  };
  try {
    const report = await runContract(make, { makeGated });
    const detail = report.lines.join("\n");
    assert.deepEqual(
      report.results.map((r) => [r.id, r.status]),
      contractChecks.map((c) => [c.id, "pass"]),
      detail,
    );
    assert.equal(report.ok, true, detail);
    assert.ok(rec.gatedSends >= 4, "each cold check held a job at the gate: " + rec.gatedSends);
  } finally {
    const ms = Math.round(performance.now() - t0);
    t.diagnostic("7j.K01 total ms " + ms);
    console.log("7j.K01 total ms " + ms);
    await Promise.all(made.map((d) => d.close().catch(() => undefined)));
  }
});

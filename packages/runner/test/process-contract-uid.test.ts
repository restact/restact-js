// 7j.K01: the contract suite on the uid pool (ADR 0024 slice 7, task 10). Skipped unless the container line sets
// RESTACT_UID=1 and RESTACT_UID_BASE, as test/process-pool.test.ts's 7h.K01 does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type ContractDriver, contractChecks, runContract } from "../src/contract/index.ts";
import { createProcessPool } from "../src/node/process/pool.ts";
import {
  gatedUidBase,
  MIN_MEMORY,
  newRec,
  SUITE_CONCURRENCY,
  SUITE_MAX_PROCESSES,
  SUITE_POOL_SIZE,
  startWith,
  wrapFactory,
} from "./process-contract-helpers.ts";

const UID_LIVE =
  process.env.RESTACT_UID === "1" && process.env.RESTACT_UID_BASE !== undefined
    ? false
    : "set RESTACT_UID=1 and RESTACT_UID_BASE: a uid test runs in the container only";

test("7j.K01 the suite on the uid pool: every check passes", {
  skip: UID_LIVE,
  timeout: 900_000,
}, async (t) => {
  const t0 = performance.now();
  const options = {
    launcher: "uid",
    uidBase: Number(process.env.RESTACT_UID_BASE),
    memoryLimitBytes: MIN_MEMORY,
    size: SUITE_POOL_SIZE,
    maxProcesses: SUITE_MAX_PROCESSES,
  };
  // The cold checks open the gated pool while the main pool is open, and one range serves one pool.
  const gatedOptions = { ...options, uidBase: gatedUidBase(options.uidBase, options.maxProcesses) };
  const rec = newRec();
  const made: ContractDriver[] = [];
  const make = async () => {
    const d = await createProcessPool(options);
    made.push(d);
    return d;
  };
  const makeGated = async (gate: Promise<void>) => {
    const d = await startWith(gatedOptions, { createProcessFactory: wrapFactory(rec, { gate }) });
    made.push(d);
    return d;
  };
  try {
    assert.equal(options.size, SUITE_CONCURRENCY, "the pool's size is the suite's concurrency");
    assert.equal(
      gatedOptions.uidBase,
      options.uidBase + options.maxProcesses + 1,
      "the ranges do not overlap",
    );
    const report = await runContract(make, { concurrency: SUITE_CONCURRENCY, makeGated });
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

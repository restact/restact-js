// 7j.K01: the contract suite on the uid pool (ADR 0024 slice 7, task 10). Skipped unless the container line sets
// RESTACT_UID=1 and RESTACT_UID_BASE, as test/process-pool.test.ts's 7h.K01 does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type ContractDriver, contractChecks, runContract } from "../src/contract/index.ts";
import { createProcessPool, type ProcessPool } from "../src/node/process/pool.ts";
import {
  COLD_CHECKS,
  gatedUidBase,
  MIN_MEMORY,
  newRec,
  SUITE_CONCURRENCY,
  SUITE_MAX_PROCESSES,
  SUITE_POOL_SIZE,
  SUITE_QUEUED_LIMIT_MS,
  startWith,
  wrapFactory,
} from "./process-contract-helpers.ts";
import { reapAll } from "./process-proof-helpers.ts";

const UID_LIVE =
  process.env.RESTACT_UID === "1" && process.env.RESTACT_UID_BASE !== undefined
    ? false
    : "set RESTACT_UID=1 and RESTACT_UID_BASE: a uid test runs in the container only";

test("7j.K01 the suite on the uid pool: every check passes", {
  skip: UID_LIVE,
  // Under the CI step's timeout -k 10 900, so node:test names the hung check before the outer kill.
  timeout: 840_000,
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
  // Each pool's own range, read off its containment report when it opens.
  const ranges: { main: boolean; first: number; last: number }[] = [];
  const note = (d: ProcessPool, main: boolean) => {
    const r = d.containment.uidRange;
    if (r !== undefined) ranges.push({ main, first: r.first, last: r.last });
  };
  const make = async () => {
    const d = await createProcessPool(options);
    note(d, true);
    made.push(d);
    return d;
  };
  const makeGated = async (gate: Promise<void>) => {
    const d = await startWith(gatedOptions, { createProcessFactory: wrapFactory(rec, { gate }) });
    note(d, false);
    made.push(d);
    return d;
  };
  try {
    const report = await runContract(make, {
      concurrency: SUITE_CONCURRENCY,
      queuedLimitMs: SUITE_QUEUED_LIMIT_MS,
      makeGated,
    });
    const detail = report.lines.join("\n");
    assert.deepEqual(
      report.results.map((r) => [r.id, r.status]),
      contractChecks.map((c) => [c.id, "pass"]),
      detail,
    );
    assert.equal(report.ok, true, detail);
    // One range serves one pool: a gated pool's range must not meet a main pool's.
    const mains = ranges.filter((r) => r.main);
    const gateds = ranges.filter((r) => !r.main);
    assert.ok(mains.length > 0 && gateds.length > 0, "both kinds of pool reported a uid range");
    for (const m of mains) {
      for (const g of gateds) {
        assert.ok(
          m.last < g.first || g.last < m.first,
          `ranges ${m.first}-${m.last} and ${g.first}-${g.last} overlap`,
        );
      }
    }
    assert.equal(rec.gatedSends, COLD_CHECKS, "each cold check held one job at the gate");
  } finally {
    const ms = Math.round(performance.now() - t0);
    t.diagnostic("7j.K01 total ms " + ms);
    console.log("7j.K01 total ms " + ms);
    await Promise.all(made.map((d) => d.close().catch(() => undefined)));
    // The gated pools' children only: createProcessPool shows no handle on the main pools' children.
    await reapAll(rec.spawned);
  }
});

// The contract suite on the process pool (ADR 0024 slice 7, task 10; tests 7j.01 to 7j.04 and 7j.L01).
//
// 7j.01 to 7j.04 are B2: the real executor factory and real children, with only the containment proof canned, under the
// uncontained preset. 7j.L01 is B3 (bubblewrap) and is skipped unless its gates are set; the orchestrator and CI run it.
// The two silence checks and the two during-the-run signal checks give their call time for an executor's start, for every
// driver (rulings on issue 247). The suite and the fault hook make no exception for the pool: a check that cannot pass
// here stays red.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runFaultChecks } from "../src/contract/faults.ts";
import { type ContractDriver, contractChecks, runContract } from "../src/contract/index.ts";
import { createProcessPool, type ProcessPool } from "../src/node/process/pool.ts";
import { bytes, verb } from "./invoke-helpers.ts";
import {
  COLD_CHECKS,
  type Config,
  cannedDeps,
  type Fault,
  MIN_MEMORY,
  NONE,
  newRec,
  type Rec,
  SUITE_CONCURRENCY,
  SUITE_MAX_PROCESSES,
  SUITE_POOL_SIZE,
  SUITE_QUEUED_LIMIT_MS,
  startWith,
  until,
  wrapFactory,
} from "./process-contract-helpers.ts";
import { reapAll } from "./process-proof-helpers.ts";

const LINUX = process.platform === "linux" ? false : "the process executor runs on Linux only";
const LIVE =
  process.env.RESTACT_PROOF_LIVE === "1"
    ? false
    : "set RESTACT_PROOF_LIVE=1: this test starts a real pool, which runs the growing proof";
const BWRAP_LIVE =
  LIVE !== false ? LIVE : process.env.RESTACT_BWRAP === "1" ? false : "set RESTACT_BWRAP=1 as well";

// The four cold signal checks are the ones makeGated serves; the pool's own run passes all of the suite's checks, so the
// expectation here is the id list the suite itself exports, each with the status createPool gets (pass).
const POOL_CONFIG: Config = { ...NONE, size: SUITE_POOL_SIZE, maxProcesses: SUITE_MAX_PROCESSES };
const SUITE_OPTS = { concurrency: SUITE_CONCURRENCY, queuedLimitMs: SUITE_QUEUED_LIMIT_MS };

test("7j.01 the suite on the process pool: every check passes, as on createPool", {
  skip: LINUX,
  timeout: 290_000,
}, async () => {
  const rec = newRec();
  const made: ContractDriver[] = [];
  const make = async () => {
    const d = await startWith(POOL_CONFIG, cannedDeps(rec));
    made.push(d);
    return d;
  };
  const makeGated = async (gate: Promise<void>) => {
    const d = await startWith(POOL_CONFIG, cannedDeps(rec, { gate }));
    made.push(d);
    return d;
  };
  try {
    // The queued checks need as many executors as the suite's concurrency: read it off a started pool.
    const probe = await make();
    assert.equal(
      (probe as unknown as ProcessPool).executors.live,
      SUITE_CONCURRENCY,
      "the pool starts as many executors as the suite runs calls at once",
    );
    const report = await runContract(make, { ...SUITE_OPTS, makeGated });
    const detail = report.lines.join("\n");
    assert.deepEqual(
      report.results.map((r) => [r.id, r.status]),
      contractChecks.map((c) => [c.id, "pass"]),
      detail,
    );
    assert.equal(report.ok, true, detail);
    // A gate that never holds would let the cold checks pass without a cold stage.
    assert.equal(rec.gatedSends, COLD_CHECKS, "each cold check held one job at the gate");
  } finally {
    await Promise.all(made.map((d) => d.close().catch(() => undefined)));
    await reapAll(rec.spawned);
  }
});

test("7j.02 the fault checks on the process pool: every fault is made and every check passes", {
  skip: LINUX,
  timeout: 290_000,
}, async () => {
  const recs = new Map<string, Rec>();
  const made: ContractDriver[] = [];
  const make = async (fault: Fault) => {
    const rec = newRec();
    recs.set(fault.kind, rec);
    // One slot and no spare for the late end, the start faults and the import faults; two for the call beside the dead one.
    const n = fault.kind === "exit-in-run" ? 2 : 1;
    const d = await startWith({ ...NONE, size: n, maxProcesses: n }, cannedDeps(rec, { fault }));
    made.push(d);
    return d;
  };
  try {
    const report = await runFaultChecks(make);
    const detail = report.lines.join("\n");
    assert.deepEqual(
      report.results.map((r) => r.status),
      report.results.map(() => "pass"),
      detail,
    );
    assert.equal(report.results.length, 5, detail);
    assert.equal(report.ok, true, detail);
    for (const kind of ["exit-in-run", "exit-in-import", "fail-starts", "late-end", "breach"]) {
      const rec = recs.get(kind);
      assert.ok(rec, "the hook asked for the " + kind + " fault");
      assert.ok(rec.fired >= 1, "the " + kind + " fault reached a child: " + rec.fired);
    }
  } finally {
    await Promise.all(made.map((d) => d.close().catch(() => undefined)));
    for (const r of recs.values()) await reapAll(r.spawned);
  }
});

test("7j.03 the pool's driver reads: preempts, asyncImports and memoryLimitBytes", {
  skip: LINUX,
  timeout: 60_000,
}, async () => {
  const rec = newRec();
  const p = await startWith({ ...NONE, size: 1, maxProcesses: 1 }, cannedDeps(rec));
  const q = await startWith(
    { ...NONE, memoryLimitBytes: 1_073_741_824, size: 1, maxProcesses: 1 },
    cannedDeps(rec),
  );
  try {
    assert.equal(p.preempts, true);
    assert.equal(p.asyncImports, true);
    assert.equal(p.memoryLimitBytes, 939_524_096); // the literal, read off the pool
    // The read follows the option, not a constant.
    assert.equal(q.memoryLimitBytes, 1_073_741_824);
  } finally {
    await Promise.all([p.close(), q.close()]);
    await reapAll(rec.spawned);
  }
});

test("7j.04 the gate holds a call on a child that has not been given its job, and its opening releases it", {
  skip: LINUX,
  timeout: 60_000,
}, async () => {
  const rec = newRec();
  let open!: () => void;
  const gate = new Promise<void>((r) => {
    open = r;
  });
  const p = await startWith({ ...NONE, size: 1, maxProcesses: 1 }, cannedDeps(rec, { gate }));
  try {
    // The real child must be up before the window starts, so a wrapper that ignored the gate would settle inside it.
    assert.ok(await until(() => rec.readied >= 1, 20_000), "the real executor became ready");
    const call = p.invoke(verb("return input"), bytes("held"), { deadlineMs: 30_000 });
    const early = await Promise.race([
      call.then(() => "settled"),
      new Promise<string>((r) => setTimeout(() => r("held"), 1_500)),
    ]);
    assert.equal(early, "held", "the call settled while the gate was closed");
    assert.ok(rec.gatedSends >= 1, "the wrapper held the job while the gate was closed");
    open();
    const o = await call;
    assert.ok(o.ok, JSON.stringify(o));
    assert.equal(new TextDecoder().decode((o as { value: Uint8Array }).value), "held");
  } finally {
    open();
    await p.close();
    await reapAll(rec.spawned);
  }
});

// The item limit belongs to the external front: the pool without one serves a longer list.
test("X6c.08 on the pool with no front a verb reads 65,537 roles", {
  skip: LINUX,
  timeout: 60_000,
}, async () => {
  const rec = newRec();
  const p = await startWith({ ...NONE, size: 1, maxProcesses: 1 }, cannedDeps(rec));
  try {
    let asked = 0;
    const o = await p.invoke(verb("return String(caller.roles().length)"), bytes(""), {
      deadlineMs: 20_000,
      imports: {
        identity: {
          roles: () => {
            asked++;
            return new Array<string>(65_537).fill("r");
          },
        },
      },
    });
    assert.equal(asked, 1, "the import ran");
    assert.ok(o.ok, JSON.stringify(o));
    assert.equal(new TextDecoder().decode((o as { value: Uint8Array }).value), "65537");
  } finally {
    await p.close();
    await reapAll(rec.spawned);
  }
});

test("7j.L01 the suite on the bubblewrap pool: every check passes", {
  skip: BWRAP_LIVE,
  // A run takes an estimated 330 to 360 s on an 8-core machine. The bound stops a hang: under the local run line's timeout -k 10 900
  // and inside the limits of CI's ci (60 minutes) and test-node24 (30 minutes) jobs.
  timeout: 840_000,
}, async (t) => {
  const t0 = performance.now();
  const options = {
    memoryLimitBytes: MIN_MEMORY,
    size: SUITE_POOL_SIZE,
    maxProcesses: SUITE_MAX_PROCESSES,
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
    const report = await runContract(make, { ...SUITE_OPTS, makeGated });
    const detail = report.lines.join("\n");
    assert.deepEqual(
      report.results.map((r) => [r.id, r.status]),
      contractChecks.map((c) => [c.id, "pass"]),
      detail,
    );
    assert.equal(report.ok, true, detail);
    assert.equal(rec.gatedSends, COLD_CHECKS, "each cold check held one job at the gate");
  } finally {
    const ms = Math.round(performance.now() - t0);
    t.diagnostic("7j.L01 total ms " + ms);
    console.log("7j.L01 total ms " + ms);
    await Promise.all(made.map((d) => d.close().catch(() => undefined)));
    // The gated pools' children only: createProcessPool shows no handle on the main pools' children.
    await reapAll(rec.spawned);
  }
});

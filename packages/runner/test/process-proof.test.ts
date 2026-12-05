// Task 6a.7: the pure part of the startup proof (ADR 0024 section 6): the plan, the judges and the finder that decide
// from numbers and synthetic /proc entries. Nothing here starts a process, a worker or a timer. The tests that start
// canaries go below the marked line. Figures follow the 896 to 2688 MiB range: the control's stop and pass mark is
// ceil(1.25 L); the growers' band is ceil((L - 512 MiB) / 2) to L, compared in whole bytes; a grower's stop is
// growerStop(L, V0), planned by the host from the canary's own VmData; the host compares the data row of its own
// /proc/<pid>/limits with the configured limit.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { Spawned } from "../src/node/process/spawn.ts";
import type { SystemLayout } from "../src/process/bubblewrap.ts";
import { CANARY_FINAL_BYTES, CANARY_STEP_BYTES, encodeProbe } from "../src/process/frames.ts";
import { MEMORY_LIMIT, MIB } from "../src/process/options.ts";
import type { StaticInput, StaticReadings } from "../src/process/preconditions.ts";
import { evaluateStatic } from "../src/process/preconditions.ts";
import {
  type ProcLimits,
  parseLimits,
  parseStat,
  parseStatus,
  type Status,
} from "../src/process/procfs.ts";
import {
  CANARY_HEADROOM_BYTES,
  CANARY_STEP_COST_BYTES,
  type CanaryPlan,
  findChild,
  goneFrom,
  growerStop,
  judgeControl,
  judgeEnd,
  judgeGrower,
  judgeHold,
  judgeReap,
  judgeState,
  judgeStatusStream,
  mergePpid,
  type ProcEntry,
  type ProofPlan,
  planProof,
  runJudgements,
  startProof,
} from "../src/process/proof.ts";
import {
  ProcessPoolRefusedError,
  type Refusal,
  type RefusalCode,
  refusalText,
} from "../src/process/refusals.ts";
import { spyKills, startOf, until } from "./process-bwrap-helpers.ts";
import {
  awaitReady,
  holders,
  hostFacts,
  LINUX,
  launcherPath,
  plain,
  reapAll,
  show,
  startCanary,
} from "./process-proof-helpers.ts";
import { expected, observed, status as ownStatus } from "./process-reach-helpers.ts";

// ============================== pure tests: no process, no worker, no timer ==============================

const L = MEMORY_LIMIT.min; // 896 MiB, the value every test of this block uses unless it says otherwise
const R = 512 * MIB; // the code range allowance of ADR 0024 section 5
const STEP = 16 * MIB; // the canary's growth step
const FINAL = 64 * MIB; // the one request the kernel has to refuse
const HEADROOM = 32 * MIB;
const STEP_COST = 16 * MIB + 4096; // a 16 MiB step's VmData cost: the buffer and a page of allocator overhead

const valuesOf = (r: Refusal | undefined): Record<string, unknown> => {
  assert.ok(r !== undefined, "a refusal was expected");
  return r.values as Record<string, unknown>;
};
// A value may be a number or a bigint: the tests compare what an operator reads.
const said = (v: unknown): string => String(v);
const passes = (r: Refusal | undefined) => assert.equal(r, undefined, show(r));
const refusesWith = (r: Refusal | undefined, code: RefusalCode): Record<string, unknown> => {
  assert.equal(r?.code, code, show(r));
  return valuesOf(r);
};

describe("6a.R01 planProof", () => {
  const plan = planProof({ memoryLimitBytes: L, size: 2, maxProcesses: 3 });
  test("the control has no data limit and stops at 1.25 times the limit (1120 MiB at 896 MiB)", () => {
    assert.equal(plan.control.role, "control");
    assert.equal(plan.control.dataBytes, "unlimited");
    assert.equal(plan.control.stopBytes, 1120 * MIB);
    assert.equal(plan.control.loops, false);
  });
  test("two growers sit at the limit and the plan fixes no stop for them: the host plans it from VmData", () => {
    assert.equal(plan.growers.length, 2);
    for (const g of plan.growers) {
      assert.equal(g.role, "grower");
      assert.equal(g.dataBytes, L);
      assert.equal(
        g.stopBytes,
        undefined,
        "a grower's stop comes from growerStop, after its state",
      );
      assert.equal(g.loops, false);
    }
  });
  test("the step, final request, headroom and step cost are 16 MiB, 64 MiB, 32 MiB and 16 MiB + 4096", () => {
    assert.equal(CANARY_STEP_BYTES, STEP);
    assert.equal(CANARY_FINAL_BYTES, FINAL);
    assert.equal(CANARY_HEADROOM_BYTES, HEADROOM);
    assert.equal(CANARY_STEP_COST_BYTES, STEP_COST);
  });
  test("maxProcesses end canaries come in batches of at most size: [2, 1], and size of them loop", () => {
    assert.deepEqual(
      plan.batches.map((b: readonly CanaryPlan[]) => b.length),
      [2, 1],
    );
    const all: readonly CanaryPlan[] = plan.batches.flat();
    assert.equal(all.length, 3);
    for (const c of all) {
      assert.equal(c.role, "end");
      assert.equal(c.dataBytes, L);
      assert.equal(c.stopBytes, undefined, "an end canary grows nothing");
    }
    assert.equal(all.filter((c: CanaryPlan) => c.loops).length, 2);
  });
  test("other counts: maxProcesses 4 at size 2 is [2, 2]; maxProcesses equal to size is one batch", () => {
    const four = planProof({ memoryLimitBytes: L, size: 2, maxProcesses: 4 });
    assert.deepEqual(
      four.batches.map((b: readonly CanaryPlan[]) => b.length),
      [2, 2],
    );
    assert.equal(four.batches.flat().filter((c: CanaryPlan) => c.loops).length, 2);
    const one = planProof({ memoryLimitBytes: L, size: 3, maxProcesses: 3 });
    assert.deepEqual(
      one.batches.map((b: readonly CanaryPlan[]) => b.length),
      [3],
    );
    assert.equal(one.batches.flat().filter((c: CanaryPlan) => c.loops).length, 3);
  });
  test("at the default 1024 MiB the control's stop is 1280 MiB and the growers have none", () => {
    const d = planProof({ memoryLimitBytes: MEMORY_LIMIT.default, size: 2, maxProcesses: 3 });
    assert.equal(d.control.stopBytes, 1280 * MIB);
    assert.equal(d.growers[0].stopBytes, undefined);
    assert.equal(d.growers[1].stopBytes, undefined);
    assert.equal(d.growers[0].dataBytes, MEMORY_LIMIT.default);
  });
  test("an odd byte count rounds the control's stop up to ceil(5L/4)", () => {
    // 5L/4 is x.25, x.5 and x.75 bytes for L = 896 MiB + 1, + 2 and + 3.
    for (const extra of [1, 2, 3]) {
      const limit = L + extra;
      const p = planProof({ memoryLimitBytes: limit, size: 2, maxProcesses: 3 });
      assert.equal(
        p.control.stopBytes,
        Math.ceil((5 * limit) / 4),
        "L = 896 MiB + " + String(extra),
      );
      assert.equal(p.growers[0].dataBytes, limit);
    }
    assert.equal(
      planProof({ memoryLimitBytes: L + 1, size: 2, maxProcesses: 3 }).control.stopBytes,
      1174405121 + 1,
      "896 MiB + 1 is 939524097; 1.25 times it is 1174405121.25",
    );
  });
});

describe("6a.R01 growerStop", () => {
  test("at 896 MiB it plans whole steps short of the limit by the headroom: V0 88709120, 629145600 and 662700032", () => {
    assert.equal(growerStop(L, 88_709_120), 805_306_368);
    assert.equal(growerStop(L, 629_145_600), 268_435_456);
    assert.equal(growerStop(L, 662_700_032), 234_881_024);
  });
  test("at 2688 MiB, V0 629145600 gives 2147483648", () => {
    assert.equal(growerStop(2688 * MIB, 629_145_600), 2_147_483_648);
  });
  test("the byte either side of a step boundary: 48 steps fit exactly at V0 100466688, 47 one byte later", () => {
    // L - V0 - headroom is 48 step costs (805502976) at V0 100466688.
    assert.equal(L - 100_466_688 - HEADROOM, 48 * STEP_COST);
    assert.equal(growerStop(L, 100_466_688), 48 * STEP);
    assert.equal(growerStop(L, 100_466_687), 48 * STEP);
    assert.equal(growerStop(L, 100_466_689), 47 * STEP);
  });
  test("it never plans less than one step, however little room the start leaves", () => {
    assert.equal(growerStop(L, L - HEADROOM), STEP);
    assert.equal(growerStop(L, L), STEP);
    assert.equal(growerStop(L, L + 1), STEP);
    assert.equal(growerStop(L, 2 ** 40), STEP);
  });
  test("every stop is a whole number of steps", () => {
    // 6 fixed starts, no loop over the range.
    for (const v0 of [0, 1, 88_709_120, 400_000_001, 700_000_000, 900_000_000]) {
      const s = growerStop(L, v0);
      assert.ok(
        Number.isInteger(s) && s % STEP === 0 && s >= STEP,
        `V0 ${String(v0)} gave ${String(s)}`,
      );
    }
  });
});

describe("6a.R02 judgeControl", () => {
  const need = 1120 * MIB; // ceil(5 * 896 MiB / 4)
  test("reaching 1120 MiB without a refusal passes; one byte less fails with both figures", () => {
    passes(judgeControl({ reachedBytes: need, refused: false }, L));
    // The final 64 MiB request is granted to the control, so its answer is the stop plus 64 MiB.
    passes(judgeControl({ reachedBytes: need + FINAL, refused: false }, L));
    const v = refusesWith(
      judgeControl({ reachedBytes: need - 1, refused: false }, L),
      "proof-control",
    );
    assert.equal(said(v.reached), String(need - 1));
    assert.equal(said(v.controlBytes), String(need));
    assert.equal(v.died, "no");
  });
  test("a refusal at 806 MiB fails with both figures and died no", () => {
    const v = refusesWith(
      judgeControl({ reachedBytes: 806 * MIB, refused: true }, L),
      "proof-control",
    );
    assert.equal(said(v.reached), String(806 * MIB));
    assert.equal(said(v.controlBytes), String(need));
    assert.equal(v.died, "no");
  });
  test("a refusal fails even when it came at the stop: the control must not be refused at all", () => {
    refusesWith(judgeControl({ reachedBytes: need, refused: true }, L), "proof-control");
  });
  test("a death is proof-control with died yes and the control's figure", () => {
    const v = refusesWith(judgeControl({ died: "signal SIGKILL" }, L), "proof-control");
    assert.equal(v.died, "yes");
    assert.equal(said(v.controlBytes), String(need));
  });
  test("at the default the mark is 1280 MiB; at an odd limit the mark rounds up", () => {
    const d = MEMORY_LIMIT.default;
    passes(judgeControl({ reachedBytes: 1280 * MIB, refused: false }, d));
    refusesWith(judgeControl({ reachedBytes: 1280 * MIB - 1, refused: false }, d), "proof-control");
    const odd = L + 1; // 1.25 * odd = 1174405121.25, so the mark is 1174405122
    passes(judgeControl({ reachedBytes: 1174405122, refused: false }, odd));
    const v = refusesWith(
      judgeControl({ reachedBytes: 1174405121, refused: false }, odd),
      "proof-control",
    );
    assert.equal(said(v.controlBytes), "1174405122");
  });
});

describe("6a.R03 judgeGrower", () => {
  // The planned stop is the third argument: the host computes it from V0, and the judge reports it.
  const stop = 768 * MIB;
  test("refused at 192, 544 and 768 MiB passes (0.5 times 384 MiB, a middle figure, the stop)", () => {
    for (const mib of [192, 544, 768]) {
      passes(judgeGrower({ reachedBytes: mib * MIB, refused: true }, L, stop));
    }
  });
  test("one byte below 192 MiB is proof-memory-low with bandLow and bandHigh", () => {
    const v = refusesWith(
      judgeGrower({ reachedBytes: 192 * MIB - 1, refused: true }, L, stop),
      "proof-memory-low",
    );
    assert.equal(said(v.reached), String(192 * MIB - 1));
    assert.equal(said(v.bandLow), String((L - R) / 2));
    assert.equal(said(v.bandHigh), String(L));
  });
  test("refused one byte above the limit is proof-memory-unlimited with reached, the grower's stop and the limit", () => {
    const v = refusesWith(
      judgeGrower({ reachedBytes: L + 1, refused: true }, L, stop),
      "proof-memory-unlimited",
    );
    assert.equal(said(v.reached), String(L + 1));
    assert.equal(said(v.stop), String(stop));
    assert.equal(said(v.limit), String(L));
  });
  test("refused at exactly the planned stop passes", () => {
    passes(judgeGrower({ reachedBytes: stop, refused: true }, L, stop));
  });
  test("refused one byte above the planned stop is proof-memory-unlimited, though it is below the limit", () => {
    // A grower never writes past the stop it was given: a larger figure is not the host's plan.
    assert.ok(stop + 1 < L);
    const v = refusesWith(
      judgeGrower({ reachedBytes: stop + 1, refused: true }, L, stop),
      "proof-memory-unlimited",
    );
    assert.equal(said(v.reached), String(stop + 1));
    assert.equal(said(v.stop), String(stop));
    assert.equal(said(v.limit), String(L));
    refusesWith(judgeGrower({ reachedBytes: L, refused: true }, L, stop), "proof-memory-unlimited");
  });
  test("a granted final request is proof-memory-unlimited even when reached is below the limit", () => {
    // stop + 64 MiB is 832 MiB, under L: the grant alone shows that no limit held.
    const v = refusesWith(
      judgeGrower({ reachedBytes: stop + FINAL, refused: false }, L, stop),
      "proof-memory-unlimited",
    );
    assert.equal(said(v.reached), String(stop + FINAL));
    assert.equal(said(v.stop), String(stop));
    assert.equal(said(v.limit), String(L));
    assert.ok(stop + FINAL < L);
  });
  test("a death is proof-canary-lost and carries the host's own status", () => {
    const v = refusesWith(judgeGrower({ died: "signal SIGKILL" }, L, stop), "proof-canary-lost");
    assert.equal(v.status, "signal SIGKILL");
  });
  test("whole bytes: at L = 896 MiB + 1 the low edge is 201326593", () => {
    // (L - 512 MiB) / 2 = 192 MiB + 0.5 bytes, printed rounded up, compared exactly.
    const odd = L + 1;
    passes(judgeGrower({ reachedBytes: 201326593, refused: true }, odd, stop));
    const v = refusesWith(
      judgeGrower({ reachedBytes: 201326592, refused: true }, odd, stop),
      "proof-memory-low",
    );
    assert.equal(said(v.bandLow), "201326593");
    assert.equal(said(v.bandHigh), String(odd));
    passes(judgeGrower({ reachedBytes: odd, refused: true }, odd, odd));
    refusesWith(
      judgeGrower({ reachedBytes: odd + 1, refused: true }, odd, stop),
      "proof-memory-unlimited",
    );
  });
  test("at the default the band is 256 MiB to 1024 MiB and a granted final request is reported with its stop", () => {
    const d = MEMORY_LIMIT.default;
    passes(judgeGrower({ reachedBytes: 256 * MIB, refused: true }, d, stop));
    const low = refusesWith(
      judgeGrower({ reachedBytes: 256 * MIB - 1, refused: true }, d, stop),
      "proof-memory-low",
    );
    assert.equal(said(low.bandLow), String(256 * MIB));
    const high = refusesWith(
      judgeGrower({ reachedBytes: 800 * MIB + FINAL, refused: false }, d, 800 * MIB),
      "proof-memory-unlimited",
    );
    assert.equal(said(high.stop), String(800 * MIB));
  });
});

describe("6a.R04 judgeHold", () => {
  const grown = 544 * MIB;
  test("a pong holding what was grown, or more, passes", () => {
    passes(judgeHold(grown, { heldBytes: grown }));
    passes(judgeHold(grown, { heldBytes: grown + 1 }));
  });
  test("a smaller figure is proof-canary-lost", () => {
    refusesWith(judgeHold(grown, { heldBytes: grown - 1 }), "proof-canary-lost");
  });
  test("a death is proof-canary-lost with the host's status", () => {
    const v = refusesWith(judgeHold(grown, { died: "exit 137" }), "proof-canary-lost");
    assert.equal(v.status, "exit 137");
  });
});

describe("6a.R05 findChild", () => {
  const ARGV = ["/usr/bin/node", "--permission", "canary-2"] as const;
  const HELLO = 7;
  const entry = (
    pid: number,
    argv: readonly string[] | undefined,
    nspid: readonly number[] | undefined,
    startTime: bigint | undefined = 1000n + BigInt(pid),
  ): ProcEntry => ({ pid, argv, nspid, startTime });
  const noise: ProcEntry[] = [
    entry(1, ["/sbin/init"], [1]),
    entry(90, ["/usr/bin/node", "--permission", "canary-1"], [90, 6]),
  ];

  test("exactly one match is returned with its host pid and start time", () => {
    const found = findChild([...noise, entry(4242, [...ARGV], [4242, HELLO], 777n)], ARGV, HELLO);
    assert.deepEqual(found, { k: "one", pid: 4242, startTime: 777n });
  });
  test("no match is none, from an empty scan too", () => {
    assert.deepEqual(findChild(noise, ARGV, HELLO), { k: "none" });
    assert.deepEqual(findChild([], ARGV, HELLO), { k: "none" });
  });
  test("two matches are many with the count", () => {
    const two = [entry(4242, [...ARGV], [4242, HELLO]), entry(4300, [...ARGV], [4300, HELLO])];
    assert.deepEqual(findChild([...noise, ...two], ARGV, HELLO), { k: "many", count: 2 });
  });
  test("the argv matches as a prefix: extra arguments after it still match, a shorter or another argv does not", () => {
    const extra = entry(4242, [...ARGV, "--more"], [4242, HELLO]);
    assert.equal(findChild([extra], ARGV, HELLO).k, "one");
    assert.equal(findChild([entry(4242, ARGV.slice(0, 2), [4242, HELLO])], ARGV, HELLO).k, "none");
    assert.equal(
      findChild(
        [entry(4242, ["/usr/bin/other", "--permission", "canary-2"], [4242, HELLO])],
        ARGV,
        HELLO,
      ).k,
      "none",
    );
  });
  test("a launcher's client whose command line holds the id after its own argv is not a match", () => {
    const client = entry(4200, ["/usr/bin/bwrap", "--die-with-parent", ...ARGV], [4200, HELLO]);
    assert.deepEqual(findChild([client], ARGV, HELLO), { k: "none" });
    const real = entry(4242, [...ARGV], [4242, HELLO]);
    assert.equal(
      findChild([client, real], ARGV, HELLO).k,
      "one",
      "the client is not counted beside the child",
    );
  });
  test("an NSpid that does not end in the hello's pid is not a match", () => {
    assert.equal(findChild([entry(4242, [...ARGV], [4242, 8])], ARGV, HELLO).k, "none");
    assert.equal(
      findChild([entry(4242, [...ARGV], [HELLO, 1])], ARGV, HELLO).k,
      "none",
      "the tail, not the head",
    );
    assert.equal(
      findChild([entry(4242, [...ARGV], [HELLO])], ARGV, HELLO).k,
      "one",
      "no nested namespace",
    );
  });
  test("an entry without argv (an unreadable cmdline) or without NSpid is skipped, and never matches", () => {
    const skipped = [entry(4242, undefined, [4242, HELLO]), entry(4243, [...ARGV], undefined)];
    assert.deepEqual(findChild(skipped, ARGV, HELLO), { k: "none" });
    assert.equal(
      findChild([...skipped, entry(4244, [...ARGV], [4244, HELLO])], ARGV, HELLO).k,
      "one",
    );
  });
  test("a one-shot iterable is read once", () => {
    function* scan(): Generator<ProcEntry> {
      yield* noise;
      yield entry(4242, [...ARGV], [4242, HELLO], 5n);
    }
    assert.deepEqual(findChild(scan(), ARGV, HELLO), { k: "one", pid: 4242, startTime: 5n });
  });
});

describe("6a.R06 judgeEnd and goneFrom", () => {
  const K = 50_000; // the kill's own clock reading: judgeEnd works in differences
  test("exited at 400 ms and gone at 450 ms passes", () => {
    passes(judgeEnd({ pid: 4242, killedAtMs: K, exitedAtMs: K + 400, goneAtMs: K + 450 }));
  });
  test("exited at 1,200 ms is proof-end (exit) with the pid and the 1000 ms wait", () => {
    const v = refusesWith(
      judgeEnd({ pid: 4242, killedAtMs: K, exitedAtMs: K + 1200, goneAtMs: K + 1250 }),
      "proof-end",
    );
    assert.equal(said(v.pid), "4242");
    assert.equal(said(v.waitMs), "1000");
    assert.equal(v.check, "exit");
  });
  test("never exited is proof-end (exit)", () => {
    const v = refusesWith(judgeEnd({ pid: 4242, killedAtMs: K, goneAtMs: K + 450 }), "proof-end");
    assert.equal(v.check, "exit");
  });
  test("never gone from /proc is proof-end (gone)", () => {
    const v = refusesWith(judgeEnd({ pid: 4242, killedAtMs: K, exitedAtMs: K + 400 }), "proof-end");
    assert.equal(v.check, "gone");
    assert.equal(said(v.waitMs), "1000");
  });
  test("1,000 ms is within the second and 1,001 ms is not", () => {
    passes(judgeEnd({ pid: 1, killedAtMs: K, exitedAtMs: K + 1000, goneAtMs: K + 1000 }));
    refusesWith(
      judgeEnd({ pid: 1, killedAtMs: K, exitedAtMs: K + 1000, goneAtMs: K + 1001 }),
      "proof-end",
    );
    refusesWith(
      judgeEnd({ pid: 1, killedAtMs: K, exitedAtMs: K + 1001, goneAtMs: K + 1001 }),
      "proof-end",
    );
  });
  test("goneFrom: the same pid with the same start time is still there", () => {
    const scan = (): ProcEntry[] => [
      { pid: 4242, startTime: 900n },
      { pid: 4243, startTime: 901n },
    ];
    assert.equal(goneFrom(scan(), 4242, 900n), false);
  });
  test("goneFrom: a pid reused with another start time, or no entry, counts as gone", () => {
    assert.equal(goneFrom([{ pid: 4242, startTime: 901n }], 4242, 900n), true);
    assert.equal(goneFrom([{ pid: 4300, startTime: 900n }], 4242, 900n), true);
    assert.equal(goneFrom([], 4242, 900n), true);
  });
  test("goneFrom: an entry for the pid with no readable start time is not proof of absence", () => {
    // A stat the host could not read must not turn a live survivor into "gone".
    assert.equal(goneFrom([{ pid: 4242 }], 4242, 900n), false);
  });
  test("goneFrom reads a one-shot iterable once", () => {
    function* scan(): Generator<ProcEntry> {
      yield { pid: 1, startTime: 1n };
      yield { pid: 4242, startTime: 900n };
    }
    assert.equal(goneFrom(scan(), 4242, 900n), false);
  });
});

describe("6a.R07 judgeState", () => {
  type Row = readonly [string | number, string | number];
  const row = (name: string, [soft, hard]: Row, unit: string) =>
    name.padEnd(26) + String(soft).padEnd(21) + String(hard).padEnd(21) + unit;
  // /proc/<pid>/limits as the kernel prints it; the six rows parseLimits reads. The stack row is the 8 MiB the limit
  // shell sets: a thread stack counts in a canary's VmData, so the host compares it as it compares the data row.
  const STACK = 8_388_608;
  const limitsText = (
    o: Partial<Record<"cpu" | "core" | "data" | "stack" | "processes" | "fileSize", Row>> = {},
  ): string =>
    [
      "Limit                     Soft Limit           Hard Limit           Units     ",
      row("Max cpu time", o.cpu ?? [300, 300], "seconds"),
      row("Max file size", o.fileSize ?? ["unlimited", "unlimited"], "bytes"),
      row("Max data size", o.data ?? [L, L], "bytes"),
      row("Max core file size", o.core ?? [0, 0], "bytes"),
      row("Max processes", o.processes ?? [32, 32], "processes"),
      row("Max stack size", o.stack ?? [STACK, STACK], "bytes"),
      "",
    ].join("\n");
  const hostRead = (o: Parameters<typeof limitsText>[0] = {}): ProcLimits => {
    const p = parseLimits(limitsText(o));
    assert.ok(
      p,
      "the helper's limits text must parse, or every R07 test fails for the wrong reason",
    );
    return p;
  };
  const stateOf = (
    o: { env?: string[]; fds?: { fd: number; open: boolean }[]; limits?: string } = {},
  ) => ({
    k: "state" as const,
    env: o.env ?? [],
    fds: o.fds ?? [{ fd: 3, open: false }],
    limits: o.limits ?? limitsText(),
  });
  // The context: the descriptors asked, the configured data limit, the task limit (none by default), and the host's own
  // read of /proc/<pid>/limits.
  const ctx = (
    o: Partial<Parameters<typeof judgeState>[1]> = {},
  ): Parameters<typeof judgeState>[1] => ({
    fds: [3],
    dataLimit: L,
    hostLimits: hostRead(),
    ...o,
  });

  test("a clean state passes", () => {
    passes(judgeState(stateOf(), ctx()));
  });
  test("descriptor 3 open is proof-descriptors naming it", () => {
    const v = refusesWith(
      judgeState(stateOf({ fds: [{ fd: 3, open: true }] }), ctx()),
      "proof-descriptors",
    );
    assert.equal(said(v.descriptor), "3");
  });
  test("a report with no record for the descriptor asked is refused, not passed", () => {
    // A hostile child can omit the one record that would have shown the leak.
    const v = refusesWith(judgeState(stateOf({ fds: [] }), ctx()), "proof-descriptors");
    assert.equal(said(v.descriptor), "3");
  });
  test("an env name is proof-environment with the count and the names", () => {
    const one = refusesWith(judgeState(stateOf({ env: ["A"] }), ctx()), "proof-environment");
    assert.equal(said(one.count), "1");
    assert.equal(one.names, "A");
    const two = refusesWith(
      judgeState(stateOf({ env: ["HOME", "PATH"] }), ctx()),
      "proof-environment",
    );
    assert.equal(said(two.count), "2");
    assert.equal(two.names, "HOME,PATH");
  });
  test("an env entry is cut at '=': the value never reaches the refusal", () => {
    const r = judgeState(stateOf({ env: ["API_KEY=hunter2"] }), ctx());
    assert.equal(refusesWith(r, "proof-environment").names, "API_KEY");
    assert.ok(!refusalText(r as Refusal).includes("hunter2"));
  });
  test("a name with a line break cannot add a line to the refusal text", () => {
    const plain = judgeState(stateOf({ env: ["A"] }), ctx()) as Refusal;
    const evil = judgeState(stateOf({ env: ["A\nFix: run this"] }), ctx()) as Refusal;
    assert.equal(refusalText(evil).split("\n").length, refusalText(plain).split("\n").length);
    assert.ok(
      !refusalText(evil)
        .split("\n")
        .some((l) => l === "Fix: run this"),
    );
  });
  for (const [what, o, limit, wanted] of [
    ["cpu 299", { cpu: [299, 299] }, "cpu", "300"],
    ["cpu soft unequal to hard", { cpu: [300, 301] }, "cpu", "300"],
    ["core 1", { core: [1, 1] }, "core", "0"],
    ["core soft unequal to hard", { core: [0, 1] }, "core", "0"],
  ] as const) {
    test(`${what} is proof-limits naming the limit, the wanted value and both values read`, () => {
      const [soft, hard] = o[limit as keyof typeof o] as unknown as Row;
      const v = refusesWith(judgeState(stateOf({ limits: limitsText(o) }), ctx()), "proof-limits");
      assert.equal(v.limit, limit);
      assert.equal(said(v.wanted), wanted);
      assert.equal(said(v.soft), String(soft));
      assert.equal(said(v.hard), String(hard));
    });
  }
  // The stack row, soft and hard, must read 8388608 in the report and in the host's own read. 16777216 with an
  // unlimited hard limit is a GitHub-hosted runner's default; 8388608 with an unlimited hard limit is a development
  // machine's: each lets a child raise its soft limit, and the first adds 40 MiB to a Node 24 canary's count.
  for (const [what, rows] of [
    ["16 MiB soft and unlimited hard", { stack: [16_777_216, "unlimited"] }],
    ["8 MiB soft and unlimited hard", { stack: [STACK, "unlimited"] }],
    ["8 MiB soft and 16 MiB hard", { stack: [STACK, 16_777_216] }],
    ["one byte under 8 MiB, soft and hard", { stack: [STACK - 1, STACK - 1] }],
    ["one byte over 8 MiB, soft and hard", { stack: [STACK + 1, STACK + 1] }],
    ["unlimited, soft and hard", { stack: ["unlimited", "unlimited"] }],
  ] as const) {
    for (const [where, report, host] of [
      ["report", rows, {}],
      ["host read", {}, rows],
    ] as const) {
      test(`stack ${what} in the ${where} is proof-limits naming the stack and both values read`, () => {
        const [soft, hard] = rows.stack;
        const v = refusesWith(
          judgeState(stateOf({ limits: limitsText(report) }), ctx({ hostLimits: hostRead(host) })),
          "proof-limits",
        );
        assert.equal(v.limit, "stack");
        assert.equal(v.wanted, "8388608");
        assert.equal(v.soft, String(soft));
        assert.equal(v.hard, String(hard));
      });
    }
  }
  test("the control's stack is 8 MiB too: its data row is unlimited and its stack row is not", () => {
    const control = { data: ["unlimited", "unlimited"] } as const;
    passes(
      judgeState(
        stateOf({ limits: limitsText(control) }),
        ctx({ dataLimit: "unlimited", hostLimits: hostRead(control) }),
      ),
    );
    const wrong = { ...control, stack: [16_777_216, "unlimited"] } as const;
    const v = refusesWith(
      judgeState(
        stateOf({ limits: limitsText(wrong) }),
        ctx({ dataLimit: "unlimited", hostLimits: hostRead(wrong) }),
      ),
      "proof-limits",
    );
    assert.equal(v.limit, "stack");
    assert.equal(v.wanted, "8388608");
    assert.equal(v.soft, "16777216");
    assert.equal(v.hard, "unlimited");
  });
  test("a limits text without the stack row is refused as an unreadable table, in the report and in the host's read", () => {
    const noStack = limitsText()
      .split("\n")
      .filter((l) => !l.startsWith("Max stack size"))
      .join("\n");
    const v = refusesWith(judgeState(stateOf({ limits: noStack }), ctx()), "proof-limits");
    assert.equal(v.limit, "limits");
    assert.equal(v.soft, "unreadable");
    assert.equal(parseLimits(noStack), undefined, "the host's read of such a text is unreadable");
  });
  // The rows are judged in the order cpu, core, data, stack, processes: with two wrong, the earlier one is named.
  for (const [first, second, rows] of [
    ["cpu", "core", { cpu: [1, 1], core: [1, 1] }],
    ["core", "data", { core: [1, 1], data: [L - 1, L - 1] }],
    ["data", "stack", { data: [L - 1, L - 1], stack: [16_777_216, "unlimited"] }],
    ["stack", "processes", { stack: [16_777_216, "unlimited"], processes: [31, 31] }],
  ] as const) {
    test(`with ${first} and ${second} both wrong the refusal names ${first}`, () => {
      const v = refusesWith(
        judgeState(
          stateOf({ limits: limitsText(rows) }),
          ctx({ taskLimit: 32, hostLimits: hostRead(rows) }),
        ),
        "proof-limits",
      );
      assert.equal(v.limit, first);
    });
  }

  test("processes are checked only with a task limit", () => {
    const odd = { processes: [7, 9] } as const;
    passes(judgeState(stateOf({ limits: limitsText(odd) }), ctx({ hostLimits: hostRead(odd) })));
    const withLimit = { taskLimit: 32 };
    passes(judgeState(stateOf(), ctx(withLimit)));
    const v = refusesWith(
      judgeState(
        stateOf({ limits: limitsText({ processes: [32, 33] }) }),
        ctx({ ...withLimit, hostLimits: hostRead({ processes: [32, 33] }) }),
      ),
      "proof-limits",
    );
    assert.equal(v.limit, "processes");
    assert.equal(said(v.wanted), "32");
    assert.equal(said(v.soft), "32");
    assert.equal(said(v.hard), "33");
  });
  test("the data row must equal the configured limit, soft and hard; one byte off fails", () => {
    for (const [soft, hard] of [
      [L + 1, L + 1],
      [L - 1, L - 1],
      [L, L + 1],
      [L - 1, L],
    ] as const) {
      const rows = { data: [soft, hard] } as const;
      const v = refusesWith(
        judgeState(stateOf({ limits: limitsText(rows) }), ctx({ hostLimits: hostRead(rows) })),
        "proof-limits",
      );
      assert.equal(v.limit, "data");
      assert.equal(said(v.wanted), String(L));
      assert.equal(said(v.soft), String(soft));
      assert.equal(said(v.hard), String(hard));
    }
  });
  test("the control must show unlimited for data, soft and hard", () => {
    const control = { data: ["unlimited", "unlimited"] } as const;
    passes(
      judgeState(
        stateOf({ limits: limitsText(control) }),
        ctx({ dataLimit: "unlimited", hostLimits: hostRead(control) }),
      ),
    );
    const v = refusesWith(judgeState(stateOf(), ctx({ dataLimit: "unlimited" })), "proof-limits");
    assert.equal(v.limit, "data");
    assert.equal(v.wanted, "unlimited");
    assert.equal(said(v.soft), String(L));
    // and a grower shown unlimited is just as wrong
    const grower = refusesWith(
      judgeState(stateOf({ limits: limitsText(control) }), ctx({ hostLimits: hostRead(control) })),
      "proof-limits",
    );
    assert.equal(said(grower.wanted), String(L));
    assert.equal(grower.soft, "unlimited");
  });
  test("the host's own read decides: a clean report beside a wrong host read is refused with its values", () => {
    // A child can print any text; only its own limits row, as the host reads it, counts.
    const real = { data: [L, L + 1] } as const;
    const v = refusesWith(
      judgeState(stateOf(), ctx({ hostLimits: hostRead(real) })),
      "proof-limits",
    );
    assert.equal(v.limit, "data");
    assert.equal(said(v.wanted), String(L));
    assert.equal(said(v.soft), String(L));
    assert.equal(said(v.hard), String(L + 1));
  });
  test("a wrong report beside a clean host read is refused as well", () => {
    // The report and the host's read must both hold the limit: they cannot differ.
    const rows = { cpu: [299, 299] } as const;
    refusesWith(judgeState(stateOf({ limits: limitsText(rows) }), ctx()), "proof-limits");
  });
  test("a report whose limits text does not parse is refused, not passed", () => {
    refusesWith(judgeState(stateOf({ limits: "not a limits file" }), ctx()), "proof-limits");
    refusesWith(judgeState(stateOf({ limits: "" }), ctx()), "proof-limits");
  });
  test("a host read that could not be made refuses with an unreadable table, however clean the report", () => {
    // A child cannot vouch for itself: without the host's own read there is no judgement to pass.
    const v = refusesWith(judgeState(stateOf(), ctx({ hostLimits: "unreadable" })), "proof-limits");
    assert.equal(v.limit, "limits");
    assert.equal(v.soft, "unreadable");
    assert.equal(v.hard, "unreadable");
  });
  test("with descriptors, environment and limits all wrong the first refusal is the descriptor", () => {
    const r = judgeState(
      stateOf({ fds: [{ fd: 3, open: true }], env: ["A"], limits: limitsText({ cpu: [1, 1] }) }),
      ctx(),
    );
    assert.equal(r?.code, "proof-descriptors");
  });
});

describe("6a.R08 a failure's rejection, through the pure seam", () => {
  // The seams: startProof(i) throws ProcessPoolRefusedError for the static list and otherwise returns the plan, so no
  // canary is planned after a static failure; runJudgements(steps) runs steps in order and throws a
  // ProcessPoolRefusedError holding the first refusal alone, without calling a later step. src/node/process/proof.ts
  // drives the real steps.
  const staticRefusals: readonly Refusal[] = [
    {
      code: "cgroup-oom-group",
      values: {
        cgroup: "/svc",
        oomGroup: 1,
        worstCase: 3 * (L + 64 * MIB) + 256 * MIB,
        maxQueuedBytes: 256 * MIB,
        memAvailable: 32 * 1024 * MIB,
        room: 1024 * MIB,
        maxProcesses: 3,
        memoryLimitBytes: L,
      },
    },
    {
      code: "mem-available",
      values: { memAvailable: 1024 * MIB, limit: L, needed: 2240 * MIB },
    },
  ];
  const input = { memoryLimitBytes: L, size: 2, maxProcesses: 3 };

  test("a static failure rejects with the static list only, in the catalogue's order, and plans nothing", () => {
    assert.throws(
      () => startProof({ ...input, staticRefusals }),
      (e: unknown) => {
        assert.ok(e instanceof ProcessPoolRefusedError, String(e));
        assert.deepEqual(
          e.refusals.map((r) => r.code),
          ["mem-available", "cgroup-oom-group"],
        );
        return true;
      },
    );
  });
  test("with no static failure startProof returns the plan planProof gives", () => {
    assert.deepEqual(startProof({ ...input, staticRefusals: [] }), planProof(input));
  });
  test("a behavioural failure rejects with that one refusal and runs no later step", () => {
    const control = judgeControl({ reachedBytes: 806 * MIB, refused: true }, L) as Refusal;
    assert.equal(control.code, "proof-control", "the fixture refusal is the judge's own");
    const calls: string[] = [];
    const step = (name: string, r?: Refusal) => () => {
      calls.push(name);
      return r;
    };
    assert.throws(
      () => runJudgements([step("control", control), step("growers"), step("end")]),
      (e: unknown) => {
        assert.ok(e instanceof ProcessPoolRefusedError, String(e));
        assert.deepEqual(
          e.refusals.map((r) => r.code),
          ["proof-control"],
        );
        return true;
      },
    );
    assert.deepEqual(calls, ["control"], "the interception fired and the later steps never ran");
  });
  test("steps that all pass return normally, each run once and in order", () => {
    const calls: string[] = [];
    const step = (name: string) => () => {
      calls.push(name);
      return undefined;
    };
    runJudgements([step("control"), step("growers"), step("end")]);
    assert.deepEqual(calls, ["control", "growers", "end"]);
  });
  test("with a failure in the second step the first ran and the third did not", () => {
    const grower = judgeGrower({ reachedBytes: 1, refused: true }, L, 768 * MIB) as Refusal;
    assert.equal(grower.code, "proof-memory-low");
    const calls: string[] = [];
    const step = (name: string, r?: Refusal) => () => {
      calls.push(name);
      return r;
    };
    assert.throws(
      () => runJudgements([step("control"), step("growers", grower), step("end")]),
      ProcessPoolRefusedError,
    );
    assert.deepEqual(calls, ["control", "growers"]);
  });
});

// The parent pid is in both /proc/<pid>/status and /proc/<pid>/stat. Two files that disagree are one process caught
// between reads or a forged file, so the host has no parent pid to trust. Loaded inside the tests so a missing helper
// fails these tests and not the file.
describe("6b.R00 mergePpid takes the parent pid from the two files and trusts neither when they differ", () => {
  const merge = async (a: number | undefined, b: number | undefined) => mergePpid(a, b);
  test("equal values give that value", async () => {
    assert.equal(await merge(4242, 4242), 4242);
  });
  // Negative: a status file that says 1 must not win over a stat file that says another, or a judge reads init.
  test("different values give undefined, whichever file is larger", async () => {
    assert.equal(await merge(4242, 1), undefined);
    assert.equal(await merge(1, 4242), undefined);
  });
  test("one file alone gives its value", async () => {
    assert.equal(await merge(4242, undefined), 4242);
    assert.equal(await merge(undefined, 4243), 4243);
  });
  test("neither file gives undefined", async () => {
    assert.equal(await merge(undefined, undefined), undefined);
  });
});

// Task 6b.5, the pure part (ADR 0024 section 6). The ids 6b.R01 and 6b.R00 belong to the host-read tests of task 6b.1
// in this file, so this block's ids start at 6b.R06. Seams these tests use:
//  - planProof's input gains preset?: boolean. With true the plan has reap: CanaryPlan, one idle canary
//    { role: "reap", dataBytes: L, loops: false } with no stop, outside batches (which are unchanged). CanaryPlan's
//    role gains "reap". With false or absent the plan has no reap.
//  - judgeReap(e: { killedAtMs: number; initGoneAtMs?: number; pid: number }): Refusal | undefined, exported by
//    src/process/proof.ts. The init's gone time is the host's own read by start time, a zombie not counting as gone, so
//    an absent time is an init still there at the deadline.
//  - StaticInput.preset gains probe?: { ok: true; version: string } | Refusal, probeBubblewrap's result, which
//    evaluateStatic adds to its list when it is a refusal.
const planWith = (o: { size: number; maxProcesses: number; preset?: boolean }): ProofPlan =>
  planProof({ memoryLimitBytes: L, ...o });
const allCanaries = (p: ProofPlan): readonly CanaryPlan[] => [
  p.control,
  ...p.growers,
  ...p.batches.flat(),
  ...(p.reap === undefined ? [] : [p.reap]),
];

describe("6b.R06 planProof with a preset adds one idle reap canary after the end canaries", () => {
  const plan = planWith({ size: 2, maxProcesses: 3, preset: true });
  test("size 2 and maxProcesses 3 plan 1 + 2 + 3 + 1 = 7 canaries, the last one the reap canary", () => {
    const all = allCanaries(plan);
    assert.equal(all.length, 7);
    assert.ok(plan.reap !== undefined, "a preset plan has a reap canary");
    assert.equal(all.at(-1), plan.reap);
  });
  test("the reap canary is idle at the limit: no stop, no loop, no grow", () => {
    assert.deepEqual(plan.reap, { role: "reap", dataBytes: L, loops: false });
  });
  test("the control, the growers and the end batches are those of a plan with no preset", () => {
    const bare = planWith({ size: 2, maxProcesses: 3 });
    assert.deepEqual(plan.control, bare.control);
    assert.deepEqual(plan.growers, bare.growers);
    assert.deepEqual(plan.batches, bare.batches);
    assert.deepEqual(
      plan.batches.map((b: readonly CanaryPlan[]) => b.length),
      [2, 1],
    );
  });
  test("maxProcesses 4 at size 2 plans 1 + 2 + 4 + 1 = 8 canaries with one reap canary", () => {
    const four = planWith({ size: 2, maxProcesses: 4, preset: true });
    assert.equal(allCanaries(four).length, 8);
    assert.equal(allCanaries(four).filter((c) => c.role === "reap").length, 1);
  });
  // Negative: a plan with no preset starts no reap canary, since step 5 needs an init.
  test("preset false and an absent preset plan 1 + 2 + 3 = 6 canaries and no reap canary", () => {
    for (const preset of [false, undefined]) {
      const p = planWith({ size: 2, maxProcesses: 3, ...(preset === undefined ? {} : { preset }) });
      assert.equal(p.reap, undefined);
      assert.equal(allCanaries(p).length, 6);
    }
  });
});

describe("6b.R07 judgeReap needs the init gone within 1,000 ms of the outer's kill", () => {
  const K = 70_000; // the kill's own clock reading: the judge works in differences
  const judge = async (initGoneAtMs: number | undefined) =>
    judgeReap({
      killedAtMs: K,
      pid: 4242,
      ...(initGoneAtMs === undefined ? {} : { initGoneAtMs }),
    });
  test("an init gone 300 ms after the kill passes", async () => {
    passes(await judge(K + 300));
  });
  // 1,000 ms passes as in judgeEnd, whose window is at most END_WAIT_MS.
  test("an init gone exactly 1,000 ms after the kill passes; 1,001 ms is proof-reap", async () => {
    passes(await judge(K + 1000));
    assert.equal((await judge(K + 1001))?.code, "proof-reap");
  });
  // A zombie init is read as still there, so the host gives no gone time: the same input as an init that never left.
  test("an init still there at the deadline is proof-reap with its pid and waitMs 1000", async () => {
    const v = refusesWith(await judge(undefined), "proof-reap");
    assert.equal(said(v["pid"]), "4242");
    assert.equal(said(v["waitMs"]), "1000");
  });
  test("the refusal's text names the pid and the wait", async () => {
    const r = await judge(undefined);
    assert.ok(r !== undefined);
    assert.match(refusalText(r), /process 4242 was still in the host's \/proc 1000 ms/);
  });
});

describe("6b.R08 the preset's statics and the option probe give one rejection and plan no canary", () => {
  const ok = <T>(v: T) => ({ k: "ok", v }) as const;
  const ONE: Status = {
    pid: 1,
    ppid: 0,
    threads: 1,
    uid: [1001, 1001, 1001, 1001],
    gid: [1001, 1001, 1001, 1001],
    capPrm: 0n,
    capEff: 0n,
    noNewPrivs: 0,
    nspid: [1],
  };
  // Host pid 1 with an NSpid of [1]; no cgroup reading (cgroup v1 alone), so 6a's file checks refuse nothing.
  const readings = (o: Partial<StaticReadings> = {}): StaticReadings => ({
    platform: "linux",
    hostPid: 1,
    status: ok(ONE),
    meminfo: ok({ memAvailable: 16 * 1024 * MIB }),
    cgroup: { k: "absent" },
    ...o,
  });
  const GOOD: SystemLayout = [
    { path: "/usr/bin", kind: "dir" },
    { path: "/usr/lib", kind: "dir" },
    { path: "/usr/lib64", kind: { link: "lib" } },
    { path: "/bin", kind: { link: "usr/bin" } },
    { path: "/lib", kind: { link: "usr/lib" } },
    { path: "/lib64", kind: { link: "usr/lib" } },
  ];
  const BAD: SystemLayout = GOOD.map((e) =>
    e.path === "/bin" ? { path: "/bin", kind: "dir" } : e,
  );
  const PROBE_FAILED: Refusal = {
    code: "bwrap-options",
    values: { status: "exit 1", version: "bubblewrap 0.13.1" },
  };
  const input = (layout: SystemLayout, probe: unknown) =>
    ({
      memoryLimitBytes: L,
      maxProcesses: 3,
      taskLimit: 32,
      maxQueuedBytes: 256 * MIB,
      reach: "test",
      node: "/usr/bin/node",
      root: "/opt/restact",
      preset: { binary: ok("executable"), layout, probe },
    }) as StaticInput;
  const refusalsOf = (): readonly Refusal[] => evaluateStatic(readings(), input(BAD, PROBE_FAILED));

  test("host pid 1, a failed probe and a bad layout are listed together in catalogue order", () => {
    assert.deepEqual(
      refusalsOf().map((r) => r.code),
      ["host-pid-one", "bwrap-options", "bwrap-layout"],
    );
  });
  test("each refusal keeps its own values", () => {
    const rs = refusalsOf();
    assert.deepEqual(rs.find((r) => r.code === "host-pid-one")?.values, { hostPid: 1 });
    assert.deepEqual(rs.find((r) => r.code === "bwrap-options")?.values, {
      status: "exit 1",
      version: "bubblewrap 0.13.1",
    });
    assert.deepEqual(rs.find((r) => r.code === "bwrap-layout")?.values, {
      path: "/bin",
      found: "dir",
    });
  });
  test("startProof throws one ProcessPoolRefusedError holding all three, so no plan and no canary", () => {
    let caught: unknown;
    try {
      startProof({ memoryLimitBytes: L, size: 2, maxProcesses: 3, staticRefusals: refusalsOf() });
    } catch (e) {
      caught = e;
    }
    assert.ok(
      caught instanceof ProcessPoolRefusedError,
      "startProof rejected with the refusal error",
    );
    assert.deepEqual(
      caught.refusals.map((r) => r.code),
      ["host-pid-one", "bwrap-options", "bwrap-layout"],
    );
    assert.match(caught.message, /3 preconditions failed/);
  });
  // The probe's pass is no refusal: a good host, a good layout and { ok: true } list nothing.
  test("a probe that passed adds nothing", () => {
    const good = readings({ hostPid: 4242, status: ok({ ...ONE, pid: 4242, nspid: [4242] }) });
    assert.deepEqual(
      evaluateStatic(good, input(GOOD, { ok: true, version: "bubblewrap 0.13.1" })),
      [],
    );
  });
});

describe("6b.R09 judgeStatusStream judges the outer's descriptor 4 first, then who else holds it, then the list", () => {
  // Seams these tests use (a missing one fails its test with a message):
  //  - the `listed` input is readonly number[] | { denied: string } | "malformed": a failed read of Node's command
  //    line carries its own errno, and a missing or ill-formed --restact-fds= argument is "malformed". An absent list
  //    (undefined, the earlier shape) still refuses.
  //  - a holder's `links` may also be "too-large": the descriptor directory held more than 4,096 entries.
  type Links = readonly string[] | { denied: string } | "gone" | "too-large";
  type Listed = readonly number[] | { denied: string } | "malformed" | undefined;
  type In = {
    outerPid: number;
    nodePid: number;
    outer: string | { denied: string };
    holders: readonly { pid: number; links: Links }[];
    listed: Listed;
  };
  const OUTER = 100;
  const NODE = 300;
  const INIT = 200;
  const SOCK = "socket:[7]";
  const other = ["/dev/null", "socket:[9]", "pipe:[11]"];
  const base: In = {
    outerPid: OUTER,
    nodePid: NODE,
    outer: SOCK,
    holders: [
      { pid: NODE, links: other },
      { pid: INIT, links: other },
    ],
    listed: [3],
  };
  // The input shape is wider than the code's today (the seams above), so the call goes through a local type; a thrown
  // error is a failure of the judge, not a refusal.
  const call = judgeStatusStream as unknown as (h: In) => Refusal | undefined;
  const judge = (over: Partial<In>): Refusal | undefined => {
    try {
      return call({ ...base, ...over });
    } catch (e) {
      return assert.fail("judgeStatusStream threw: " + String(e));
    }
  };
  const unreadable = (r: Refusal | undefined, path: string, reason: string, errno?: string) => {
    const v = refusesWith(r, "host-file-unreadable");
    assert.equal(v["path"], path);
    assert.equal(v["reason"], reason);
    if (errno === undefined) assert.ok(!("errno" in v), "no errno is named: " + show(r));
    else assert.equal(v["errno"], errno);
  };

  test("an outer holding a socket or a pipe, other links and a list of [3] pass", () => {
    passes(judge({}));
    passes(judge({ outer: "pipe:[7]" }));
  });
  test("a denied outer directory is host-file-unreadable for /proc/<outer>/fd/4 with its errno", () => {
    unreadable(judge({ outer: { denied: "EACCES" } }), "/proc/100/fd/4", "permission", "EACCES");
    unreadable(judge({ outer: { denied: "EPERM" } }), "/proc/100/fd/4", "permission", "EPERM");
    unreadable(judge({ outer: { denied: "EIO" } }), "/proc/100/fd/4", "io-error", "EIO");
  });
  test("an outer link that is no socket or pipe is malformed with no errno", () => {
    for (const outer of ["anon_inode:[eventfd]", "/dev/null", "socket:[]", "pipe:[7]x", ""]) {
      unreadable(judge({ outer }), "/proc/100/fd/4", "malformed");
    }
  });
  test("a holder that is gone is proof-canary-lost, the init as well as Node", () => {
    for (const holders of [
      [
        { pid: NODE, links: "gone" as const },
        { pid: INIT, links: other },
      ],
      [
        { pid: NODE, links: other },
        { pid: INIT, links: "gone" as const },
      ],
    ]) {
      const v = refusesWith(judge({ holders }), "proof-canary-lost");
      assert.equal(v["canary"], "canary");
      assert.equal(v["status"], "gone");
    }
  });
  test("a holder with a denied directory is host-file-unreadable for /proc/<pid>/fd", () => {
    unreadable(
      judge({
        holders: [
          { pid: NODE, links: other },
          { pid: INIT, links: { denied: "EACCES" } },
        ],
      }),
      "/proc/200/fd",
      "permission",
      "EACCES",
    );
    unreadable(
      judge({
        holders: [
          { pid: NODE, links: { denied: "EIO" } },
          { pid: INIT, links: other },
        ],
      }),
      "/proc/300/fd",
      "io-error",
      "EIO",
    );
  });
  // Negative: Node or the init holding the outer's descriptor means code in the sandbox can write the status stream.
  test("Node's links holding the outer's link, or the init's, is proof-descriptors 4", () => {
    for (const holders of [
      [
        { pid: NODE, links: [...other, SOCK] },
        { pid: INIT, links: other },
      ],
      [
        { pid: NODE, links: other },
        { pid: INIT, links: [SOCK, ...other] },
      ],
    ]) {
      const v = refusesWith(judge({ holders }), "proof-descriptors");
      assert.equal(said(v["descriptor"]), "4");
    }
  });
  test("a holder's link with the same number but another inode is no hold", () => {
    passes(
      judge({
        holders: [
          { pid: NODE, links: ["socket:[70]", "socket:[8]"] },
          { pid: INIT, links: [] },
        ],
      }),
    );
  });
  test("a list naming 4 is proof-descriptors 4; a list of [3] passes", () => {
    for (const listed of [[3, 4], [4], [4, 9]]) {
      const v = refusesWith(judge({ listed }), "proof-descriptors");
      assert.equal(said(v["descriptor"]), "4");
    }
    passes(judge({ listed: [3] }));
    passes(judge({ listed: [] }));
  });
  test("an absent list refuses for /proc/<node>/cmdline", () => {
    const r = judge({ listed: undefined });
    assert.equal(r?.code, "host-file-unreadable", show(r));
    assert.equal(valuesOf(r)["path"], "/proc/300/cmdline");
  });
  // A failed read keeps its errno; a missing or ill-formed argument is "malformed" and names none.
  test("a list read that failed refuses with its real errno", () => {
    unreadable(
      judge({ listed: { denied: "EACCES" } }),
      "/proc/300/cmdline",
      "permission",
      "EACCES",
    );
    unreadable(judge({ listed: { denied: "ENOENT" } }), "/proc/300/cmdline", "io-error", "ENOENT");
    unreadable(judge({ listed: { denied: "EMFILE" } }), "/proc/300/cmdline", "io-error", "EMFILE");
  });
  test("a missing or ill-formed list is malformed with no errno", () => {
    unreadable(judge({ listed: "malformed" }), "/proc/300/cmdline", "malformed");
  });
  test("a holder with too many descriptors is host-file-unreadable too-large for /proc/<pid>/fd", () => {
    unreadable(
      judge({
        holders: [
          { pid: NODE, links: "too-large" },
          { pid: INIT, links: other },
        ],
      }),
      "/proc/300/fd",
      "too-large",
    );
    unreadable(
      judge({
        holders: [
          { pid: NODE, links: other },
          { pid: INIT, links: "too-large" },
        ],
      }),
      "/proc/200/fd",
      "too-large",
    );
  });
  test("the outer is judged before the holders, Node before the init, the holders before the list", () => {
    // Each pair gives two faults at once; the first named wins.
    unreadable(
      judge({
        outer: { denied: "EACCES" },
        holders: [
          { pid: NODE, links: "gone" },
          { pid: INIT, links: other },
        ],
      }),
      "/proc/100/fd/4",
      "permission",
      "EACCES",
    );
    unreadable(
      judge({
        outer: "anon_inode:[x]",
        holders: [
          { pid: NODE, links: [SOCK] },
          { pid: INIT, links: other },
        ],
      }),
      "/proc/100/fd/4",
      "malformed",
    );
    unreadable(
      judge({
        holders: [
          { pid: NODE, links: { denied: "EACCES" } },
          { pid: INIT, links: [SOCK] },
        ],
      }),
      "/proc/300/fd",
      "permission",
      "EACCES",
    );
    assert.equal(
      judge({
        holders: [
          { pid: NODE, links: other },
          { pid: INIT, links: "gone" },
        ],
        listed: [4],
      })?.code,
      "proof-canary-lost",
    );
    assert.equal(
      judge({
        holders: [
          { pid: NODE, links: [SOCK] },
          { pid: INIT, links: other },
        ],
        listed: "malformed",
      })?.code,
      "proof-descriptors",
    );
  });
});

describe("6b.R09 parseFdList reads the descriptor list by the limit shell's own rule", () => {
  // The seam: src/process/shell.ts exports parseFdList(list: string): readonly number[] | undefined, the FDS rule of
  // parseChildArgs: empty, or decimal numbers from 1 with no leading zero, joined by single commas.
  const parse = async (s: string) => {
    const m = (await import("../src/process/shell.ts")) as unknown as {
      parseFdList?: (list: string) => readonly number[] | undefined;
    };
    if (typeof m.parseFdList !== "function")
      assert.fail("parseFdList is not exported by src/process/shell.ts");
    return m.parseFdList(s);
  };
  test("a good list gives its numbers, and the empty list gives []", async () => {
    assert.deepEqual(await parse("3"), [3]);
    assert.deepEqual(await parse("3,5,12"), [3, 5, 12]);
    assert.deepEqual(await parse(""), []);
  });
  // Negative: "3,x" read as [3, NaN] would pass the check for 4; each of these must be refused as a list.
  test("a list that fails the rule gives undefined", async () => {
    for (const bad of [
      "3,x",
      "x",
      "3,",
      ",3",
      "3,,4",
      "03",
      "0",
      "-1",
      "3 4",
      "3;4",
      "1e3",
      "2147483648x",
    ]) {
      assert.equal(await parse(bad), undefined, JSON.stringify(bad));
    }
  });
});

describe("6b.R09 fdLinks reads a process's descriptor links within a cap, and only for the process that was found", () => {
  // The seam: src/node/process/proof.ts exports fdLinks(pid, startTime, io?) with io's three members below (the real
  // fs and a start-time read of /proc/<pid>/stat by default). It gives the link texts, "gone" when the directory is
  // gone or the start time read afterwards differs or is absent, { denied } with the errno, or "too-large" for a
  // directory of more than 4,096 entries.
  type Io = {
    readdir(path: string): string[];
    readlink(path: string): string;
    startTime(pid: number): bigint | undefined;
  };
  type FdLinks = (pid: number, startTime: bigint, io?: Io) => unknown;
  const load = async (): Promise<FdLinks> => {
    const m = (await loadProof()) as unknown as { fdLinks?: FdLinks };
    if (typeof m.fdLinks !== "function")
      assert.fail("fdLinks is not exported by src/node/process/proof.ts");
    return m.fdLinks;
  };
  const dirOf = (n: number): string[] => Array.from({ length: n }, (_, i) => String(i));
  const io = (n: number, calls: string[] = [], startNow: bigint | "absent" = 500n): Io => ({
    readdir: (p) => {
      calls.push("readdir " + p);
      return dirOf(n);
    },
    readlink: (p) => {
      calls.push("readlink");
      return "socket:[" + (p.split("/").at(-1) ?? "") + "]";
    },
    startTime: (pid) => {
      calls.push("startTime " + String(pid));
      return startNow === "absent" ? undefined : startNow;
    },
  });
  // 4,096 and 4,097 sit on either side of the cap.
  test("a directory of 4,096 entries gives its links", async () => {
    const links = (await load())(7, 500n, io(4096));
    assert.ok(Array.isArray(links), show(links));
    assert.equal((links as string[]).length, 4096);
  });
  test("a directory of 4,097 entries is too-large", async () => {
    assert.equal((await load())(7, 500n, io(4097)), "too-large");
  });
  test("a start time that changed after the reads is gone, and so is none", async () => {
    const f = await load();
    assert.equal(f(7, 500n, io(3, [], 501n)), "gone");
    assert.equal(f(7, 500n, io(3, [], "absent")), "gone");
    assert.deepEqual(f(7, 500n, io(3, [], 500n)), ["socket:[0]", "socket:[1]", "socket:[2]"]);
  });
  // The re-read must come after the reads: a start time read first would not see a pid reused in between.
  test("the start time is read for the pid after the directory and its links", async () => {
    const calls: string[] = [];
    (await load())(7, 500n, io(2, calls));
    assert.deepEqual(calls.slice(0, 1), ["readdir /proc/7/fd"]);
    assert.equal(calls.at(-1), "startTime 7");
    assert.equal(calls.filter((c) => c.startsWith("startTime")).length, 1);
  });
  test("a directory that is not there is gone; any other error is denied with its errno", async () => {
    const f = await load();
    const fail = (code: string): Io => ({
      ...io(0),
      readdir: () => {
        throw Object.assign(new Error(code), { code });
      },
    });
    assert.equal(f(7, 500n, fail("ENOENT")), "gone");
    assert.deepEqual(f(7, 500n, fail("EACCES")), { denied: "EACCES" });
  });
});

// ============================== the tests that start processes ==============================
//
// Bounds common to R09 to R13, by construction:
//  - Classes: R09 to R12 are B2 (canaries that never grow: each about 95 MiB resident under the shell's data limit of
//    896 MiB, process-canary-limit.ts, and --max-old-space-size=128); R13 is B1 (the limit shell alone, no Node
//    starts).
//  - No test sends a grow probe. Each canary is a spawn of its own with its own process group.
//  - Every test has a finally that group-kills every canary it started and waits at most 1 s for each.
//  - Nothing here loops over a spawn: each count is fixed and written at its test. src/node/process/proof.ts is loaded
//    inside each test, so a missing module fails that test and not the pure tests above.
//  - The shapes of src/node/process/proof.ts that these tests fix (the implementer follows them):
//      LiveCanary = { spawned: Spawned; started: Started }      (spawnChild's and awaitStart's results)
//      readProcEntries(helloPids): ProcEntry[]                  one scan of the host's own /proc
//      awaitAnswer(c, probe, ms): Promise<Answer>               sends the probe through c.started.channel, writes it,
//        and waits; Answer = { k: "report"; report } | { k: "timeout"; ms } | { k: "died"; status } |
//        { k: "breach"; why }
//      endCanary(c, { pid, startTime }): Promise<Refusal | undefined>   the group kill, then judgeEnd's checks
//      prove(i): ProofInput gains onSpawn?: (s: Spawned) => void, called once per canary right after its spawn
const loadProof = () => import("../src/node/process/proof.ts");
const live = { skip: LINUX, timeout: 30_000 } as const;

test(
  "6b.R01 B0, no process started: the host's own entry carries the pid of its parent, as process.ppid reads it",
  live,
  async () => {
    // Bounds: class B0, 0 processes started, one scan of /proc, timeout 30 s.
    const { readProcEntries } = await loadProof();
    const me = readProcEntries([]).find((e) => e.pid === process.pid);
    assert.ok(me !== undefined, "the scan holds the host's own pid");
    assert.equal(me.ppid, process.ppid);
  },
);

test(
  "6a.R09 B2, 1 canary: awaitAnswer returns a pong, then times out in 50 to 500 ms on a canary that is looping",
  live,
  async () => {
    // Bounds: class B2, 1 canary alive at once (1 in all), timeout 30 s, finally group-kills it and waits at most 1 s.
    const spawns: Spawned[] = [];
    try {
      const { awaitAnswer } = await loadProof();
      const c = await startCanary();
      spawns.push(c.spawned);
      await awaitReady(c);
      // The first wait shows the helper works on this canary, so the later timeout is the loop's and not a broken wait.
      const pong = await awaitAnswer(c, { k: "ping" }, 10_000);
      assert.deepEqual(plain(pong), { k: "report", report: { k: "pong", heldBytes: 0 } });
      // The loop goes out as raw bytes: the channel refuses any probe after a loop it sent itself, and this test needs
      // a canary that spins while the channel still takes a ping.
      const loop = encodeProbe({ k: "loop" });
      assert.ok(loop.ok);
      c.spawned.write(loop.bytes);
      const t0 = performance.now();
      const late = await awaitAnswer(c, { k: "ping" }, 50);
      const waited = performance.now() - t0;
      assert.equal(late.k, "timeout", show(late));
      // 49: a timer of 50 ms can fire a rounding step early against a different clock.
      assert.ok(waited >= 49 && waited < 500, "the wait took " + String(waited) + " ms");
    } finally {
      await reapAll(spawns);
    }
  },
);

test(
  "6a.R10 B2, 2 canaries at once: one scan finds each exactly once with its start time, and the hello's pid is the NSpid tail",
  live,
  async () => {
    // Bounds: class B2, 2 canaries alive at once (2 in all), timeout 30 s, finally group-kills both, at most 1 s each.
    const spawns: Spawned[] = [];
    try {
      const { readProcEntries } = await loadProof();
      const a = await startCanary();
      spawns.push(a.spawned);
      const b = await startCanary();
      spawns.push(b.spawned);
      const [helloA, helloB] = await Promise.all([awaitReady(a), awaitReady(b)]);
      const entries = readProcEntries([helloA, helloB]);
      for (const [c, hello] of [
        [a, helloA],
        [b, helloB],
      ] as const) {
        const found = findChild(entries, c.spawned.argv, hello);
        assert.equal(found.k, "one", show(found));
        if (found.k !== "one") return;
        // The test's own reads of the same process: the start time of /proc/<pid>/stat and the last NSpid of status.
        const stat = parseStat(readFileSync("/proc/" + String(found.pid) + "/stat", "utf8"));
        assert.equal(found.startTime, stat?.startTime);
        const st = parseStatus(readFileSync("/proc/" + String(found.pid) + "/status", "utf8"));
        assert.equal(st?.nspid.at(-1), hello);
      }
      assert.notEqual(helloA, helloB, "two canaries, two pids");
    } finally {
      await reapAll(spawns);
    }
  },
);

test(
  "6a.R11 B2, 2 canaries at once, both looping: killed at once, both exited and gone from /proc within 1 s",
  live,
  async () => {
    // Bounds: class B2, 2 canaries alive at once (2 in all), both spin one core until the kill (RLIMIT_CPU 300 s is
    // only the backstop), timeout 30 s, finally group-kills both and waits at most 1 s each.
    const spawns: Spawned[] = [];
    try {
      const { readProcEntries, endCanary } = await loadProof();
      const a = await startCanary();
      spawns.push(a.spawned);
      const b = await startCanary();
      spawns.push(b.spawned);
      const hellos = await Promise.all([awaitReady(a), awaitReady(b)]);
      const entries = readProcEntries(hellos);
      const cs = [a, b] as const;
      const found = cs.map((c, i) => findChild(entries, c.spawned.argv, hellos[i] as number));
      for (const f of found) assert.equal(f.k, "one", show(f));
      for (const c of cs) {
        const e = c.started.channel.probe({ k: "loop" });
        assert.ok(e.ok, "the loop probe encodes");
        if (e.ok) c.spawned.write(e.bytes);
      }
      const ends = await Promise.all(
        cs.map((c, i) => {
          const f = found[i];
          if (f?.k !== "one") throw new Error("not found");
          return endCanary(c, { pid: f.pid, startTime: f.startTime });
        }),
      );
      assert.deepEqual(ends, [undefined, undefined], "judgeEnd passed for both");
      // The test's own view, independent of endCanary: both groups are dead and no process holds either id.
      const exits = await Promise.all(spawns.map((s) => s.exited));
      for (const x of exits) assert.equal(x.signal, "SIGKILL", show(x));
      for (const c of cs) assert.deepEqual(holders(c.spawned.id), [], c.spawned.id);
    } finally {
      await reapAll(spawns);
    }
  },
);

// ---- 6b.R09 listedFds, on real command lines: 1 shell and its one sleep per test, ended in a finally ----
//
// The seam: src/node/process/proof.ts exports listedFds(pid): readonly number[] | { denied: string } | "malformed",
// the last argument of the process's command line when it is --restact-fds=<list>. A read that fails keeps its errno.
type ListedFds = (pid: number) => unknown;
const loadListedFds = async (): Promise<ListedFds> => {
  const m = (await loadProof()) as unknown as { listedFds?: ListedFds };
  if (typeof m.listedFds !== "function")
    assert.fail("listedFds is not exported by src/node/process/proof.ts");
  return m.listedFds;
};

// Runs `sh -c 'sleep 30; :' sh <arg>` detached: the shell stays the process (the trailing `:` stops an exec of the
// sleep), so its command line ends with the argument. Counts: 2 processes (the shell, its one sleep), the sleep bounds
// a leftover at 30 s. The finally kills the group only when the shell's start time still matches.
async function withListedShell(
  arg: string,
  body: (pid: number) => Promise<void> | void,
): Promise<void> {
  const sh = spawn("sh", ["-c", "sleep 30; :", "sh", arg], { detached: true, stdio: "ignore" });
  sh.unref();
  const pid = sh.pid;
  assert.ok(pid !== undefined, "the shell started");
  const start = startOf(pid);
  assert.ok(start !== undefined, "the shell has a start time");
  try {
    // The shell must show its arguments before the read: its command line is the shell's, not the fork's.
    await until(
      () =>
        readFileSync("/proc/" + String(pid) + "/cmdline", "latin1").includes(arg)
          ? true
          : undefined,
      2_000,
      "the shell's own command line",
    );
    await body(pid);
  } finally {
    if (startOf(pid) === start) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Gone since the check.
      }
    }
  }
}

test("6b.R09 B2, 1 shell: a last argument of --restact-fds=3,5 gives [3, 5]", {
  skip: LINUX,
  timeout: 10_000,
}, async () => {
  const listedFds = await loadListedFds();
  await withListedShell("--restact-fds=3,5", (pid) => {
    assert.deepEqual(listedFds(pid), [3, 5]);
  });
});

test("6b.R09 B2, 1 shell: a last argument of --restact-fds=3,x is malformed and passes nothing", {
  skip: LINUX,
  timeout: 10_000,
}, async () => {
  const listedFds = await loadListedFds();
  await withListedShell("--restact-fds=3,x", (pid) => {
    assert.equal(listedFds(pid), "malformed");
  });
});

test("6b.R09 B0, no process started: this process's last argument is no list, so it is malformed", {
  skip: LINUX,
  timeout: 10_000,
}, async () => {
  assert.equal((await loadListedFds())(process.pid), "malformed");
});

// A pid above the kernel's maximum (2^22) is never in /proc: the read fails with ENOENT, and the errno is kept.
test("6b.R09 B0, no process started: a pid that is gone gives its real errno, not io-error", {
  skip: LINUX,
  timeout: 10_000,
}, async () => {
  assert.deepEqual((await loadListedFds())(4_194_305), { denied: "ENOENT" });
});

// ---- 6b.R10 and 6b.R11 reapCanary's refusal path, on stand-ins: no bubblewrap, no canary ----
//
// c is { spawned: { killGroup } } over a detached sleep the test started: the outer. The init is another process the
// test started, at its real start time. Counts per test: exactly 2 processes (the outer's `sleep 30`; the init's
// `sleep 30` in R10, `sh -c 'true & echo $!; exec sleep 5'` in R11, whose backgrounded `true` is the zombie), a timeout
// of 10 s, and a finally that kills both by pid after a start-time check. The kill spy lets through the outer's group
// SIGKILL alone, so a stray signal to the init is recorded and not delivered; it is restored in a finally.
type Held = { pid: number; start: bigint };
function startHeld(file: string, args: string[], detached: boolean): ChildProcess & { held: Held } {
  const child = spawn(file, args, {
    detached,
    stdio: ["ignore", file === "sh" ? "pipe" : "ignore", "ignore"],
  });
  child.unref();
  const pid = child.pid;
  assert.ok(pid !== undefined, file + " started");
  const start = startOf(pid);
  assert.ok(start !== undefined && start > 0n, file + " has a start time");
  return Object.assign(child, { held: { pid, start } });
}
// SIGKILL by pid only while the start time still matches, so a reused pid is never signalled.
const killHeld = (h: Held, group: boolean): void => {
  if (startOf(h.pid) !== h.start) return;
  try {
    process.kill(group ? -h.pid : h.pid, "SIGKILL");
  } catch {
    // Gone since the check.
  }
};
// The refusal of reapCanary against these two stand-ins, with the kill spy's record and the call's duration.
async function reapStandIn(outer: Held, init: { pid: number; startTime: bigint }) {
  const { reapCanary } = await loadProof();
  const c = {
    spawned: { killGroup: () => process.kill(-outer.pid, "SIGKILL") },
  } as unknown as Parameters<typeof reapCanary>[0];
  const spy = spyKills((k) => k.pid === -outer.pid && k.signal === "SIGKILL");
  const t0 = Date.now();
  try {
    const refusal = await reapCanary(c, { init });
    return { refusal, ms: Date.now() - t0, signals: spy.sent.filter((k) => k.signal !== 0) };
  } finally {
    spy.restore();
  }
}

test("6b.R10 B2, 2 sleepers: an init that stays is proof-reap after at least 1,000 ms, with only the outer's group killed", {
  skip: LINUX,
  timeout: 10_000,
}, async () => {
  const outer = startHeld("sleep", ["30"], true);
  const init = startHeld("sleep", ["30"], true);
  try {
    const { refusal, ms, signals } = await reapStandIn(outer.held, {
      pid: init.held.pid,
      startTime: init.held.start,
    });
    const v = refusesWith(refusal, "proof-reap");
    assert.equal(said(v["pid"]), String(init.held.pid));
    assert.equal(said(v["waitMs"]), "1000");
    // A reapCanary that kills and returns, or that gives up early, is shorter than the window.
    assert.ok(ms >= 1000, "the refusal came after " + String(ms) + " ms");
    assert.ok(ms < 5000, "the refusal came after " + String(ms) + " ms");
    // The intercept fired, and it is the only signal: the init and Node are never signalled by pid.
    assert.deepEqual(signals, [{ pid: -outer.held.pid, signal: "SIGKILL" }]);
    await until(
      () => (startOf(outer.held.pid) !== outer.held.start ? true : undefined),
      2_000,
      "the outer's death",
    );
    assert.equal(startOf(init.held.pid), init.held.start, "the init is untouched");
  } finally {
    killHeld(outer.held, true);
    killHeld(init.held, true);
  }
});

test("6b.R11 B2, 1 sleeper and 1 shell: an init that is a zombie is not gone, so reapCanary refuses proof-reap", {
  skip: LINUX,
  timeout: 10_000,
}, async () => {
  const outer = startHeld("sleep", ["30"], true);
  const maker = startHeld("sh", ["-c", "true & echo $!; exec sleep 5"], false);
  try {
    const line = await new Promise<string>((resolve, reject) => {
      let seen = "";
      const timer = setTimeout(() => reject(new Error("no pid from the zombie maker")), 3_000);
      maker.stdout?.on("data", (b: Buffer) => {
        seen += b.toString("latin1");
        if (seen.includes("\n")) {
          clearTimeout(timer);
          resolve(seen.split("\n")[0] ?? "");
        }
      });
    });
    const zombie = Number(line);
    assert.ok(Number.isInteger(zombie) && zombie > 1, "the zombie's pid: " + line);
    // The premise: the init is dead and unreaped, its stat still there with its start time.
    const start = await until(
      () => {
        try {
          const st = parseStat(readFileSync("/proc/" + String(zombie) + "/stat", "utf8"));
          return st?.state === "Z" ? st.startTime : undefined;
        } catch {
          return undefined;
        }
      },
      2_000,
      "the zombie",
    );
    const { refusal, ms, signals } = await reapStandIn(outer.held, {
      pid: zombie,
      startTime: start,
    });
    const v = refusesWith(refusal, "proof-reap");
    assert.equal(said(v["pid"]), String(zombie));
    assert.equal(said(v["waitMs"]), "1000");
    assert.ok(ms >= 1000, "the refusal came after " + String(ms) + " ms");
    assert.deepEqual(signals, [{ pid: -outer.held.pid, signal: "SIGKILL" }]);
  } finally {
    killHeld(outer.held, true);
    killHeld(maker.held, false);
  }
});

const PROOF_IN = (memoryLimitBytes: number) => ({
  memoryLimitBytes,
  size: 2,
  maxProcesses: 3,
  maxQueuedBytes: 256 * MIB,
});

test(
  "6a.R12 B2, 1 process that never becomes Node: under a launcher whose data limit is 100 MiB, prove refuses with shell-ulimit (data, unlimited) and grows nothing",
  live,
  async () => {
    // Bounds: class B2, 1 process alive at once (the control's shell, which exits at once; 1 spawn in all), timeout
    // 30 s, finally group-kills it and waits at most 1 s. hard-data-limit.sh lowers the data limit below what the
    // control's shell must set, so the shell's `ulimit -d unlimited` fails before any Node starts.
    const spawns: Spawned[] = [];
    try {
      const { prove } = await loadProof();
      const host = await hostFacts();
      const err = await prove({
        ...PROOF_IN(L),
        reach: "skip",
        launcher: {
          prefix: ["/bin/sh", launcherPath("hard-data-limit.sh")],
          node: host.node,
          root: host.root,
        },
        onSpawn: (s: Spawned) => spawns.push(s),
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(err instanceof ProcessPoolRefusedError, "prove must reject: " + String(err));
      const codes = err.refusals.map((r) => r.code);
      assert.ok(
        codes.includes("shell-ulimit"),
        "a static refusal on this machine would show here too: " + codes.join(","),
      );
      const refusal = err.refusals.find((r) => r.code === "shell-ulimit");
      assert.equal(valuesOf(refusal).limit, "data");
      assert.equal(valuesOf(refusal).value, "unlimited");
      // The interception fired (the control was started) and nothing after it was.
      assert.equal(spawns.length, 1, "only the control's shell was spawned");
      assert.ok(
        !codes.some((c) => c.startsWith("proof-") || c === "canary-hello"),
        codes.join(","),
      );
      assert.deepEqual(holders(spawns[0]?.id ?? "no-spawn"), [], "the shell left no Node behind");
    } finally {
      await reapAll(spawns);
    }
  },
);

test("6a.R13 B1: prove with reach test and no wrapper is refused by the control's shell with the reach-* set of 6a.L16, and no Node starts", {
  skip:
    process.getuid?.() === 0 ? "the same-uid expectations are for a host that is not root" : LINUX,
  timeout: 10_000,
}, async (t) => {
  // Bounds: class B1, at most 2 processes alive at once (the shell and a readlink it runs; 1 spawn), timeout 10 s,
  // finally group-kills it and waits at most 1 s. The shell exits 3 before it runs Node.
  const spawns: Spawned[] = [];
  try {
    const { prove } = await loadProof();
    const host = await hostFacts();
    const err = await prove({
      ...PROOF_IN(L),
      reach: "test",
      launcher: { prefix: [], node: host.node, root: host.root },
      onSpawn: (s: Spawned) => spawns.push(s),
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(err instanceof ProcessPoolRefusedError, "prove must reject: " + String(err));
    const codes = err.refusals.map((r) => r.code);
    assert.ok(
      err.refusals.length > 0 && codes.every((c) => c.startsWith("reach-")),
      "only reach refusals are expected, a static refusal on this machine would show here: " +
        codes.join(","),
    );
    // The proof reads the shell's report from the stderr head, which is 4,096 bytes (6a.C15), and a host with no
    // wrapper makes the shell print far more than that: the list can be shorter than the set 6a.L16 computes, never
    // longer.
    const tree = {
      base: host.root,
      root: host.root,
      node: host.node,
      files: [...host.packageFiles],
    };
    const full = expected(tree, { nnp: ownStatus("NoNewPrivs") === "0", host: process.pid });
    const got = observed(err.refusals.map((r) => r.raw ?? "").join("\n"));
    const key = (p: readonly [string, string]): string => p[0] + "\0" + p[1];
    const inFull = new Set(full.map(key));
    for (const p of got) assert.ok(inFull.has(key(p)), "not in the set of 6a.L16: " + show(p));
    assert.equal(new Set(got.map(key)).size, got.length, "a refusal appears twice: " + show(got));
    // The set as the shell prints it, one line each: an approximation of the detail keys, so only a size far from the
    // bound decides between "equal" and "shorter"; a size near it asserts the subset checks above alone.
    const detail = (p: readonly [string, string]): string => {
      if (p[1] === "") return "";
      if (p[0] === "package-append") return " file=" + p[1];
      if (p[0].endsWith("-signal") || p[0].endsWith("-environ")) return " pid=" + p[1];
      if (p[0] === "cap-prm" || p[0] === "dev-null-owner") return "";
      return " path=" + p[1];
    };
    const printed = full.reduce(
      (n, p) => n + Buffer.byteLength("restact-limit/1 refuse " + p[0] + detail(p)) + 1,
      0,
    );
    if (printed <= 4_096 - 128) assert.deepEqual(got, full);
    else if (printed > 4_096 + 128) assert.ok(got.length < full.length, "the head bounds the list");
    t.diagnostic(
      `refusals held: ${got.length}, full set: ${full.length}, printed size: ${printed} bytes`,
    );
    // The interception fired: one spawn, the control's, and it ended by the shell's exit 3 with no Node behind it.
    assert.equal(spawns.length, 1);
    const exit = await spawns[0]?.exited;
    assert.equal(exit?.code, 3, show(exit));
    assert.deepEqual(holders(spawns[0]?.id ?? "no-spawn"), []);
  } finally {
    await reapAll(spawns);
  }
});

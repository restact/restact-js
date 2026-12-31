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
import { statEntry } from "../src/node/process/end.ts";
import { launcherFor } from "../src/node/process/launchers.ts";
import { fdLinks, listedFds, prove } from "../src/node/process/proof.ts";
import type { Spawned } from "../src/node/process/spawn.ts";
import { insidePath, type SystemLayout } from "../src/process/bubblewrap.ts";
import { CANARY_FINAL_BYTES, CANARY_STEP_BYTES, encodeProbe } from "../src/process/frames.ts";
import { checkProcessOptions, MEMORY_LIMIT, MIB } from "../src/process/options.ts";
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
  REFUSAL_CODES,
  type Refusal,
  type RefusalCode,
  refusalText,
  refuse,
} from "../src/process/refusals.ts";
import { parseFdList } from "../src/process/shell.ts";
import { polluted } from "./pollute.ts";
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
  test("#1013: the refusal holds the time of each part of the end, and says which was not seen", () => {
    const at = { pid: 4242, killedAtMs: K, exitedAtMs: K + 1008, goneAtMs: K + 990 };
    const v = refusesWith(judgeEnd({ ...at, initPid: 4241 }), "proof-end") as Record<
      string,
      unknown
    >;
    assert.equal(v["check"], "exit");
    assert.equal(v["exitMs"], 1008);
    assert.equal(v["goneMs"], 990);
    assert.equal(v["initMs"], "not seen");
    assert.ok(!("uidMs" in v), "no uid preset, no uid time");
    const uid = refusesWith(
      judgeEnd({ ...at, exitedAtMs: K - 5, uid: true, uidClearAtMs: K + 1300 }),
      "proof-end",
    ) as Record<string, unknown>;
    assert.equal(uid["exitMs"], -5, "an exit before the kill stays before it");
    assert.equal(uid["uidMs"], 1300);
    assert.ok(!("initMs" in uid), "no init, no init time");
    const left = { ...at, uid: true };
    const held = refusesWith(judgeEnd({ ...left, uidPid: 9001 }), "proof-end") as object;
    assert.equal((held as { uidMs?: unknown }).uidMs, "not seen", "a holder was seen to stay");
    const unread = refusesWith(judgeEnd(left), "proof-end") as object;
    assert.ok(!("uidMs" in unread), "nothing looked for the id");
    const command = { pid: 4242, killedAtMs: K, exitedAtMs: K + 300, goneAtMs: K + 310, end: true };
    const late = refusesWith(judgeEnd({ ...command, endAtMs: K + 1100 }), "proof-end") as object;
    assert.equal((late as { endMs?: unknown }).endMs, 1100);
    const failed = refusesWith(judgeEnd(command), "proof-end") as object;
    assert.equal((failed as { endMs?: unknown }).endMs, "not seen");
  });
  test("#1013: the text gives those times, and leaves them out where the refusal has none", () => {
    const text = (r: Refusal | undefined): string => {
      assert.ok(r !== undefined);
      return refusalText(r);
    };
    assert.ok(
      text(
        judgeEnd({ pid: 4242, killedAtMs: K, exitedAtMs: K + 1008, goneAtMs: K + 990, initPid: 7 }),
      ).includes(
        'the process 4242 was not ended within 1000 ms: the check "exit" failed (from the start of the end: exit 1008 ms, process gone 990 ms, init gone not seen).',
      ),
    );
    const bare: Refusal = { code: "proof-end", values: { pid: 1, waitMs: 1000, check: "gone" } };
    assert.ok(text(bare).includes('the check "gone" failed.'));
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
      row("Max file size", o.fileSize ?? [0, 0], "bytes"),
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
    fds: o.fds ?? [{ fd: 100, open: false }],
    limits: o.limits ?? limitsText(),
  });
  // The context: the descriptors asked, the configured data limit, the task limit (none by default), and the host's own
  // read of /proc/<pid>/limits.
  const ctx = (
    o: Partial<Parameters<typeof judgeState>[1]> = {},
  ): Parameters<typeof judgeState>[1] => ({
    fds: [100],
    dataLimit: L,
    hostLimits: hostRead(),
    ...o,
  });

  test("a clean state passes", () => {
    passes(judgeState(stateOf(), ctx()));
  });
  // A child that can grow a file can fill memory the data limit does not count (ADR 0024 slice 8, task 2).
  for (const [what, fileSize] of [
    ["unlimited, soft and hard", ["unlimited", "unlimited"]],
    ["0 soft and unlimited hard", [0, "unlimited"]],
    ["1024, soft and hard", [1024, 1024]],
    ["0 soft and 1 hard", [0, 1]],
  ] as const) {
    for (const where of ["report", "host read"] as const) {
      test(`8.F03 file size ${what} in the ${where} is proof-limits naming the file size and both values read`, () => {
        const [soft, hard] = fileSize;
        const rows = { fileSize };
        const v = refusesWith(
          judgeState(
            stateOf({ limits: limitsText(where === "report" ? rows : {}) }),
            ctx({ hostLimits: hostRead(where === "host read" ? rows : {}) }),
          ),
          "proof-limits",
        );
        assert.equal(v.limit, "file size");
        assert.equal(v.wanted, "0");
        assert.equal(v.soft, String(soft));
        assert.equal(v.hard, String(hard));
      });
    }
  }
  test("descriptor 100 open is proof-descriptors naming it and the child's own report", () => {
    const v = refusesWith(
      judgeState(stateOf({ fds: [{ fd: 100, open: true }] }), ctx()),
      "proof-descriptors",
    );
    assert.equal(said(v.descriptor), "100");
    assert.equal(v["read"], "child");
  });
  test("a report with no record for the descriptor asked is refused, not passed", () => {
    // A hostile child can omit the one record that would have shown the leak.
    const v = refusesWith(judgeState(stateOf({ fds: [] }), ctx()), "proof-descriptors");
    assert.equal(said(v.descriptor), "100");
    assert.equal(v["read"], "child");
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
      stateOf({ fds: [{ fd: 100, open: true }], env: ["A"], limits: limitsText({ cpu: [1, 1] }) }),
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
// between reads or a forged file, so the host has no parent pid to trust.
describe("6b.R00 mergePpid takes the parent pid from the two files and trusts neither when they differ", () => {
  const merge = (a: number | undefined, b: number | undefined) => mergePpid(a, b);
  test("equal values give that value", () => {
    assert.equal(merge(4242, 4242), 4242);
  });
  // Negative: a status file that says 1 must not win over a stat file that says another, or a judge reads init.
  test("different values give undefined, whichever file is larger", () => {
    assert.equal(merge(4242, 1), undefined);
    assert.equal(merge(1, 4242), undefined);
  });
  test("one file alone gives its value", () => {
    assert.equal(merge(4242, undefined), 4242);
    assert.equal(merge(undefined, 4243), 4243);
  });
  test("neither file gives undefined", () => {
    assert.equal(merge(undefined, undefined), undefined);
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
const planWith = (o: { size: number; maxProcesses: number; preset?: "bubblewrap" }): ProofPlan =>
  planProof({ memoryLimitBytes: L, ...o });
const allCanaries = (p: ProofPlan): readonly CanaryPlan[] => [
  p.control,
  ...p.growers,
  ...p.batches.flat(),
  ...(p.reap === undefined ? [] : [p.reap]),
];

describe("6b.R06 planProof with a preset adds one idle reap canary after the end canaries", () => {
  const plan = planWith({ size: 2, maxProcesses: 3, preset: "bubblewrap" });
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
    const four = planWith({ size: 2, maxProcesses: 4, preset: "bubblewrap" });
    assert.equal(allCanaries(four).length, 8);
    assert.equal(allCanaries(four).filter((c) => c.role === "reap").length, 1);
  });
  // Negative: a plan with no preset starts no reap canary, since step 5 needs an init.
  test("an absent preset plans 1 + 2 + 3 = 6 canaries and no reap canary", () => {
    const p = planWith({ size: 2, maxProcesses: 3 });
    assert.equal(p.reap, undefined);
    assert.equal(allCanaries(p).length, 6);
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
    capInh: 0n,
    capPrm: 0n,
    capEff: 0n,
    capBnd: 0n,
    capAmb: 0n,
    groups: [],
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
  test("6d.C23 a failed option probe stays refused, whatever ok Object.prototype holds", () => {
    const codes = (): string[] => refusalsOf().map((r) => r.code);
    assert.deepEqual(polluted("ok", true, codes), codes());
    assert.ok(polluted("ok", true, codes).includes("bwrap-options"));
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
  // Inputs:
  //  - `listed` is readonly number[] | { denied: string } | "malformed": a failed read of Node's command
  //    line carries its own errno, and a missing or ill-formed --restact-fds= argument is "malformed".
  //  - a holder's `links` may be "too-large": the descriptor directory held more than 4,096 entries.
  type Links = readonly string[] | { denied: string } | "gone" | "too-large";
  type Listed = readonly number[] | { denied: string } | "malformed";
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
    listed: [100],
  };
  // A thrown error is a failure of the judge, not a refusal.
  const call: (h: In) => Refusal | undefined = judgeStatusStream;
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

  test("an outer holding a socket or a pipe, other links and a list of [100] pass", () => {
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
      assert.equal(v["read"], "host");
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
  test("a list naming 4 is proof-descriptors 4; a list of [100] passes", () => {
    for (const listed of [[4, 100], [4], [4, 9]]) {
      const v = refusesWith(judge({ listed }), "proof-descriptors");
      assert.equal(said(v["descriptor"]), "4");
      assert.equal(v["read"], "host");
    }
    passes(judge({ listed: [100] }));
    passes(judge({ listed: [] }));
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
  const parse = (s: string) => parseFdList(s);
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
    const links = fdLinks(7, 500n, io(4096));
    assert.ok(Array.isArray(links), show(links));
    assert.equal((links as string[]).length, 4096);
  });
  test("a directory of 4,097 entries is too-large", async () => {
    assert.equal(fdLinks(7, 500n, io(4097)), "too-large");
  });
  test("a start time that changed after the reads is gone, and so is none", async () => {
    const f = fdLinks;
    assert.equal(f(7, 500n, io(3, [], 501n)), "gone");
    assert.equal(f(7, 500n, io(3, [], "absent")), "gone");
    assert.deepEqual(f(7, 500n, io(3, [], 500n)), ["socket:[0]", "socket:[1]", "socket:[2]"]);
  });
  // The re-read must come after the reads: a start time read first would not see a pid reused in between.
  test("the start time is read for the pid after the directory and its links", async () => {
    const calls: string[] = [];
    fdLinks(7, 500n, io(2, calls));
    assert.deepEqual(calls.slice(0, 1), ["readdir /proc/7/fd"]);
    assert.equal(calls.at(-1), "startTime 7");
    assert.equal(calls.filter((c) => c.startsWith("startTime")).length, 1);
  });
  test("a directory that is not there is gone; any other error is denied with its errno", async () => {
    const f = fdLinks;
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
  await withListedShell("--restact-fds=3,5", (pid) => {
    assert.deepEqual(listedFds(pid), [3, 5]);
  });
});

test("6b.R09 B2, 1 shell: a last argument of --restact-fds=3,x is malformed and passes nothing", {
  skip: LINUX,
  timeout: 10_000,
}, async () => {
  await withListedShell("--restact-fds=3,x", (pid) => {
    assert.equal(listedFds(pid), "malformed");
  });
});

test("6b.R09 B0, no process started: this process's last argument is no list, so it is malformed", {
  skip: LINUX,
  timeout: 10_000,
}, async () => {
  assert.equal(listedFds(process.pid), "malformed");
});

// A pid above the kernel's maximum (2^22) is never in /proc: the read fails with ENOENT, and the errno is kept.
test("6b.R09 B0, no process started: a pid that is gone gives its real errno, not io-error", {
  skip: LINUX,
  timeout: 10_000,
}, async () => {
  assert.deepEqual(listedFds(4_194_305), { denied: "ENOENT" });
});

// ---- 6b.R10 and 6b.R11 reapCanary's refusal path, on stand-ins: no bubblewrap, no canary ----
//
// c is { spawned: { killGroup } } over a detached sleep the test started: the outer. The init is another process the
// test started, at its real start time. Counts per test: 2 processes in R10 (the outer's `sleep 30`, the init's
// `sleep 30`) and 3 in R11 (the outer, the maker `sh -c '(exec sleep 0.3) & echo $!; exec sleep 5'` and its
// `sleep 0.3`, the zombie once it exits), a timeout of 10 s, and a finally that kills them by pid after a start-time
// check. The kill spy lets through the outer's group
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
  const maker = startHeld("sh", ["-c", "(exec sleep 0.3) & echo $!; exec sleep 5"], false);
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
    // The report is longer than the 4,096 bytes the host keeps, so the list ends with shell-report-cut (6b.L11).
    const reach = codes.at(-1) === "shell-report-cut" ? codes.slice(0, -1) : codes;
    assert.ok(
      reach.length > 0 && reach.every((c) => c.startsWith("reach-")),
      "only reach refusals and a final shell-report-cut are expected, a static refusal on this machine would show here: " +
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

// ============================== task 6c.6: the proof under the uid preset, pure tests ==============================
//
// No process starts. 6c.R01 reads planProof; the rest drive prove() with a launcher from the real launcherFor under the
// uid preset and an injected io, through driveProve of process-uid-proof-helpers.ts. The ids 6c.R09 to 6c.R14 and the
// tests after them are this block's own: the note names 6c.R01 and 6c.R02.
//
// The seams these tests use:
//  - ProofInput.io?: ProveIo, every member optional and defaulting to the real one:
//      readStatic(): StaticReadings                    the host readings of 6a's statics (readStatic of readings.ts)
//      readUidStatics(range): UidStatics               readUidStatics of uid.ts
//      readSetprivBinary(): Reading<...>               readSetprivBinary of uid.ts
//      probeSetpriv(argv): Promise<{ ok: true; version: string } | Refusal>    probeSetpriv of uid.ts
//      startHelper(o: StartHelperOptions): Promise<Helper | Refusal>           startHelper of uid.ts
//      holders(lo, hi): readonly number[]              the pids holding an id from lo to hi (holdersOfIds of uid.ts);
//                                                      the range scan, each per-start scan and step 5's reads use it
//      procEntries(helloPids): ProcEntry[]             the host's /proc scan that finds the canary (readProcEntries)
//      status(pid): Status | undefined                 one process's /proc/<pid>/status, as HelperIo.status of uid.ts:
//                                                      a failed read throws an error with .code (ENOENT and ESRCH: gone,
//                                                      any other: unreadable), undefined is a text that does not parse
//      startTime(pid): bigint | undefined              the start time of /proc/<pid>/stat, as HelperIo.startTime
//    The scan of the range and the canary's identity read a process through status and startTime, so no pure test reads
//    this machine's /proc: driveProve fails a test that does, with the paths.
//  - Under the uid preset prove starts the helper itself, once, after the statics and before any canary, with range equal
//    to the launcher preset's range.
//  - The scan of the range is holders(uidBase, uidBase + slots), the slots and the spare, after the helper has started; the
//    helper's own pid may hold the spare and nothing else; any other holder is uid-range-busy, as the only refusal of its
//    rejection. A proof that holds uid-range-busy kills nothing it did not start and sends the helper no end of file: it
//    calls Helper.abandon() (a SIGKILL of the helper's own group) instead of kill and close.
//  - Every other end: each slot used is killed by the helper, the helper is closed, and the range is read again; a refusal
//    of that end joins the rejection. Refusals are in the catalogue's order, as refuse() gives them.
//  - The pids.max check under the uid preset needs (maxProcesses + 1) x (taskLimit + 1): the helper counts (ruling 4).
//  - Not covered here: ContainmentProof.preset under uid ({ name: "uid", version, uidBase, slots }) needs a whole proof,
//    so 6c.R17 asserts it. The rethrow of a reapUid that threw, when the proof itself had no failure, is 6c.R17 K4 (R2-S3).
// prove() gives no preset for an operator's launcher or for none, and the plan must not find one elsewhere.
test("6d.C14 startProof given no preset plans no reap canary, whatever Object.prototype holds", () => {
  const plan = (): ProofPlan =>
    startProof({ memoryLimitBytes: L, size: 2, maxProcesses: 3, staticRefusals: [] });
  assert.equal(plan().reap, undefined, "the control: a clean Object.prototype");
  assert.equal(polluted("preset", "bubblewrap", plan).reap, undefined);
});

// A time the host never measured is a process it never saw leave, so none may be supplied from a prototype.
const END_K = 50_000;
const ended = { pid: 4242, killedAtMs: END_K, exitedAtMs: END_K + 400, goneAtMs: END_K + 450 };
for (const [name, member, judge] of [
  ["6d.C15", "exitedAtMs", () => judgeEnd({ pid: 4242, killedAtMs: END_K, goneAtMs: END_K + 450 })],
  ["6d.C16", "goneAtMs", () => judgeEnd({ pid: 4242, killedAtMs: END_K, exitedAtMs: END_K + 400 })],
  ["6d.C17", "initGoneAtMs", () => judgeEnd({ ...ended, initPid: 4243 })],
  ["6d.C18", "uidClearAtMs", () => judgeEnd({ ...ended, uid: true })],
  ["6d.C19", "initGoneAtMs", () => judgeReap({ pid: 4243, killedAtMs: END_K })],
] as const) {
  test(`${name} an absent ${member} is refused alike, whatever Object.prototype holds`, () => {
    const clean = judge();
    assert.ok(clean !== undefined, "the control: a clean Object.prototype refuses");
    assert.deepEqual(polluted(member, END_K + 400, judge), clean);
  });
}

// A survivor whose stat read was denied has no start time of its own, and an inherited one must not stand in for it.
for (const [name, end, sandbox] of [
  ["6d.C20", "bubblewrap end", { initPid: 4243, initGoneAtMs: END_K + 450 }],
  ["6d.C21", "group-kill end", {}],
  ["6d.C22", "uid end's Node check", { uid: true, uidClearAtMs: END_K + 450 }],
] as const) {
  test(`${name} the ${end} does not take a survivor as gone by an inherited start time`, () => {
    let reads = 0;
    const judge = (): Refusal | undefined => {
      const { entry } = statEntry(4242, () => {
        reads += 1;
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      });
      assert.ok(entry !== undefined, "a denied read is an entry, not absence");
      const gone = goneFrom([entry], 4242, 900n);
      return judgeEnd({
        pid: 4242,
        killedAtMs: END_K,
        exitedAtMs: END_K + 400,
        ...(gone ? { goneAtMs: END_K + 450 } : {}),
        ...sandbox,
      });
    };
    for (const r of [judge(), polluted("startTime", 1, judge)]) {
      assert.equal(r?.code, "proof-end", show(r));
      assert.equal(vals(r).check, "gone");
    }
    assert.equal(reads, 2, "the denied read was made each time");
  });
}

const loadUidProofHelpers = () => import("./process-uid-proof-helpers.ts");
const UNGATED_6C = { skip: LINUX, timeout: 20_000 } as const;
// A refusal's values as a plain record, whatever its code.
const vals = (r: Refusal | undefined): Record<string, unknown> =>
  (r?.values ?? {}) as Record<string, unknown>;

describe("6c.R01 planProof under the uid preset adds one idle reap shell and keeps the slots within maxProcesses", () => {
  const plan = (o: { size: number; maxProcesses: number }) =>
    planProof({ memoryLimitBytes: L, ...o, preset: "uid" } as never);
  // The canaries alive at once: the two growers, a batch of end canaries, the reap shell.
  const peak = (p: ProofPlan): number =>
    Math.max(1, p.growers.length, ...p.batches.map((b) => b.length), p.reap === undefined ? 0 : 1);

  test("size 2 and maxProcesses 3 plan 1 + 2 + 3 canaries and one reap shell, at most 3 alive at once", () => {
    const p = plan({ size: 2, maxProcesses: 3 });
    assert.deepEqual(
      [1, p.growers.length, p.batches.flat().length, p.reap === undefined ? 0 : 1],
      [1, 2, 3, 1],
      "the plan holds the control, two growers, three end canaries and one reap shell",
    );
    assert.equal(p.reap?.role, "reap");
    assert.equal(p.reap?.loops, false);
    assert.equal(p.reap?.stopBytes, undefined, "the reap shell grows nothing");
    assert.ok(peak(p) <= 3, "at most maxProcesses slots in use, saw " + String(peak(p)));
  });

  test("maxProcesses 2 at size 2 and maxProcesses 4 at size 3 stay within their slots", () => {
    for (const o of [
      { size: 2, maxProcesses: 2 },
      { size: 3, maxProcesses: 4 },
    ]) {
      const p = plan(o);
      assert.ok(p.reap !== undefined, "a uid plan has a reap shell: " + JSON.stringify(o));
      assert.equal(p.batches.flat().length, o.maxProcesses);
      assert.ok(peak(p) <= o.maxProcesses, "peak " + String(peak(p)) + " for " + JSON.stringify(o));
    }
  });

  test("the control, the growers and the end batches are those of a plan with no preset", () => {
    const { reap: _reap, ...uid } = plan({ size: 2, maxProcesses: 3 });
    assert.deepEqual(uid, planProof({ memoryLimitBytes: L, size: 2, maxProcesses: 3 }));
  });
});

describe("6c.R02 a mapped-out id, hidepid and a writable tmp directory give one rejection with all three, and nothing starts", () => {
  test(
    "prove rejects once with uid-range, uid-proc-hidden and uid-tmp-writable in catalogue order; no helper, no scan, no spawn",
    UNGATED_6C,
    async () => {
      const { driveProve, ok, link, RANGE } = await loadUidProofHelpers();
      const d = await driveProve({
        statics: {
          // ids to 100002 are mapped, so the spare 100003 is not.
          uidMap: ok([{ inside: 0, outside: 0, count: RANGE.uidBase + RANGE.slots }]),
          procMounts: ok([{ point: "/proc", fsType: "proc", superOptions: ["rw", "hidepid=2"] }]),
          tmpdir: ok([link("/srv/tmp", 0, 0o1777), link("/srv"), link("/")]),
        },
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, "prove rejects: " + String(d.err));
      assert.deepEqual(
        d.err.refusals.map((r) => r.code),
        ["uid-range", "uid-proc-hidden", "uid-tmp-writable"],
      );
      // The interception fired: the statics went through the injected io, and the log shows the first step ran.
      assert.ok(
        d.log.includes("probe-setpriv"),
        "the option probe ran through the io: " + d.log.join(","),
      );
      assert.deepEqual(
        d.log.filter((l) => l !== "probe-setpriv"),
        [],
        "no helper, no scan, no spawn: " + d.log.join(","),
      );
      assert.deepEqual(d.calls, [], "spawn was never called");
    },
  );
});

describe("6c.N07 the proof reads setpriv's chain after its binary and runs the option probe only on a chain that passes", () => {
  const owned = (path: string, uid: number, mode: number) => ({ path, uid, mode });
  test(
    "a chain with /usr/bin owned by 2001: setpriv-writable alone, the probe never runs, no helper and no spawn",
    UNGATED_6C,
    async () => {
      const { driveProve, ok, SETPRIV_CHAIN_OK } = await loadUidProofHelpers();
      const chainReads = { n: 0 };
      const chain = ok(
        SETPRIV_CHAIN_OK.map((l) => (l.path === "/usr/bin" ? owned(l.path, 2001, l.mode) : l)),
      );
      const d = await driveProve({ chain, chainReads });
      assert.equal(chainReads.n, 1, "the intercept fired: the chain went through the io, once");
      assert.ok(d.err instanceof ProcessPoolRefusedError, "prove rejects: " + String(d.err));
      assert.deepEqual(
        d.err.refusals.map((r) => r.code),
        ["setpriv-writable"],
      );
      assert.deepEqual(vals(d.err.refusals[0]), {
        path: "/usr/bin",
        kind: "directory",
        owner: 2001,
        mode: "755",
      });
      // The probe is the first run of setpriv with the host's four capabilities: it must not run on a chain a slot
      // could have written.
      assert.equal(d.log.includes("probe-setpriv"), false, "no probe: " + d.log.join(","));
      assert.deepEqual(d.log, [], "no helper, no scan, no spawn: " + d.log.join(","));
      assert.deepEqual(d.calls, [], "spawn was never called");
    },
  );

  test(
    "a chain that could not be read: host-file-unreadable alone, and no probe",
    UNGATED_6C,
    async () => {
      const { driveProve } = await loadUidProofHelpers();
      const chainReads = { n: 0 };
      const d = await driveProve({
        chain: { k: "unreadable", path: "/usr", errno: "EACCES" },
        chainReads,
      });
      assert.equal(chainReads.n, 1, "the chain went through the io");
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      assert.deepEqual(
        d.err.refusals.map((r) => r.code),
        ["host-file-unreadable"],
      );
      assert.equal(d.log.includes("probe-setpriv"), false, "no probe: " + d.log.join(","));
      assert.deepEqual(d.calls, []);
    },
  );

  // setpriv is read for its chain only when the binary reads executable; a missing file would otherwise be
  // reported twice (setpriv-absent and an unreadable /usr/bin/setpriv), and the probe would run what is not there.
  for (const [name, binary] of [
    ["absent", { k: "absent" }],
    ["not-regular", { k: "ok", v: "not-regular" }],
    ["not-executable", { k: "ok", v: "not-executable" }],
  ] as const) {
    test(
      "a setpriv that is " +
        name +
        ": setpriv-absent alone, no chain read, no probe, no helper and no spawn",
      UNGATED_6C,
      async () => {
        const { driveProve } = await loadUidProofHelpers();
        const chainReads = { n: 0 };
        const d = await driveProve({ binary, chainReads });
        assert.ok(d.err instanceof ProcessPoolRefusedError, "prove rejects: " + String(d.err));
        assert.deepEqual(
          d.err.refusals.map((r) => r.code),
          ["setpriv-absent"],
        );
        assert.equal(chainReads.n, 0, "no chain is read through a binary that is not there to run");
        assert.equal(d.log.includes("probe-setpriv"), false, "no probe: " + d.log.join(","));
        assert.deepEqual(d.log, [], "no helper, no scan, no spawn: " + d.log.join(","));
        assert.deepEqual(d.calls, [], "spawn was never called");
      },
    );
  }

  test(
    "a setpriv whose binary reading failed: host-file-unreadable alone, no chain read, no probe",
    UNGATED_6C,
    async () => {
      const { driveProve } = await loadUidProofHelpers();
      const chainReads = { n: 0 };
      const d = await driveProve({
        binary: { k: "unreadable", path: "/usr/bin/setpriv", errno: "EACCES" },
        chainReads,
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, "prove rejects: " + String(d.err));
      assert.deepEqual(
        d.err.refusals.map((r) => r.code),
        ["host-file-unreadable"],
      );
      assert.equal(chainReads.n, 0);
      assert.equal(d.log.includes("probe-setpriv"), false);
    },
  );

  test(
    "a chain that passes is read once and the probe runs once; a refused chain sorts before the other statics' refusals",
    UNGATED_6C,
    async () => {
      const { driveProve, ok, link, RANGE, SETPRIV_CHAIN_OK } = await loadUidProofHelpers();
      const badStatics = {
        uidMap: ok([{ inside: 0, outside: 0, count: RANGE.uidBase + RANGE.slots }]),
        tmpdir: ok([link("/srv/tmp", 0, 0o1777), link("/srv"), link("/")]),
      };
      const chainReads = { n: 0 };
      const pass = await driveProve({ statics: badStatics, chainReads });
      assert.equal(chainReads.n, 1);
      assert.ok(pass.err instanceof ProcessPoolRefusedError, String(pass.err));
      assert.deepEqual(
        pass.err.refusals.map((r) => r.code),
        ["uid-range", "uid-tmp-writable"],
      );
      assert.equal(pass.log.filter((l) => l === "probe-setpriv").length, 1, "the probe ran once");

      const both = await driveProve({
        statics: badStatics,
        chain: ok(SETPRIV_CHAIN_OK.map((l) => (l.path === "/" ? owned("/", 1000, l.mode) : l))),
      });
      assert.ok(both.err instanceof ProcessPoolRefusedError, String(both.err));
      assert.deepEqual(
        both.err.refusals.map((r) => r.code),
        ["setpriv-writable", "uid-range", "uid-tmp-writable"],
        "catalogue order",
      );
      assert.equal(both.log.includes("probe-setpriv"), false, "no probe on the refused chain");
    },
  );
});

describe("the proof checks what the programs load before it probes setpriv", () => {
  const reads = (rs: [string, string | undefined][]): string[] => rs.map(([what]) => what);
  test("the list is read after the chain and before the probe", UNGATED_6C, async () => {
    const { driveProve } = await loadUidProofHelpers();
    const setprivReads: [string, string | undefined][] = [];
    await driveProve({ setprivReads });
    assert.deepEqual(reads(setprivReads), ["binary", "chain", "programs", "probe"]);
    assert.equal(setprivReads[2]?.[1], "/usr/bin/setpriv");
  });

  const faults = [
    [
      "a library open to its group",
      {
        k: "ok",
        v: [{ program: "/usr/bin/cat", path: "/usr/lib/libc.so.6", uid: 0, mode: 0o100775 }],
      },
      "uid-program-writable",
    ],
    [
      "a list that cannot be had",
      { k: "unlisted", program: "/usr/bin/env", status: "exit 1" },
      "uid-program-unlisted",
    ],
    [
      "a path that cannot be read",
      { k: "unreadable", path: "/etc/ld.so.cache", errno: "EACCES" },
      "host-file-unreadable",
    ],
  ] as const;
  for (const [what, programs, code] of faults) {
    test(what + ": " + code + " alone, no probe, no helper and no spawn", UNGATED_6C, async () => {
      const { driveProve } = await loadUidProofHelpers();
      const setprivReads: [string, string | undefined][] = [];
      const d = await driveProve({ programs, setprivReads });
      assert.ok(d.err instanceof ProcessPoolRefusedError, "prove rejects: " + String(d.err));
      assert.deepEqual(
        d.err.refusals.map((r) => r.code),
        [code],
      );
      assert.deepEqual(reads(setprivReads), ["binary", "chain", "programs"]);
      assert.deepEqual(d.log, [], "no probe, no helper, no scan: " + d.log.join(","));
      assert.deepEqual(d.calls, []);
    });
  }

  test("a refused chain of setpriv runs no loader", UNGATED_6C, async () => {
    const { driveProve, ok, SETPRIV_CHAIN_OK } = await loadUidProofHelpers();
    const setprivReads: [string, string | undefined][] = [];
    const chain = ok(SETPRIV_CHAIN_OK.map((l) => (l.path === "/usr" ? { ...l, uid: 2001 } : l)));
    const d = await driveProve({ chain, setprivReads });
    assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
    assert.deepEqual(reads(setprivReads), ["binary", "chain"]);
  });
});

describe("6c.R09 the helper is started with the launcher preset's range, once, before anything else", () => {
  test(
    "the helper's argv ends with the program's words, the preset's uidBase and slots and the options' id",
    UNGATED_6C,
    async () => {
      const { driveProve, RANGE } = await loadUidProofHelpers();
      const { SETPRIV } = await import("../src/process/uid.ts");
      for (const slots of [2, RANGE.slots]) {
        const argvs: (readonly string[])[] = [];
        const io = {
          spawn(argv: readonly string[]) {
            argvs.push(argv);
            return {
              pid: 4_194_301,
              stdin: { write() {}, end() {} },
              lines: (async function* () {})(),
              exited: Promise.resolve({ code: 1, signal: null }),
              kill() {},
            };
          },
          status: () => undefined,
          startTime: () => undefined,
        };
        const d = await driveProve({ maxProcesses: slots, helper: { io: io as never } });
        assert.equal(
          argvs.length,
          1,
          "the helper's spawn went through the io once (slots " + String(slots) + ")",
        );
        assert.ok(
          d.err instanceof ProcessPoolRefusedError,
          "a helper that exits at once is a refusal: " + String(d.err),
        );
        assert.equal(d.err.refusals[0]?.code, "helper-start");
        const o = d.startOptions[0];
        assert.ok(o !== undefined, "startHelper was called");
        const preset = d.launcher.preset;
        assert.equal(preset?.k, "uid");
        if (preset?.k !== "uid") return;
        assert.deepEqual(o.range, preset.range, "the helper's range is the preset's");
        assert.equal(o.range.slots, slots);
        assert.equal(o.node, d.launcher.node);
        assert.equal(o.root, d.launcher.root);
        const argv = argvs[0] ?? [];
        assert.equal(argv[0], SETPRIV, "the helper runs under setpriv");
        assert.deepEqual(argv.slice(-5), [
          "restact-helper",
          "1",
          String(preset.range.uidBase),
          String(preset.range.slots),
          o.id,
        ]);
        assert.deepEqual(d.calls, [], "no slot process was started");
      }
    },
  );
});

describe("6c.R10 no slot process is spawned before startHelper has resolved to a Helper", () => {
  test(
    "a helper that takes 60 ms to start is resolved before the first spawn and before onSpawn",
    UNGATED_6C,
    async () => {
      const { driveProve } = await loadUidProofHelpers();
      const { SETPRIV } = await import("../src/process/uid.ts");
      const d = await driveProve({ helperDelayMs: 60 });
      assert.ok(d.err !== undefined, "the stand-in canary exits, so the proof rejects");
      const resolved = d.log.indexOf("helper-resolved");
      const spawned = d.log.indexOf("spawn");
      assert.ok(resolved >= 0, "the helper resolved: " + d.log.join(","));
      assert.ok(
        spawned >= 0,
        "the interception of spawn fired, so a canary was started: " + d.log.join(","),
      );
      assert.ok(resolved < spawned, "the helper resolved first: " + d.log.join(","));
      assert.ok(
        d.log.indexOf("scan") > resolved && d.log.indexOf("scan") < spawned,
        "scan, after the helper and before the canary: " + d.log.join(","),
      );
      assert.equal(d.calls[0]?.file, SETPRIV, "the canary runs under setpriv");
      assert.equal(d.helper?.closes(), 1, "the helper is closed when the proof ends");
    },
  );

  test(
    "a helper that fails to start leaves no spawn, no scan and no onSpawn",
    UNGATED_6C,
    async () => {
      const { driveProve, helperStart } = await loadUidProofHelpers();
      const d = await driveProve({ helper: { refusal: helperStart("timeout", "hello") } });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      assert.deepEqual(
        d.err.refusals.map((r) => r.code),
        ["helper-start"],
      );
      assert.ok(d.log.includes("helper-resolved"), "the injected startHelper was reached");
      assert.deepEqual(d.calls, []);
      assert.equal(d.log.includes("onSpawn"), false);
      assert.equal(d.log.includes("scan"), false, "no scan before a helper is there to count out");
    },
  );
});

describe("6c.R27 a host that is not root but holds the four capabilities is judged as root is", () => {
  test(
    "a uid 1000 host owning its tmp directory passes the static gate: the helper starts and a canary is spawned",
    UNGATED_6C,
    async () => {
      const { driveProve, ok, link, nonRootHost, HOST_PID } = await loadUidProofHelpers();
      const d = await driveProve({
        readings: { status: ok(nonRootHost(1000, HOST_PID)) },
        statics: { tmpdir: ok([link("/srv/tmp", 1000, 0o700), link("/srv"), link("/")]) },
      });
      // The intercepts fired: the helper resolved through the injected io and the spawn was the stub's.
      assert.ok(d.log.includes("helper-resolved"), "the helper started: " + d.log.join(","));
      assert.ok(d.log.includes("spawn"), "a canary was started: " + d.log.join(","));
      const refusals = d.err instanceof ProcessPoolRefusedError ? d.err.refusals : [];
      assert.deepEqual(
        refusals.filter((r) => r.code === "uid-capabilities" || r.code === "uid-range"),
        [],
      );
    },
  );

  // Negative: setpriv inherits only the ambient set from a host that is not uid 0, so a host whose CapEff reads the four
  // and CapAmb reads none would start a helper that cannot change a uid; the static gate refuses before anything runs.
  test(
    "a uid 1000 host with the four effective and no ambient capability is uid-capabilities, with no helper and no spawn",
    UNGATED_6C,
    async () => {
      const { driveProve, ok, link, nonRootHost, HOST_PID } = await loadUidProofHelpers();
      const d = await driveProve({
        readings: { status: ok({ ...nonRootHost(1000, HOST_PID), capAmb: 0n }) },
        statics: { tmpdir: ok([link("/srv/tmp", 1000, 0o700), link("/srv"), link("/")]) },
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, "prove rejects: " + String(d.err));
      assert.deepEqual(d.err.refusals, [
        {
          code: "uid-capabilities",
          values: {
            uid: 1000,
            missing: "CAP_KILL,CAP_SETGID,CAP_SETUID,CAP_SETPCAP",
            capEff: "00000000000001e0",
            capAmb: "0000000000000000",
          },
        },
      ]);
      // The interception fired: the step before the helper ran, and nothing after it did.
      assert.ok(
        d.log.includes("probe-setpriv"),
        "the interception fired, the first step ran: " + d.log.join(","),
      );
      assert.deepEqual(
        d.log.filter((l) => l !== "probe-setpriv"),
        [],
        "no helper, no scan, no spawn: " + d.log.join(","),
      );
      assert.deepEqual(d.calls, [], "spawn was never called");
    },
  );

  // Negative: a host whose own uid is in the range would signal and be signalled by a slot; nothing starts.
  test(
    "a host whose uid is inside the range is uid-range for that id, with no helper and no spawn",
    UNGATED_6C,
    async () => {
      const { driveProve, ok, link, nonRootHost, HOST_PID, RANGE } = await loadUidProofHelpers();
      const id = RANGE.uidBase + 1;
      const d = await driveProve({
        readings: { status: ok(nonRootHost(id, HOST_PID)) },
        statics: { tmpdir: ok([link("/srv/tmp", id, 0o700), link("/srv"), link("/")]) },
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, "prove rejects: " + String(d.err));
      assert.deepEqual(d.err.refusals, [
        { code: "uid-range", values: { id, place: "the host's own uid", fitUidBase: 98304 } },
      ]);
      assert.ok(
        d.log.includes("probe-setpriv"),
        "the interception fired, the first step ran: " + d.log.join(","),
      );
      assert.deepEqual(
        d.log.filter((l) => l !== "probe-setpriv"),
        [],
        "no helper, no scan, no spawn: " + d.log.join(","),
      );
      assert.deepEqual(d.calls, [], "spawn was never called");
    },
  );
});

describe("6c.R11 under uid no bubblewrap step is reached", () => {
  test(
    "a canary that said hello and was found reaches its state step with no init to read: its reader starts, no bwrap-* refusal, and no wait for a child-pid",
    UNGATED_6C,
    async () => {
      const { driveProve } = await loadUidProofHelpers();
      const t0 = Date.now();
      const d = await driveProve({
        canary: true,
        // The canary answers its state ask, so the proof goes on to start the host's reader as a second process.
        stateReport: { k: "state", env: [], fds: [{ fd: 100, open: false }], limits: "" },
      });
      const took = Date.now() - t0;
      assert.ok(
        d.log.includes("procEntries"),
        "the canary was found through the io: " + d.log.join(","),
      );
      assert.ok(d.err instanceof ProcessPoolRefusedError, "the proof rejects: " + String(d.err));
      const codes = d.err.refusals.map((r) => r.code);
      // The canary was identified (its status and start time came from the io), so the proof reached the state step, whose
      // reader is the second process started: the proof was not lost at identify.
      assert.deepEqual(
        codes.filter((c) =>
          ["proof-identity", "proof-canary-lost", "uid-state", "host-file-unreadable"].includes(c),
        ),
        [],
        "the canary passed identify: " + codes.join(","),
      );
      assert.ok(
        d.calls.length >= 2 && d.calls[1]?.args.some((a) => a.includes("extra=")) === true,
        "the state step's reader was started as the second process: " +
          JSON.stringify(d.calls.map((c) => c.args.slice(-2))),
      );
      // The proof plants descriptor 100, asks for it and judges it: a report on it alone leaves only the limits, which
      // this canary's empty text fails.
      const stdio = d.calls[0]?.options.stdio as unknown[] | undefined;
      assert.equal(typeof stdio?.[100], "number", "planted");
      const probe = encodeProbe({ k: "report", fds: [100] });
      assert.ok(probe.ok);
      assert.deepEqual(d.sent, [Buffer.from(probe.bytes)], "the one probe asks for 100 alone");
      assert.deepEqual(codes, ["proof-limits"]);
      assert.deepEqual(
        codes.filter((c) => c.startsWith("bwrap-")),
        [],
        "judgeInit and endBubblewrap are never reached: " + codes.join(","),
      );
      // identifyInit polls a status stream for 2 s before it refuses; a uid canary has none to wait for.
      assert.ok(took < 1_500, "the rejection came after " + String(took) + " ms");
    },
  );

  test(
    "a canary that reports descriptor 100 open is refused by the child's read",
    UNGATED_6C,
    async () => {
      const { driveProve } = await loadUidProofHelpers();
      const d = await driveProve({
        canary: true,
        stateReport: { k: "state", env: [], fds: [{ fd: 100, open: true }], limits: "" },
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, "the proof rejects: " + String(d.err));
      assert.deepEqual(
        d.err.refusals.filter((r) => r.code === "proof-descriptors").map((r) => r.values),
        [{ descriptor: 100, read: "child" }],
      );
    },
  );
});

describe("6c.R12 the pids.max check counts the helper under the uid preset", () => {
  const ok = <T>(v: T) => ({ k: "ok", v }) as const;
  const level = (pidsMax: number) => ({
    path: "/svc",
    controllers: ok<true>(true),
    pidsMax: ok(pidsMax),
    pidsCurrent: ok(0),
    memoryMax: ok("max" as const),
    memoryCurrent: ok(MIB),
    memoryStat: ok({ inactiveFile: 0 }),
    oomGroup: ok(0 as const),
  });
  const rd = (pidsMax: number): StaticReadings => ({
    platform: "linux",
    hostPid: 4242,
    status: ok({
      pid: 4242,
      ppid: 1,
      threads: 1,
      uid: [0, 0, 0, 0],
      gid: [0, 0, 0, 0],
      capInh: 0n,
      capPrm: 0n,
      capEff: 0x1e0n,
      capBnd: 0n,
      capAmb: 0n,
      groups: [],
      noNewPrivs: 0,
      nspid: [4242],
    } as Status),
    meminfo: ok({ memAvailable: 64 * 1024 * MIB }),
    cgroup: ok([level(pidsMax)]),
  });
  const base = {
    memoryLimitBytes: L,
    maxProcesses: 3,
    taskLimit: 32,
    maxQueuedBytes: 256 * MIB,
    reach: "test",
    node: "/usr/bin/node",
    root: "/opt/restact",
  };
  const uid = async (): Promise<StaticInput> => {
    const { goodStatics, SETPRIV_VERSION, SETPRIV_CHAIN_OK, PROGRAMS_OK } =
      await loadUidProofHelpers();
    return {
      ...base,
      preset: {
        k: "uid",
        statics: goodStatics({ uidBase: 100000, slots: 3 }),
        binary: ok("executable"),
        chain: ok(SETPRIV_CHAIN_OK),
        programs: PROGRAMS_OK,
        probe: { ok: true, version: SETPRIV_VERSION },
      },
    } as unknown as StaticInput;
  };
  const pids = (rs: readonly Refusal[]) => rs.filter((r) => r.code === "cgroup-pids");

  test("3 slots and the helper at 32 tasks need 4 x 33 = 132: a level of 131 refuses, 132 passes", async () => {
    const input = await uid();
    const low = pids(evaluateStatic(rd(131), input));
    assert.equal(low.length, 1, "131 pids refuse under the uid preset");
    assert.equal(low[0]?.values["needed"], 132);
    assert.equal(low[0]?.values["maxProcesses"], 3);
    assert.deepEqual(pids(evaluateStatic(rd(132), input)), [], "132 pids pass");
  });

  test("a figure the refusal offers for maxProcesses leaves room for the helper as well", async () => {
    const input = await uid();
    const hit = pids(evaluateStatic(rd(120), input))[0];
    assert.ok(hit !== undefined, "120 pids refuse");
    const fit = hit.values["fitMaxProcesses"];
    if (fit !== undefined)
      assert.ok((Number(fit) + 1) * 33 <= 120, "fitMaxProcesses " + String(fit));
  });

  test("with no preset, maxProcesses x (taskLimit + 1) = 99: a level of 120 passes and a level of 98 refuses", () => {
    assert.deepEqual(pids(evaluateStatic(rd(120), base as unknown as StaticInput)), []);
    assert.deepEqual(
      pids(evaluateStatic(rd(98), base as unknown as StaticInput)).map((r) => r.values["needed"]),
      [99],
    );
  });
});

describe("6c.R13 a kill or close the helper refused during the proof rejects it and leaves the range read again", () => {
  test(
    "a kill refusal at the end of a failed proof: the close still runs, the range is read after it, and the rejection holds helper-start",
    UNGATED_6C,
    async () => {
      const { driveProve, helperStart, RANGE } = await loadUidProofHelpers();
      const d = await driveProve({
        canary: true,
        helperKill: helperStart("exit 1", "kill"),
        // The scans before the canary find nothing; the one of the whole range after the cleanup finds a process the sweep
        // did not reach. The fixture keys on the span asked, so a per-start scan of one id is not a second range read.
        holders: ({ lo, hi, n }) =>
          lo === RANGE.uidBase && hi === RANGE.uidBase + RANGE.slots && n >= 2 ? [7777] : [],
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      assert.ok(
        d.helper !== undefined && d.helper.kills.length >= 1,
        "the helper was asked to kill the canary's slot: " + d.log.join(","),
      );
      assert.ok(
        d.helper.kills.every((s) => s >= 0 && s < 3),
        "only slots of the range: " + d.helper.kills.join(","),
      );
      const close = d.log.lastIndexOf("close");
      assert.ok(
        close > d.log.indexOf("kill " + String(d.helper.kills[0])),
        "the close came after the kill: " + d.log.join(","),
      );
      assert.ok(
        d.log.lastIndexOf("scan") > close,
        "the range was read again after the close: " + d.log.join(","),
      );
      const wholeRange = d.holdersCalls.filter(
        (c) => c.lo === RANGE.uidBase && c.hi === RANGE.uidBase + RANGE.slots,
      );
      assert.ok(
        wholeRange.length >= 2,
        "the range was read before the canary and after the cleanup",
      );
      const steps = d.err.refusals.flatMap((r) =>
        r.code === "helper-start" ? [String(r.values["step"])] : [],
      );
      assert.ok(
        steps.includes("kill"),
        "the refusal of the kill is in the rejection: " +
          d.err.refusals.map((r) => r.code).join(","),
      );
      assert.equal(d.helper.abandons(), 0, "a proof that holds no uid-range-busy does not abandon");
    },
  );

  test(
    "a range another pool holds: uid-range-busy alone, the helper abandoned, no kill and no close, so no close refusal can join it",
    UNGATED_6C,
    async () => {
      const { driveProve, helperStart, holding, RANGE } = await loadUidProofHelpers();
      const d = await driveProve({
        // A close that would refuse: the proof must never ask for it.
        helperClose: helperStart("timeout", "close"),
        holders: () => [9999],
        status: (pid) => holding(pid, RANGE.uidBase + 1),
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      assert.deepEqual(
        d.err.refusals.map((r) => r.code),
        ["uid-range-busy"],
        "its refusal alone",
      );
      assert.equal(d.helper?.closes(), 0, "no end of file: " + d.log.join(","));
      assert.deepEqual(d.helper?.kills, [], "no kill line: " + d.log.join(","));
      assert.equal(d.helper?.abandons(), 1, "the helper was abandoned once: " + d.log.join(","));
      assert.equal(d.calls.length, 0, "no canary was started");
    },
  );
});

describe("6c.R26 a proof that fails with uid-range-busy after it used a slot sends the helper no kill line (R2-S1)", () => {
  // Only the first claim is reachable with a stand-in canary (a later one needs a whole proof), so the busy refusal is
  // thrown from onSpawn, after slot 0 is used and its canary is spawned and unreaped. The proof decides by the refusal
  // it holds, wherever the claim of slot k raised it, and 6c.E25 and 6c.E26 pin reapUid with several slots used.
  const busy = (): Error =>
    refuse([{ code: "uid-range-busy", values: { ids: "unreadable", pids: "9999" } }]);

  test(
    "no kill, no close: the helper is abandoned, the unreaped canary's group gets its SIGKILL, and the used id is read afterwards",
    UNGATED_6C,
    async () => {
      const { driveProve, FAKE_PID, RANGE } = await loadUidProofHelpers();
      const d = await driveProve({ canary: true, onSpawnThrows: busy() });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      assert.equal(
        d.log.filter((l) => l === "onSpawn").length,
        1,
        "slot 0 was used: " + d.log.join(","),
      );
      assert.deepEqual(
        d.helper?.kills,
        [],
        "no kill line, not even for the slot it used: " + d.log.join(","),
      );
      assert.equal(d.helper?.closes(), 0, "no end of file");
      assert.equal(d.helper?.abandons(), 1, "abandoned once");
      assert.ok(
        d.signals.some((s) => s.pid === -FAKE_PID && s.signal === "SIGKILL"),
        "the host's own unreaped group got its SIGKILL: " + JSON.stringify(d.signals),
      );
      // After the first read of the range and slot 0's own per-start read, each read is of a used id alone.
      const after = d.holdersCalls.slice(2);
      assert.ok(after.length >= 1, "the used id was read again: " + JSON.stringify(d.holdersCalls));
      assert.deepEqual(
        after.filter((c) => c.lo !== RANGE.uidBase || c.hi !== RANGE.uidBase),
        [],
        "only slot 0's id: " + JSON.stringify(d.holdersCalls),
      );
      assert.ok(
        d.log.lastIndexOf("scan") > d.log.indexOf("abandon"),
        "the read came after the abandon: " + d.log.join(","),
      );
    },
  );

  test(
    "a process left on the used id fails the proof: proof-end names it beside uid-range-busy, and still no kill line",
    UNGATED_6C,
    async () => {
      const { driveProve, RANGE } = await loadUidProofHelpers();
      const d = await driveProve({
        canary: true,
        onSpawnThrows: busy(),
        // The per-start read of slot 0 (its first) finds nothing; the reads after the abandon find a survivor.
        holders: ({ lo, hi, n }) =>
          lo === RANGE.uidBase && hi === RANGE.uidBase && n >= 2 ? [5555] : [],
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      const codes = d.err.refusals.map((r) => r.code);
      assert.ok(codes.includes("uid-range-busy"), codes.join(","));
      const end = d.err.refusals.find((r) => r.code === "proof-end");
      assert.ok(end !== undefined, "fails closed with proof-end: " + codes.join(","));
      assert.equal(vals(end)["pid"], 5555);
      assert.deepEqual(d.helper?.kills, [], "no kill line: " + d.log.join(","));
      assert.equal(d.helper?.closes(), 0);
    },
  );
});

describe("6c.R14 the range scan runs after the helper starts, as its own refusal, and does not count the helper itself", () => {
  test(
    "a pid of another process in the range is uid-range-busy alone, naming it and the id it holds; the helper is abandoned and nothing spawns",
    UNGATED_6C,
    async () => {
      const { driveProve, holding, RANGE } = await loadUidProofHelpers();
      const held = RANGE.uidBase + 1;
      const d = await driveProve({
        // The whole-range scan's first call only: the per-start scan of (base, base) is its own span and finds nothing.
        holders: ({ lo, hi, n }) =>
          lo === RANGE.uidBase && hi === RANGE.uidBase + RANGE.slots && n === 1 ? [9999] : [],
        status: (pid) => holding(pid, held),
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      assert.deepEqual(
        d.err.refusals.map((r) => r.code),
        ["uid-range-busy"],
        "its refusal alone",
      );
      const v = (d.err.refusals[0]?.values ?? {}) as Record<string, unknown>;
      assert.ok(
        /(^|\D)9999(\D|$)/.test(String(v["pids"])),
        "the pid is named: " + JSON.stringify(v),
      );
      assert.equal(
        v["ids"],
        String(held),
        "the id the process holds is named: " + JSON.stringify(v),
      );
      assert.deepEqual(
        d.holdersCalls[0],
        { lo: RANGE.uidBase, hi: RANGE.uidBase + RANGE.slots },
        "the scan covers the slots and the spare",
      );
      assert.ok(
        d.log.indexOf("scan") > d.log.indexOf("helper-resolved"),
        "after the helper: " + d.log.join(","),
      );
      assert.equal(d.helper?.abandons(), 1, "the helper was abandoned once");
      assert.equal(d.helper?.closes(), 0, "no end of file was sent");
      assert.deepEqual(
        d.helper?.kills,
        [],
        "no slot was killed: the range holds another pool's process",
      );
      assert.equal(d.calls.length, 0);
    },
  );

  test(
    "the helper's own pid holding the spare is no holder: the proof goes on to its first canary",
    UNGATED_6C,
    async () => {
      const { driveProve, holding, RANGE } = await loadUidProofHelpers();
      const spare = RANGE.uidBase + RANGE.slots;
      // The fake helper's pid is 4194302; the scan reports it, as the real scan reports the helper holding the spare id.
      const d = await driveProve({
        holders: ({ lo, hi, n }) =>
          lo === RANGE.uidBase && hi === RANGE.uidBase + RANGE.slots && n === 1 ? [4_194_302] : [],
        status: (pid) => holding(pid, spare),
      });
      assert.ok(
        d.calls.length >= 1,
        "a canary was started, so the scan did not refuse: " + d.log.join(","),
      );
      assert.ok(
        !(d.err instanceof ProcessPoolRefusedError) ||
          !d.err.refusals.some((r) => r.code === "uid-range-busy"),
        "no uid-range-busy for the helper itself",
      );
    },
  );

  test(
    "the helper's pid holding a slot id is busy: only the spare is the helper's",
    UNGATED_6C,
    async () => {
      const { driveProve, holding, RANGE } = await loadUidProofHelpers();
      const d = await driveProve({
        holders: ({ lo, hi, n }) =>
          lo === RANGE.uidBase && hi === RANGE.uidBase + RANGE.slots && n === 1 ? [4_194_302] : [],
        status: (pid) => holding(pid, RANGE.uidBase),
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      assert.deepEqual(
        d.err.refusals.map((r) => r.code),
        ["uid-range-busy"],
      );
      assert.equal(vals(d.err.refusals[0])["pids"], "4194302");
      assert.equal(vals(d.err.refusals[0])["ids"], String(RANGE.uidBase));
      assert.equal(d.calls.length, 0, "no canary was started");
    },
  );
});

describe("6c.R18 the scan reads each holder through the io: a gone process is no holder, any other failed read is one", () => {
  test(
    "ENOENT and ESRCH are gone and the proof goes on; EACCES, EIO and an unparseable text are busy with the id 'unreadable'",
    UNGATED_6C,
    async () => {
      const { driveProve, errnoError, RANGE } = await loadUidProofHelpers();
      // Five proofs, each stopped at its first canary or its scan: no process starts.
      const cases: [string, (pid: number) => never | undefined, boolean][] = [
        [
          "ENOENT",
          () => {
            throw errnoError("ENOENT");
          },
          false,
        ],
        [
          "ESRCH",
          () => {
            throw errnoError("ESRCH");
          },
          false,
        ],
        [
          "EACCES",
          () => {
            throw errnoError("EACCES");
          },
          true,
        ],
        [
          "EIO",
          () => {
            throw errnoError("EIO");
          },
          true,
        ],
        ["unparseable", () => undefined, true],
      ];
      for (const [name, status, busy] of cases) {
        const d = await driveProve({
          // The whole-range scan only: the per-start scan (R19) does not read status, so it must not see this pid.
          holders: ({ lo, hi, n }) =>
            lo === RANGE.uidBase && hi === RANGE.uidBase + RANGE.slots && n === 1 ? [9999] : [],
          status: status as never,
        });
        const refused =
          d.err instanceof ProcessPoolRefusedError &&
          d.err.refusals.some((r) => r.code === "uid-range-busy");
        assert.equal(refused, busy, name + ": uid-range-busy is " + String(busy));
        if (busy && d.err instanceof ProcessPoolRefusedError) {
          const v = vals(d.err.refusals.find((r) => r.code === "uid-range-busy"));
          assert.equal(v["ids"], "unreadable", name + ": " + JSON.stringify(v));
          assert.equal(v["pids"], "9999", name);
        } else {
          assert.ok(d.calls.length >= 1, name + ": a canary was started, so the scan went on");
        }
      }
    },
  );
});

describe("6c.R19 the per-start scan: a slot's id held at its start is uid-range-busy before the spawn", () => {
  test(
    "the range scan finds nothing and slot 0's id is held by 4242: uid-range-busy alone with ids and pids, no spawn, one abandon",
    UNGATED_6C,
    async () => {
      const { driveProve, RANGE } = await loadUidProofHelpers();
      const d = await driveProve({
        // The keys are the spans asked: the whole range is clear and the one id of slot 0 is held.
        holders: ({ lo, hi }) => (lo === RANGE.uidBase && hi === RANGE.uidBase ? [4242] : []),
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      assert.deepEqual(
        d.err.refusals.map((r) => r.code),
        ["uid-range-busy"],
        "its refusal alone",
      );
      assert.deepEqual(d.err.refusals[0]?.values, {
        ids: String(RANGE.uidBase),
        pids: "4242",
      });
      // The interception fired: the per-start scan went through the io, once, for the one id.
      assert.ok(
        d.holdersCalls.some((c) => c.lo === RANGE.uidBase && c.hi === RANGE.uidBase),
        "the io was asked for slot 0's id: " + JSON.stringify(d.holdersCalls),
      );
      assert.equal(d.calls.length, 0, "no slot process was started");
      assert.equal(d.helper?.abandons(), 1, "the helper was abandoned once");
      assert.equal(d.helper?.closes(), 0);
      assert.deepEqual(d.helper?.kills, []);
    },
  );
});

describe("6c.R20 paths of the proof's end and identity that the fakes reach", () => {
  test(
    "a holder left in the range after the cleanup is proof-end naming its pid",
    UNGATED_6C,
    async () => {
      const { driveProve, RANGE } = await loadUidProofHelpers();
      const d = await driveProve({
        canary: true,
        holders: ({ lo, hi, n }) =>
          lo === RANGE.uidBase && hi === RANGE.uidBase + RANGE.slots && n >= 2 ? [7777] : [],
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      const end = d.err.refusals.find((r) => r.code === "proof-end");
      assert.ok(
        end !== undefined,
        "proof-end is in the rejection: " + d.err.refusals.map((r) => r.code).join(","),
      );
      assert.equal(end.values["pid"], 7777);
      assert.equal(end.values["check"], "uid");
    },
  );

  test(
    "a kill the helper does not answer rejects the proof, and each spawn still unreaped gets its group SIGKILL",
    UNGATED_6C,
    async () => {
      const { driveProve, FAKE_PID } = await loadUidProofHelpers();
      const stop = new Error("restact-test: stop at the first spawn");
      const d = await driveProve({ canary: true, helperKillThrows: true, onSpawnThrows: stop });
      assert.equal(d.err, stop, "the proof's own failure is the rejection: " + String(d.err));
      assert.ok(
        d.helper !== undefined && d.helper.kills.length >= 1,
        "the kill was asked: " + d.log.join(","),
      );
      assert.equal(d.helper.closes(), 1, "the close still runs after a kill that threw");
      assert.ok(
        d.signals.some((s) => s.pid === -FAKE_PID && s.signal === "SIGKILL"),
        "the unreaped canary's group got its SIGKILL: " + JSON.stringify(d.signals),
      );
    },
  );

  test(
    "a kill that throws does not replace the proof's refusal: the rejection is the canary's refusal",
    UNGATED_6C,
    async () => {
      const { driveProve } = await loadUidProofHelpers();
      const d = await driveProve({ canary: true, helperKillThrows: true });
      assert.ok(
        d.err instanceof ProcessPoolRefusedError,
        "a refusal list, not the kill's error: " + String(d.err),
      );
      assert.ok(d.helper !== undefined && d.helper.kills.length >= 1, "the kill was asked");
      assert.equal(d.helper.closes(), 1);
    },
  );

  test(
    "a canary whose status shows uid 0 is uid-state with the failing check",
    UNGATED_6C,
    async () => {
      const { driveProve, holding } = await loadUidProofHelpers();
      const d = await driveProve({
        canary: true,
        status: (pid) => holding(pid, 0),
      });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      const bad = d.err.refusals.find((r) => r.code === "uid-state");
      assert.ok(
        bad !== undefined,
        "uid-state is in the rejection: " + d.err.refusals.map((r) => r.code).join(","),
      );
      assert.equal(bad.values["process"], "canary");
      assert.equal(bad.values["check"], "uid-real");
      assert.equal(bad.values["got"], "0");
    },
  );

  test(
    "a helper that exits when the first canary is reported is helper-start (exit), and no second canary starts",
    UNGATED_6C,
    async () => {
      const { driveProve } = await loadUidProofHelpers();
      const d = await driveProve({ canary: true, helperExitsAtFirstSpawn: true });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      const exit = d.err.refusals.find(
        (r) => r.code === "helper-start" && r.values["step"] === "exit",
      );
      assert.ok(
        exit !== undefined,
        "helper-start (exit) is in the rejection: " + d.err.refusals.map((r) => r.code).join(","),
      );
      assert.equal(vals(exit)["status"], "exit 1");
      assert.equal(
        d.log.filter((l) => l === "onSpawn").length,
        1,
        "one canary was reported: " + d.log.join(","),
      );
      assert.equal(d.calls.length, 1, "one spawn");
    },
  );
});

describe("6c.R21 #674 the helper's end of file to exit has one bound: the close's own (replyMs + 10 ms a slot)", () => {
  // The close itself decides: a slow exit inside its bound passes, and only a close that had to fall back to SIGKILL
  // fails, as the helper's own close refusal.
  test("a close that answers ok after 1.2 s adds no refusal", UNGATED_6C, async () => {
    const { driveProve } = await loadUidProofHelpers();
    const d = await driveProve({ helperCloseDelayMs: 1_200 });
    assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
    assert.equal(d.helper?.closes(), 1, "the close was asked: the interception fired");
    assert.deepEqual(
      d.err.refusals.filter((r) => r.code === "helper-start"),
      [],
      "no helper-start: " + d.err.refusals.map((r) => r.code).join(","),
    );
  });

  test(
    "a close that refused at step close rejects the proof with helper-start at step close",
    UNGATED_6C,
    async () => {
      const { driveProve, helperStart } = await loadUidProofHelpers();
      const d = await driveProve({ helperClose: helperStart("no exit", "close") });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      assert.equal(d.helper?.closes(), 1, "the close was asked: the interception fired");
      const r = d.err.refusals.find(
        (x) => x.code === "helper-start" && x.values["step"] === "close",
      );
      assert.ok(
        r !== undefined,
        "helper-start (close): " + d.err.refusals.map((x) => x.code).join(","),
      );
      assert.equal(vals(r)["status"], "no exit");
    },
  );

  test("a close that answers ok after 0.2 s adds no refusal", UNGATED_6C, async () => {
    const { driveProve } = await loadUidProofHelpers();
    const d = await driveProve({ helperCloseDelayMs: 200 });
    assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
    assert.equal(d.helper?.closes(), 1, "the close was asked: the interception fired");
    assert.deepEqual(
      d.err.refusals.filter((r) => r.code === "helper-start"),
      [],
      "no helper-start: " + d.err.refusals.map((r) => r.code).join(","),
    );
  });
});

describe("6c.R22 one order for the rejection's refusals and its message: the catalogue's", () => {
  test(
    "refusals are sorted as refuse() sorts them, and the message is refuse()'s text of them",
    UNGATED_6C,
    async () => {
      const { driveProve, helperStart } = await loadUidProofHelpers();
      // The canary's refusal (primary) and the helper's refused kill (the end's): two refusals to order.
      const d = await driveProve({ canary: true, helperKill: helperStart("exit 1", "kill") });
      assert.ok(d.err instanceof ProcessPoolRefusedError, String(d.err));
      const codes = d.err.refusals.map((r) => r.code);
      assert.ok(codes.length >= 2, "two refusals or more: " + codes.join(","));
      const catalogue = [...codes].sort(
        (a, b) => REFUSAL_CODES.indexOf(a) - REFUSAL_CODES.indexOf(b),
      );
      assert.deepEqual(codes, catalogue, "the refusals are in the catalogue's order");
      assert.equal(
        d.err.message,
        refuse(d.err.refusals).message,
        "the message names them in the same order",
      );
    },
  );
});

// ---- X5b.06: the extra reach targets through the real prove (ADR 0042 X5) ----------------------------------------
//
// No process starts: spawn is stubbed and every read of the preset is the io's. The stubbed canary answers as a limit
// shell that could search the directory. A real shell under a launcher that contains nothing would not show this: its
// refusals for the package files fill the 4,096 bytes of stderr that the host keeps.

test(
  "X5b.06 B2, no child: the first canary's shell is given the target, and its refusal of it refuses the pool",
  UNGATED_6C,
  async () => {
    const DIR = "/run/restact";
    const stderr =
      "restact-limit/1 refuse socket found=searchable path=" + DIR + "\nrestact-limit/1 end 1\n";
    const host = await hostFacts();
    const last = host.packageFiles.at(-1) as string;
    const refused = (
      name: string,
      err: unknown,
      calls: readonly { args: readonly string[] }[],
      lastFile: string,
    ) => {
      assert.ok(calls.length > 0, name + ": the intercept of spawn fired");
      assert.ok(err instanceof ProcessPoolRefusedError, name + ": " + String(err));
      assert.deepEqual(
        err.refusals.map((r) => [r.code, { ...(r.values as object) }]),
        [["reach-socket", { found: "searchable", path: DIR }]],
        name,
      );
      const args = calls[0]?.args ?? [];
      const at = args.indexOf("targets");
      assert.ok(at > 0, name + ": the first canary's shell has no target list");
      assert.deepEqual(args.slice(at - 1, at + 3), [lastFile, "targets", DIR, "--"], name);
    };
    const { driveProve, healthyReadings, stubSpawn } = await loadUidProofHelpers();
    const layout: SystemLayout = [
      { path: "/usr/bin", kind: "dir" },
      { path: "/usr/lib", kind: "dir" },
    ];
    const launchers = [
      {
        name: "bubblewrap",
        launcher: launcherFor(checkProcessOptions({}), host, layout),
        status: '{"child-pid":4194300}\n{"exit-code":3}\n',
      },
      {
        name: "operator",
        launcher: launcherFor(
          checkProcessOptions({ launcher: { argv: ["/usr/bin/env"] }, trustedLauncher: true }),
          host,
          [],
        ),
        status: undefined,
      },
    ];
    for (const c of launchers) {
      const stub = stubSpawn({
        log: [],
        stderr,
        exitCode: 3,
        ...(c.status === undefined ? {} : { status: c.status }),
      });
      const kills = spyKills(() => false);
      let err: unknown;
      try {
        err = await prove({
          memoryLimitBytes: L,
          taskLimit: 32,
          size: 2,
          maxProcesses: 9,
          maxQueuedBytes: 256 * MIB,
          reach: "test",
          launcher: c.launcher,
          extraReachTargets: [DIR],
          io: {
            readStatic: () => healthyReadings(),
            readBwrapBinary: () => ({ k: "ok", v: "executable" }) as never,
            probeBubblewrap: async () => ({ ok: true, version: "bubblewrap 0.9.0" }),
            readProgram: () => ({ k: "ok", v: "executable" }) as never,
          },
        }).then(
          () => undefined,
          (e: unknown) => e,
        );
      } finally {
        kills.restore();
        stub.restore();
      }
      refused(c.name, err, stub.calls, insidePath(last, host.root, c.launcher.root));
    }
    const uid = await driveProve({ targets: [DIR], stderr, exitCode: 3 });
    refused("uid", uid.err, uid.calls, last);
  },
);

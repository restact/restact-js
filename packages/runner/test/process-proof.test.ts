// Task 6a.7: the pure part of the startup proof (ADR 0024 section 6): the plan, the judges and the finder that decide
// from numbers and synthetic /proc entries. Nothing here starts a process, a worker or a timer. The tests that start
// canaries go below the marked line. Figures follow the 896 to 2688 MiB range: the control's stop and pass mark is
// ceil(1.25 L); the growers' band is ceil((L - 512 MiB) / 2) to L, compared in whole bytes; a grower's own stop is
// L + 16 MiB; the host compares the data row of its own /proc/<pid>/limits with the configured limit.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MEMORY_LIMIT, MIB } from "../src/process/options.ts";
import { type ProcLimits, parseLimits } from "../src/process/procfs.ts";
import {
  type CanaryPlan,
  findChild,
  goneFrom,
  judgeControl,
  judgeEnd,
  judgeGrower,
  judgeHold,
  judgeState,
  type ProcEntry,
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

// ============================== pure tests: no process, no worker, no timer ==============================

const L = MEMORY_LIMIT.min; // 896 MiB, the value every test of this block uses unless it says otherwise
const R = 512 * MIB; // the code range allowance of ADR 0024 section 5
const STEP = 16 * MIB; // the canary's growth step

const valuesOf = (r: Refusal | undefined): Record<string, unknown> => {
  assert.ok(r !== undefined, "a refusal was expected");
  return r.values as Record<string, unknown>;
};
// A value may be a number or a bigint: the tests compare what an operator reads.
const said = (v: unknown): string => String(v);
const passes = (r: Refusal | undefined) => assert.equal(r, undefined, JSON.stringify(r));
const refusesWith = (r: Refusal | undefined, code: RefusalCode): Record<string, unknown> => {
  assert.equal(r?.code, code, JSON.stringify(r));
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
  test("two growers sit at the limit and stop themselves at the limit plus 16 MiB (912 MiB)", () => {
    assert.equal(plan.growers.length, 2);
    for (const g of plan.growers) {
      assert.equal(g.role, "grower");
      assert.equal(g.dataBytes, L);
      assert.equal(g.stopBytes, 912 * MIB);
      assert.equal(g.loops, false);
    }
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
  test("at the default 1024 MiB the stops are 1280 MiB and 1040 MiB", () => {
    const d = planProof({ memoryLimitBytes: MEMORY_LIMIT.default, size: 2, maxProcesses: 3 });
    assert.equal(d.control.stopBytes, 1280 * MIB);
    assert.equal(d.growers[0].stopBytes, 1040 * MIB);
    assert.equal(d.growers[1].stopBytes, 1040 * MIB);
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
      assert.equal(p.growers[0].stopBytes, limit + STEP);
      assert.equal(p.growers[0].dataBytes, limit);
    }
    assert.equal(
      planProof({ memoryLimitBytes: L + 1, size: 2, maxProcesses: 3 }).control.stopBytes,
      1174405121 + 1,
      "896 MiB + 1 is 939524097; 1.25 times it is 1174405121.25",
    );
  });
});

describe("6a.R02 judgeControl", () => {
  const need = 1120 * MIB; // ceil(5 * 896 MiB / 4)
  test("reaching 1120 MiB without a refusal passes; one byte less fails with both figures", () => {
    passes(judgeControl({ reachedBytes: need, refused: false }, L));
    passes(judgeControl({ reachedBytes: need + STEP, refused: false }, L));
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
  test("refused at 192, 544 and 896 MiB passes (0.5 times 384 MiB, a middle figure, the limit)", () => {
    for (const mib of [192, 544, 896]) {
      passes(judgeGrower({ reachedBytes: mib * MIB, refused: true }, L));
    }
  });
  test("one byte below 192 MiB is proof-memory-low with bandLow and bandHigh", () => {
    const v = refusesWith(
      judgeGrower({ reachedBytes: 192 * MIB - 1, refused: true }, L),
      "proof-memory-low",
    );
    assert.equal(said(v.reached), String(192 * MIB - 1));
    assert.equal(said(v.bandLow), String((L - R) / 2));
    assert.equal(said(v.bandHigh), String(L));
  });
  test("refused one byte above the limit is proof-memory-unlimited with reached, the grower's stop and the limit", () => {
    const v = refusesWith(
      judgeGrower({ reachedBytes: L + 1, refused: true }, L),
      "proof-memory-unlimited",
    );
    assert.equal(said(v.reached), String(L + 1));
    assert.equal(said(v.stop), String(912 * MIB));
    assert.equal(said(v.limit), String(L));
  });
  test("not refused at its stop of 912 MiB is proof-memory-unlimited", () => {
    const v = refusesWith(
      judgeGrower({ reachedBytes: 912 * MIB, refused: false }, L),
      "proof-memory-unlimited",
    );
    assert.equal(said(v.reached), String(912 * MIB));
    assert.equal(said(v.stop), String(912 * MIB));
    assert.equal(said(v.limit), String(L));
  });
  test("a death is proof-canary-lost and carries the host's own status", () => {
    const v = refusesWith(judgeGrower({ died: "signal SIGKILL" }, L), "proof-canary-lost");
    assert.equal(v.status, "signal SIGKILL");
  });
  test("whole bytes: at L = 896 MiB + 1 the low edge is 201326593", () => {
    // (L - 512 MiB) / 2 = 192 MiB + 0.5 bytes, printed rounded up, compared exactly.
    const odd = L + 1;
    passes(judgeGrower({ reachedBytes: 201326593, refused: true }, odd));
    const v = refusesWith(
      judgeGrower({ reachedBytes: 201326592, refused: true }, odd),
      "proof-memory-low",
    );
    assert.equal(said(v.bandLow), "201326593");
    assert.equal(said(v.bandHigh), String(odd));
    passes(judgeGrower({ reachedBytes: odd, refused: true }, odd));
    refusesWith(
      judgeGrower({ reachedBytes: odd + 1, refused: true }, odd),
      "proof-memory-unlimited",
    );
  });
  test("at the default the band is 256 MiB to 1024 MiB and the stop 1040 MiB", () => {
    const d = MEMORY_LIMIT.default;
    passes(judgeGrower({ reachedBytes: 256 * MIB, refused: true }, d));
    const low = refusesWith(
      judgeGrower({ reachedBytes: 256 * MIB - 1, refused: true }, d),
      "proof-memory-low",
    );
    assert.equal(said(low.bandLow), String(256 * MIB));
    const high = refusesWith(
      judgeGrower({ reachedBytes: 1040 * MIB, refused: false }, d),
      "proof-memory-unlimited",
    );
    assert.equal(said(high.stop), String(1040 * MIB));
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
  // /proc/<pid>/limits as the kernel prints it; the five rows parseLimits reads.
  const limitsText = (
    o: Partial<Record<"cpu" | "core" | "data" | "processes" | "fileSize", Row>> = {},
  ): string =>
    [
      "Limit                     Soft Limit           Hard Limit           Units     ",
      row("Max cpu time", o.cpu ?? [300, 300], "seconds"),
      row("Max file size", o.fileSize ?? ["unlimited", "unlimited"], "bytes"),
      row("Max data size", o.data ?? [L, L], "bytes"),
      row("Max core file size", o.core ?? [0, 0], "bytes"),
      row("Max processes", o.processes ?? [32, 32], "processes"),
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
  // read of /proc/<pid>/limits (the context argument the note's signature lacked).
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
  test("R13 the data row must equal the configured limit, soft and hard; one byte off fails", () => {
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
  test("R13 the control must show unlimited for data, soft and hard", () => {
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
  test("R13 the host's own read decides: a clean report beside a wrong host read is refused with the host's values", () => {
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
  test("without a host read (no access under a preset) the report alone is judged", () => {
    const { hostLimits: _omit, ...noHost } = ctx();
    passes(judgeState(stateOf(), noHost));
    refusesWith(
      judgeState(stateOf({ limits: limitsText({ core: [1, 1] }) }), noHost),
      "proof-limits",
    );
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
  // canary is planned after a static failure; runJudgements(steps) runs steps in order and throws a ProcessPoolRefusedError
  // holding the first refusal alone, without calling a later step. src/node/process/proof.ts drives the real steps.
  const staticRefusals: readonly Refusal[] = [
    {
      code: "cgroup-oom-group",
      values: { path: "/sys/fs/cgroup/x", oomGroup: 0 },
    } as unknown as Refusal,
    {
      code: "mem-available",
      values: { memAvailable: 1, room: 2, maxProcesses: 3, memoryLimitBytes: L },
    } as unknown as Refusal,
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
    const grower = judgeGrower({ reachedBytes: 1, refused: true }, L) as Refusal;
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

// ============================== the tests that start processes follow below (a later dispatch) ==============================

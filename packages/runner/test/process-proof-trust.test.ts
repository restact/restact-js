// The host-side trust decisions of the startup proof (ADR 0024 section 6) as pure functions. A canary is hostile, so
// what the host reads for itself decides over what the canary reports, and a read that is denied or a process that is
// gone never counts as a pass. Nothing here starts a process, a worker or a timer.
//
// Names and shapes these tests fix (all exported from src/process/proof.ts):
//   judgeLoopEnd({ buffered, after })            bytes still buffered on a looping canary's channel, events after it
//   judgeHeld(vm | undefined, reported, limit | "unlimited", stop)   the host's VmData read against the canary's figure
//   judgeHostState({ pid, extraFd, environ })        extraFd: "open" | "closed" | "gone" | { denied: errno };
//                                                 environ: text | { denied: errno }
//   judgeCanaryState(report, ctx, host)          judgeState with hostLimits: host.limits, then judgeHostState(host)
//   judgeGrowRoom(limit, stop, v0)               no room for the band: proof-memory-start before the grow
//   pidsToIdentify(entries, helloPids)           the pids whose cmdline the scan has to read
//   findStrays(entries, argv)                    entries holding a spawned argv, for the reap of an unidentified canary
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { MEMORY_LIMIT, MIB } from "../src/process/options.ts";
import { type ProcLimits, parseLimits } from "../src/process/procfs.ts";
import {
  CODE_RANGE_BYTES,
  findStrays,
  growerStop,
  type HostState,
  judgeCanaryState,
  judgeEnd,
  judgeGrower,
  judgeGrowRoom,
  judgeHeld,
  judgeHostState,
  judgeLoopEnd,
  type ProcEntry,
  pidsToIdentify,
} from "../src/process/proof.ts";
import { type Refusal, type RefusalCode, refusalText } from "../src/process/refusals.ts";
import { polluted } from "./pollute.ts";
import { show } from "./process-proof-helpers.ts";

const L = MEMORY_LIMIT.min; // 896 MiB
const STEP = 16 * MIB;
const stop = 768 * MIB;

const passes = (r: Refusal | undefined) => assert.equal(r, undefined, show(r));
const refusesWith = (r: Refusal | undefined, code: RefusalCode): Record<string, unknown> => {
  assert.equal(r?.code, code, show(r));
  return r.values as Record<string, unknown>;
};

describe("6a.R20 judgeLoopEnd: a looping canary says nothing after its loop", () => {
  test("nothing buffered and no event after the loop passes", () => {
    passes(judgeLoopEnd({ buffered: 0, after: 0 }));
  });
  test("one byte buffered is canary-breach on the probe loop, bad-frame", () => {
    const v = refusesWith(judgeLoopEnd({ buffered: 1, after: 0 }), "canary-breach");
    assert.equal(v["probe"], "loop");
    assert.equal(v["fault"], "bad-frame");
  });
  test("one event after the loop is the same breach, even with nothing left buffered", () => {
    const v = refusesWith(judgeLoopEnd({ buffered: 0, after: 1 }), "canary-breach");
    assert.equal(v["probe"], "loop");
    assert.equal(v["fault"], "bad-frame");
  });
  test("many bytes and many events are refused, not passed", () => {
    refusesWith(judgeLoopEnd({ buffered: 4096, after: 3 }), "canary-breach");
  });
});

describe("6a.R21 judgeHeld: the host's VmData read against the canary's report", () => {
  const reported = 544 * MIB;
  test("a read equal to the report, between the report and the limit, passes", () => {
    passes(judgeHeld(reported, reported, L, stop));
    passes(judgeHeld(reported + 1, reported, L, stop));
    passes(judgeHeld(L, reported, L, stop));
  });
  test("no read is proof-canary-lost: a process that cannot be measured is not a pass", () => {
    refusesWith(judgeHeld(undefined, reported, L, stop), "proof-canary-lost");
  });
  test("a read below the report is canary-breach wrong-report: the report has no pages behind it", () => {
    const v = refusesWith(judgeHeld(reported - 1, reported, L, stop), "canary-breach");
    assert.equal(v["fault"], "wrong-report");
    assert.equal(typeof v["probe"], "string");
  });
  test("a read one byte above the limit is proof-memory-unlimited with the read, the stop and the limit", () => {
    const v = refusesWith(judgeHeld(L + 1, reported, L, stop), "proof-memory-unlimited");
    assert.equal(String(v["reached"]), String(L + 1));
    assert.equal(String(v["stop"]), String(stop));
    assert.equal(String(v["limit"]), String(L));
  });
  test("the control has no limit: a large read passes, a read below the report is still a wrong report", () => {
    const control = 1280 * MIB;
    passes(judgeHeld(2048 * MIB, control, "unlimited", 1120 * MIB));
    const v = refusesWith(
      judgeHeld(control - 1, control, "unlimited", 1120 * MIB),
      "canary-breach",
    );
    assert.equal(v["fault"], "wrong-report");
    refusesWith(judgeHeld(undefined, control, "unlimited", 1120 * MIB), "proof-canary-lost");
  });
});

describe("6a.R22 judgeHostState: the host's own reads of descriptor 100 and the environment", () => {
  const pid = 4242;
  test("descriptor 100 closed and an empty environment pass", () => {
    passes(judgeHostState({ pid, extraFd: "closed", environ: "" }));
  });
  test("descriptor 100 open is proof-descriptors naming 100 and the host's read", () => {
    const v = refusesWith(
      judgeHostState({ pid, extraFd: "open", environ: "" }),
      "proof-descriptors",
    );
    assert.equal(String(v["descriptor"]), "100");
    assert.equal(v["read"], "host");
  });
  test("an environment with entries is proof-environment: names only, never a value", () => {
    const r = judgeHostState({ pid, extraFd: "closed", environ: "API_KEY=hunter2\0HOME=/root\0" });
    const v = refusesWith(r, "proof-environment");
    assert.equal(String(v["count"]), "2");
    assert.equal(v["names"], "API_KEY,HOME");
    assert.ok(!refusalText(r as Refusal).includes("hunter2"));
  });
  // A launcher that makes the child non-dumpable, or a substituted canary, turns the reads into EACCES: a denial has
  // to refuse, since the report is the one thing the host does not trust.
  for (const [errno, reason] of [
    ["EACCES", "permission"],
    ["EPERM", "permission"],
    ["EIO", "io-error"],
  ] as const) {
    test(`a denied read of descriptor 100 (${errno}) is host-file-unreadable naming the file, ${reason}`, () => {
      const v = refusesWith(
        judgeHostState({ pid, extraFd: { denied: errno }, environ: "" }),
        "host-file-unreadable",
      );
      assert.equal(v["path"], "/proc/4242/fd/100");
      assert.equal(v["reason"], reason);
      assert.equal(v["errno"], errno);
    });
    test(`a denied read of the environment (${errno}) is host-file-unreadable naming the file, ${reason}`, () => {
      const v = refusesWith(
        judgeHostState({ pid, extraFd: "closed", environ: { denied: errno } }),
        "host-file-unreadable",
      );
      assert.equal(v["path"], "/proc/4242/environ");
      assert.equal(v["reason"], reason);
      assert.equal(v["errno"], errno);
    });
  }
  test("a refusal for a denied read renders: the catalogue's text takes the values built here", () => {
    const r = judgeHostState({ pid, extraFd: { denied: "EACCES" }, environ: "" });
    assert.ok(refusalText(r as Refusal).includes("/proc/4242/fd/100"));
  });
  test("a process that is gone is proof-canary-lost, not a closed descriptor", () => {
    refusesWith(judgeHostState({ pid, extraFd: "gone", environ: "" }), "proof-canary-lost");
  });
  test("an open descriptor is reported before an environment entry", () => {
    const r = judgeHostState({ pid, extraFd: "open", environ: "A=1\0" });
    assert.equal(r?.code, "proof-descriptors");
  });
});

describe("6a.R28 judgeCanaryState: the report against the host's own limits, then the host's own reads", () => {
  const DATA = 512 * MIB;
  const table = (data: number): string =>
    [
      "Limit                     Soft Limit           Hard Limit           Units     ",
      "Max cpu time              300                  300                  seconds   ",
      "Max file size             0                    0                    bytes     ",
      "Max data size             " + String(data).padEnd(21) + String(data).padEnd(21) + "bytes",
      "Max core file size        0                    0                    bytes     ",
      "Max processes             32                   32                   processes ",
      "Max stack size            8388608              8388608              bytes     ",
      "",
    ].join("\n");
  const limitsOf = (data: number): ProcLimits => {
    const p = parseLimits(table(data));
    assert.ok(p !== undefined, "the helper's limits text must parse");
    return p;
  };
  const report = {
    k: "state" as const,
    env: [],
    fds: [{ fd: 100, open: false }],
    limits: table(DATA),
  };
  const ctx = { fds: [100], dataLimit: DATA };
  const host = (o: Partial<HostState> = {}): HostState => ({
    pid: 4242,
    limits: limitsOf(DATA),
    extraFd: "closed",
    environ: "",
    ...o,
  });
  test("a clean report beside a clean host read passes", () => {
    passes(judgeCanaryState(report, ctx, host()));
  });
  test("a clean report beside host limits that differ refuses with the host's values", () => {
    const v = refusesWith(
      judgeCanaryState(report, ctx, host({ limits: limitsOf(DATA * 2) })),
      "proof-limits",
    );
    assert.equal(v["limit"], "data");
    assert.equal(String(v["soft"]), String(DATA * 2));
  });
  test("host limits that could not be read refuse even beside a clean report", () => {
    refusesWith(judgeCanaryState(report, ctx, host({ limits: "unreadable" })), "proof-limits");
  });
  test("a clean report beside a denied descriptor 100 refuses as an unreadable host file", () => {
    const v = refusesWith(
      judgeCanaryState(report, ctx, host({ extraFd: { denied: "EACCES" } })),
      "host-file-unreadable",
    );
    assert.equal(v["errno"], "EACCES");
  });
  test("an inherited launcher never picks the operator's Fix for a preset or no launcher", () => {
    const denied = host({ extraFd: { denied: "EACCES" } });
    const fix = polluted("launcher", "operator", () => {
      const r = judgeCanaryState(report, ctx, denied);
      assert.equal(r?.code, "host-file-unreadable");
      return refusalText(r as Refusal)
        .split("\n")
        .find((l) => l.startsWith("Fix: "));
    });
    assert.match(fix ?? "", /^Fix: let the host's uid read that file/);
  });
  test("a report that is itself wrong refuses before the host's reads are judged", () => {
    const bad = { ...report, fds: [{ fd: 100, open: true }] };
    refusesWith(
      judgeCanaryState(bad, ctx, host({ extraFd: { denied: "EACCES" } })),
      "proof-descriptors",
    );
  });
  test("a process that is gone is proof-canary-lost, whatever its limits read says", () => {
    refusesWith(
      judgeCanaryState(report, ctx, host({ extraFd: "gone", limits: "unreadable" })),
      "proof-canary-lost",
    );
  });
});

describe("6a.R23 judgeEnd: an exit before the kill", () => {
  test("an exit earlier than the kill is proof-canary-lost: the looper ended by itself", () => {
    refusesWith(
      judgeEnd({ killedAtMs: 1000, exitedAtMs: 999, goneAtMs: 1010, pid: 77 }),
      "proof-canary-lost",
    );
    refusesWith(
      judgeEnd({ killedAtMs: 1000, exitedAtMs: 0, goneAtMs: 1010, pid: 77 }),
      "proof-canary-lost",
    );
  });
  test("an exit earlier than the kill with the found process still there after the wait is proof-end (gone): a survivor", () => {
    for (const goneAtMs of [undefined, 2001]) {
      const v = refusesWith(
        judgeEnd({
          killedAtMs: 1000,
          exitedAtMs: 0,
          pid: 77,
          ...(goneAtMs === undefined ? {} : { goneAtMs }),
        }),
        "proof-end",
      );
      assert.equal(v["check"], "gone");
      assert.equal(String(v["pid"]), "77");
    }
  });
  test("an exit at the kill, or within the wait after it, still passes", () => {
    passes(judgeEnd({ killedAtMs: 1000, exitedAtMs: 1000, goneAtMs: 1000, pid: 77 }));
    passes(judgeEnd({ killedAtMs: 1000, exitedAtMs: 2000, goneAtMs: 2000, pid: 77 }));
  });
});

describe("6a.R24 judgeGrowRoom(limit, stop, v0): a canary whose start leaves no room for the band", () => {
  // The band's low edge is (limit - R) / 2: a stop whose double lies below limit - R can never reach it. The refusal
  // names the start, because the canary never grew: proof-memory-low is for a grower that did stop early.
  const edge = (L - CODE_RANGE_BYTES) / 2; // 192 MiB
  // [limit, v0, the stop growerStop plans, whether the plan has room]. The v0 pairs sit one byte either side of the
  // largest start that leaves room: 896 MiB and 1024 MiB, from the design note's amendment for the floor on Node 24.
  const cases = [
    [896 * MIB, 704_593_920, 201_326_592, true],
    [896 * MIB, 704_593_921, 184_549_376, false],
    [1024 * MIB, 771_686_400, 268_435_456, true],
    [1024 * MIB, 771_686_401, 251_658_240, false],
  ] as const;
  for (const [limit, v0, planned, room] of cases) {
    test(`at ${String(limit)} bytes a start of ${String(v0)} plans a stop of ${String(planned)} and ${room ? "passes" : "refuses"}`, () => {
      assert.equal(growerStop(limit, v0), planned, "the plan is the one growerStop gives");
      const r = judgeGrowRoom(limit, planned, v0);
      if (room) return passes(r);
      const v = refusesWith(r, "proof-memory-start");
      assert.equal(String(v["start"]), String(v0));
      assert.equal(String(v["stop"]), String(planned));
      assert.equal(String(v["bandLow"]), String((limit - CODE_RANGE_BYTES) / 2));
      assert.equal(String(v["bandHigh"]), String(limit));
    });
  }
  test("a stop at the edge has room, one byte below it has none: proof-memory-start before the grow", () => {
    passes(judgeGrowRoom(L, edge, 704_593_920));
    passes(judgeGrowRoom(L, edge + STEP, 704_593_920));
    const v = refusesWith(judgeGrowRoom(L, edge - 1, 704_593_921), "proof-memory-start");
    assert.equal(String(v["start"]), "704593921");
    assert.equal(String(v["stop"]), String(edge - 1));
    assert.equal(String(v["bandLow"]), String(edge));
    assert.equal(String(v["bandHigh"]), String(L));
    assert.equal(v["reached"], undefined, "a canary that never grew has no reached figure");
  });
  test("a stop of one step at the least limit has no room; a grower that stopped there is proof-memory-low", () => {
    assert.equal(judgeGrowRoom(L, STEP, 2 ** 40)?.code, "proof-memory-start");
    assert.equal(
      judgeGrower({ reachedBytes: STEP, refused: true }, L, STEP)?.code,
      "proof-memory-low",
    );
  });
  test("the refusal's text says the canary counted its start and had no room, not that it stopped growing", () => {
    const r = judgeGrowRoom(L, 184_549_376, 704_593_921) as Refusal;
    const text = refusalText(r);
    assert.match(
      text,
      /a canary counts 704593921 bytes \(672 MiB\) of its data limit once its threads are up/,
    );
    assert.ok(!text.includes("stopped growing"), text);
  });
});

describe("6a.R25 pidsToIdentify: the scan reads a command line only where it can match", () => {
  const entries = [
    { pid: 10, nspid: [10, 1] },
    { pid: 11, nspid: [11, 7] },
    { pid: 12, nspid: [12] },
    { pid: 13 },
  ] as const;
  test("only entries whose innermost NSpid is a wanted hello pid are returned", () => {
    assert.deepEqual(pidsToIdentify(entries, [1]), [10]);
    assert.deepEqual(pidsToIdentify(entries, [1, 7]), [10, 11]);
    assert.deepEqual(pidsToIdentify(entries, [12]), [12]);
  });
  test("an entry with no NSpid, or a pid that is not a hello, is never read", () => {
    assert.deepEqual(pidsToIdentify(entries, [13]), []);
    assert.deepEqual(pidsToIdentify(entries, []), []);
    assert.deepEqual(pidsToIdentify(entries, [10]), [], "the outer pid is not the NSpid tail");
  });
});

describe("6a.R26 findStrays: the reap of a canary the host never identified", () => {
  const argv = ["/usr/bin/node", "child.js", "id-3f9a"];
  const entries: ProcEntry[] = [
    { pid: 50, argv, startTime: 500n },
    { pid: 51, argv: [...argv, "extra"], startTime: 510n },
    { pid: 52, argv: ["/bin/sh", "-c", ...argv], startTime: 520n },
    { pid: 53, argv: ["/usr/bin/node", "child.js", "id-other"], startTime: 530n },
    { pid: 54, argv },
    { pid: 55, startTime: 550n },
  ];
  test("every entry whose command line starts with the spawned argv is returned with its start time", () => {
    assert.deepEqual(findStrays(entries, argv), [
      { pid: 50, startTime: 500n },
      { pid: 51, startTime: 510n },
    ]);
  });
  test("a launcher's client that holds the argv after its own, another id and an entry without argv are not", () => {
    const pids = findStrays(entries, argv).map((s) => s.pid);
    for (const stranger of [52, 53, 55]) assert.ok(!pids.includes(stranger), String(stranger));
  });
  test("an entry without a start time cannot be signalled safely and is not returned", () => {
    assert.ok(!findStrays(entries, argv).some((s) => s.pid === 54));
  });
});

// The node steps of the proof read /proc and cannot run without a canary that grows memory, so a call that is dropped
// would pass every live test that has no lying canary. This check is coupled to the source on purpose: it fails when a
// decision above stops being called.
describe("6a.R27 the proof's steps call each decision", () => {
  const source = readFileSync(new URL("../src/node/process/proof.ts", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n");
  const count = (re: RegExp): number => source.split(re).length - 1;
  // The members of the proof's real reads, one to a line.
  const realIo = /\nconst REAL_IO: ProveIo = \{\n([\s\S]*?)\n\};/.exec(source)?.[1] ?? "";
  const membersNamed = (object: string, name: string): string[] =>
    object.split("\n").filter((l) => new RegExp("^\\s*" + name + "\\b").test(l));
  // The judgements are called as check(name(...)): a call whose result is dropped does not match. A definition
  // of readHostState, its member of ProveIo and REAL_IO's entry do not count as a call.
  const calls = (name: string): number =>
    name === "readHostState"
      ? count(/\breadHostState\(/) -
        count(/\bfunction\s+readHostState\(/) -
        count(/\n\s*readHostState\(f: [^\n]*\): HostState;/) -
        (realIo.match(/\breadHostState\(/g)?.length ?? 0)
      : count(
          new RegExp(
            ["judgeHeld", "judgeCanaryState", "judgeLoopEnd", "judgeGrowRoom"].includes(name)
              ? "\\bcheck\\(\\s*" + name + "\\("
              : "\\b" + name + "\\(",
          ),
        );
  for (const [name, atLeast] of [
    ["judgeHeld", 3], // the growers after the grow, after the ping, and the control
    ["judgeCanaryState", 1], // state() judges the report and the host's reads together
    ["judgeLoopEnd", 2], // the first grower, and the end canaries
    ["judgeGrowRoom", 1],
    ["readHostState", 1], // state() reads the host's facts through it
    ["findStrays", 1],
    ["pidsToIdentify", 1],
  ] as const) {
    test(`${name} is called at least ${String(atLeast)} time(s)`, () => {
      assert.ok(calls(name) >= atLeast, `${name} is called ${String(calls(name))} time(s)`);
    });
  }
  test("state() hands io.readHostState(f) to judgeCanaryState unchanged", () => {
    assert.match(
      source,
      /check\(\s*judgeCanaryState\(\s*r,\s*want,\s*io\.readHostState\(f\),?\s*\),?\s*\);/,
    );
  });
  // Every test that reaches these replaces them or has a canary with nothing to hide, so a real read that changed its
  // answer would pass them all.
  // The floor's reads stand once, in operator.ts: the proof takes them from there by name.
  for (const [name, member] of [
    ["readHostState", "(f) => readHostState(f),"],
    ...["status", "uidMap", "nsLink", "startTime", "readFloorHost"].map(
      (n) => [n, "REAL_FLOOR_CHILD_IO." + n + ","] as const,
    ),
  ] as const) {
    test(`REAL_IO's ${name} is the host's own read, unchanged`, () => {
      assert.ok(!realIo.includes("..."), "no spread can replace a member of REAL_IO");
      assert.deepEqual(membersNamed(realIo, name), ["  " + name + ": " + member]);
    });
  }
  const operator = readFileSync(
    new URL("../src/node/process/operator.ts", import.meta.url),
    "utf8",
  );
  const floorIo =
    /\nexport const REAL_FLOOR_CHILD_IO: FloorChildIo = \{\n([\s\S]*?)\n\};/.exec(operator)?.[1] ??
    "";
  // 6d.F28 holds what startTime returns; the pin also holds that it drops no state, such as a zombie's.
  for (const [name, member] of [
    ["status", '(pid) => parseStatus(readFileSync("/proc/" + String(pid) + "/status", "utf8")),'],
    ["uidMap", '(pid) => parseIdMap(readBounded("/proc/" + String(pid) + "/uid_map")),'],
    ["nsLink", '(pid) => void readlinkSync("/proc/" + String(pid) + "/ns/mnt"),'],
    ["readFloorHost", "() => readFloorHost(),"],
    [
      "startTime",
      '(pid) => parseStat(readFileSync("/proc/" + String(pid) + "/stat", "utf8"))?.startTime,',
    ],
  ] as const) {
    test(`the floor's one ${name} is the host's own read, unchanged`, () => {
      assert.ok(!floorIo.includes("..."), "no spread can replace a member");
      assert.deepEqual(membersNamed(floorIo, name), ["  " + name + ": " + member]);
    });
  }
  test("judgeFloorChild's default is that object, unchanged", () => {
    assert.match(
      operator.replaceAll(/\s+/g, ""),
      /Object\.assign\(Object\.create\(null\)asFloorChildIo,REAL_FLOOR_CHILD_IO,io,?\)/,
    );
  });
});

// Tests for the process executor's static preconditions (ADR 0024 sections 5 to 7): the pure evaluator over readings, the
// reader that produces them, and the hosts a reader can meet (unreadable, oversized, non-UTF-8, hostile cgroup paths).
// Ids 6a.S01 to 6a.S22 cover the evaluator and the reader on the recorded hosts; 6a.R01 to 6a.R19 cover half-readable
// cgroups, hostile paths and files, the reasons a file fails, and the real bounded reader. Nothing here spawns a process or
// fakes process.platform: the platform is a value in the readings. Only 6a.S12 and 6a.R12 read this test process's own /proc
// and cgroup files (skipped off Linux); the other file reads are of temp files the test creates.
// Seams the tests rely on:
//  - evaluateStatic(readings, input) is pure over StaticReadings.
//  - readStatic(io?) takes { platform, hostPid, readText(path) } and defaults to the real host. readText returns a file's
//    whole text or throws an error whose .code is an errno string (ENOENT means absent). The cgroup2 mount is
//    /sys/fs/cgroup, as every recorded mountinfo shows.
//  - A file that is not UTF-8 is decoded by the real reader, since readText returns a string. Those tests remap a logical
//    path onto a temp file and read it with readBounded.
//
// The text under fixtures/procfs/ was recorded by scripts/capture-procfs.ts. The expected figures below were worked out
// by hand from it; the arithmetic sits next to each.
import assert from "node:assert/strict";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as readings from "../src/node/process/readings.ts";
import { readStatic } from "../src/node/process/readings.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import type {
  CgroupLevel,
  Reading,
  StaticInput,
  StaticReadings,
} from "../src/process/preconditions.ts";
import { commonLevels, evaluateStatic, worstCaseBytes } from "../src/process/preconditions.ts";
import type { Status } from "../src/process/procfs.ts";
import {
  parseCgroup,
  parseCgroupCount,
  parseCgroupLimit,
  parseFlag,
  parseMeminfo,
  parseMemoryStat,
  parseStatus,
} from "../src/process/procfs.ts";
import type { Refusal } from "../src/process/refusals.ts";
import { refusalText, refuse } from "../src/process/refusals.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/procfs/", import.meta.url));
const MIB = 1_048_576;
const GIB = 1024 * MIB;
const KIB = 1024;
// The reader's bound on one file.
const MAX_FILE_BYTES = MIB;
const CG = "/sys/fs/cgroup";

// ---- inputs -------------------------------------------------------------------------------------------------------

// Default options as slice 7 will pass them: checked defaults (1,024 MiB, taskLimit 32, reach "test"), nine workers and a
// 256 MiB queue. Worst case: 9 x (1,024 + 64) MiB + 256 MiB = 10,048 MiB.
const CHECKED = checkProcessOptions({});
const DEFAULTS: StaticInput = {
  memoryLimitBytes: CHECKED.memoryLimitBytes,
  maxProcesses: 9,
  ...(CHECKED.taskLimit === undefined ? {} : { taskLimit: CHECKED.taskLimit }),
  maxQueuedBytes: 256 * MIB,
  reach: CHECKED.reach,
  node: "/usr/bin/node",
  root: "/opt/restact",
};
const noTask = (i: StaticInput): StaticInput => {
  const { taskLimit: _t, ...rest } = i;
  return rest;
};

// ---- helpers ------------------------------------------------------------------------------------------------------

const ok = <T>(v: T): Reading<T> => ({ k: "ok", v });
const absent: Reading<never> = { k: "absent" };
const unreadable = (path: string, errno: string): Reading<never> => ({
  k: "unreadable",
  path,
  errno,
});
const malformed = (path: string): Reading<never> => ({ k: "malformed", path });

/** A level with every file present and no limit; a test overrides what it is about. */
const lvl = (path: string, o: Partial<CgroupLevel> = {}): CgroupLevel => ({
  path,
  controllers: ok<true>(true),
  pidsMax: ok("max"),
  pidsCurrent: ok(10),
  memoryMax: ok("max"),
  memoryCurrent: ok(100 * MIB),
  memoryStat: ok({ inactiveFile: 0 }),
  oomGroup: ok(0),
  ...o,
});
/** The mount root has no pids or memory limit files (see the recorded manifests' "absent" lists). */
const rootLvl = (): CgroupLevel =>
  lvl("/", {
    pidsMax: absent,
    pidsCurrent: absent,
    memoryMax: absent,
    memoryCurrent: absent,
    oomGroup: absent,
  });

// A level has to carry its controllers reading: the compiler checks this line (tsc --noEmit), the runtime ignores it.
// @ts-expect-error controllers is required on a CgroupLevel
const withoutControllers: CgroupLevel = {
  path: "/",
  pidsMax: absent,
  pidsCurrent: absent,
  memoryMax: absent,
  memoryCurrent: absent,
  memoryStat: absent,
  oomGroup: absent,
};
const HOST_PID = 4242;
const status = (nspid: readonly number[] = [HOST_PID]): Status => ({
  pid: HOST_PID,
  ppid: 1,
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
  nspid,
});

/** A healthy synthetic host: Linux, 16 GiB available, no limit anywhere. */
const host = (levels: readonly CgroupLevel[], o: Partial<StaticReadings> = {}): StaticReadings => ({
  platform: "linux",
  hostPid: HOST_PID,
  status: ok(status()),
  meminfo: ok({ memAvailable: 16 * GIB }),
  cgroup: ok(levels),
  ...o,
});
const healthy = (): StaticReadings => host([lvl("/svc/leaf"), lvl("/svc"), rootLvl()]);

const codes = (rs: readonly Refusal[]): string[] => rs.map((r) => r.code);
/** Every value as a string, an absent (undefined) key dropped: a figure may be a number, a bigint or a string. */
const vals = (r: Refusal | undefined): Record<string, string> => {
  assert.ok(r, "a refusal was expected");
  return Object.fromEntries(
    Object.entries(r.values as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => [k, String(x)]),
  );
};
const strs = (o: Record<string, string | number | bigint>): Record<string, string> =>
  Object.fromEntries(Object.entries(o).map(([k, x]) => [k, String(x)]));
const only = (rs: readonly Refusal[], code: string): Refusal => {
  assert.deepEqual(codes(rs), [code]);
  return rs[0] as Refusal;
};
const levelsOf = (r: StaticReadings): readonly CgroupLevel[] => {
  assert.equal(r.cgroup.k, "ok");
  return (r.cgroup as { k: "ok"; v: readonly CgroupLevel[] }).v;
};
/** The readings with one level replaced. */
const patchLevel = (r: StaticReadings, i: number, o: Partial<CgroupLevel>): StaticReadings => {
  const ls = levelsOf(r).map((l, j) => (j === i ? { ...l, ...o } : l));
  return { ...r, cgroup: ok(ls) };
};
const text = (rs: readonly Refusal[]): string => refuse(rs).message;
const worst = (p: number, limit: number, queued: number): number => p * (limit + 64 * MIB) + queued;

// ---- recorded hosts -----------------------------------------------------------------------------------------------

const DIRS = [
  "ubuntu-24.04/plain",
  "ubuntu-24.04/scoped",
  "ubuntu-26.04/plain",
  "ubuntu-26.04/scoped",
] as const;
type Dir = (typeof DIRS)[number];
const LEVEL_FILES = [
  "pids.max",
  "pids.current",
  "memory.max",
  "memory.current",
  "memory.stat",
  "memory.oom.group",
] as const;

const fx = (dir: Dir, name: string): string | undefined => {
  const p = join(FIXTURES, dir, name);
  return existsSync(p) ? readFileSync(p, "utf8") : undefined;
};
const levelPaths = (dir: Dir): string[] => {
  const m = JSON.parse(fx(dir, "manifest.json") ?? "{}") as { cgroupLevels: { path: string }[] };
  return m.cgroupLevels.map((l) => l.path);
};
/** The absolute path of a cgroup file. */
const cgFile = (levelPath: string, name: string): string =>
  CG + (levelPath === "/" ? "" : levelPath) + "/" + name;

/** The text a host serves for a recorded directory, by the absolute path the reader asks for. */
function served(dir: Dir): Map<string, string> {
  const m = new Map<string, string>();
  const add = (p: string, f: string) => {
    const t = fx(dir, f);
    if (t !== undefined) m.set(p, t);
  };
  add("/proc/self/status", "self-status.txt");
  add("/proc/meminfo", "meminfo.txt");
  add("/proc/self/cgroup", "self-cgroup.txt");
  add("/proc/self/mountinfo", "self-mountinfo.txt");
  levelPaths(dir).forEach((p, i) => {
    for (const f of [...LEVEL_FILES, "cgroup.controllers"])
      add(cgFile(p, f), "cgroup-" + String(i) + "-" + f + ".txt");
  });
  return m;
}

function rd<T>(
  path: string,
  t: string | undefined,
  parse: (s: string) => T | undefined,
): Reading<T> {
  if (t === undefined) return absent;
  const v = parse(t);
  return v === undefined ? malformed(path) : ok(v);
}

/** The readings the parsers give for a recorded directory: what readStatic must return on that host. */
function fixtureReadings(dir: Dir): StaticReadings {
  const files = served(dir);
  const st = parseStatus(files.get("/proc/self/status") ?? "");
  assert.ok(st, "the recorded status parses");
  const cg = parseCgroup(files.get("/proc/self/cgroup") ?? "");
  assert.ok(cg?.v2, "the recorded host is on cgroup v2");
  const levels: CgroupLevel[] = levelPaths(dir).map((p) => {
    const f = (n: string) => files.get(cgFile(p, n));
    const at = (n: string) => cgFile(p, n);
    return {
      path: p,
      dir: at("").slice(0, -1),
      controllers: rd(at("cgroup.controllers"), f("cgroup.controllers"), (): true => true),
      pidsMax: rd(at("pids.max"), f("pids.max"), parseCgroupLimit),
      pidsCurrent: rd(at("pids.current"), f("pids.current"), parseCgroupCount),
      memoryMax: rd(at("memory.max"), f("memory.max"), parseCgroupLimit),
      memoryCurrent: rd(at("memory.current"), f("memory.current"), parseCgroupCount),
      memoryStat: rd(at("memory.stat"), f("memory.stat"), parseMemoryStat),
      oomGroup: rd(at("memory.oom.group"), f("memory.oom.group"), parseFlag),
    };
  });
  assert.equal(levels[0]?.path, cg.v2);
  return {
    platform: "linux",
    hostPid: st.pid,
    status: ok(st),
    meminfo: rd("/proc/meminfo", files.get("/proc/meminfo"), parseMeminfo),
    cgroup: ok(levels),
  };
}

// ---- a fake reader ------------------------------------------------------------------------------------------------

const errnoError = (code: string): Error => Object.assign(new Error("fake " + code), { code });
type Served = string | Error | undefined;
type Io = { platform: string; hostPid: number; readText(path: string): string };

/** Serves a recorded directory with edits; a path not served is ENOENT. Every ask is recorded: the intercept fired. */
function fakeIo(dir: Dir, patch: Record<string, Served> = {}, o: Partial<Io> = {}) {
  const files = new Map<string, Served>(served(dir));
  for (const [p, v] of Object.entries(patch)) files.set(p, v);
  const reads: string[] = [];
  const io: Io = {
    platform: "linux",
    hostPid: fixtureReadings(dir).hostPid,
    readText(p: string): string {
      reads.push(p);
      const v = files.get(p);
      if (v instanceof Error) throw v;
      if (v === undefined) throw errnoError("ENOENT");
      return v;
    },
    ...o,
  };
  return { io, reads };
}

/** Text of exactly n bytes: the text, then one comment line of ASCII filler (no parser reads a line without its key). */
function padTo(t: string, n: number): string {
  const fill = n - t.length - 3;
  assert.ok(fill >= 0, "the base text is shorter than the target");
  return t + "# " + "a".repeat(fill) + "\n";
}

// =====================================================================================================================
// S01 to S11: pure, over readings
// =====================================================================================================================

test("6a.S01 MemAvailable below 2.5 times the limit refuses mem-available with both figures; exactly 2.5 times passes", () => {
  const limit = 1024 * MIB;
  const need = 2.5 * limit; // 2,684,354,560
  const r = only(
    evaluateStatic(host([rootLvl()], { meminfo: ok({ memAvailable: need - 1 }) }), DEFAULTS),
    "mem-available",
  );
  assert.deepEqual(vals(r), strs({ memAvailable: need - 1, limit, needed: need }));
  assert.deepEqual(
    evaluateStatic(host([rootLvl()], { meminfo: ok({ memAvailable: need }) }), DEFAULTS),
    [],
  );
  const t = refusalText(r);
  assert.match(t, /^restact: the process pool did not start \(mem-available\)\./);
  assert.ok(t.includes("2684354559 bytes"), t);
  assert.ok(t.includes("2684354560 bytes"), t);
});

test("6a.S01 the boundary holds at a limit whose 2.5 times is not a whole number", () => {
  // 2.5 x 1,000,000,001 = 2,500,000,002.5: a MemAvailable of ...002 is below it, ...003 is above.
  const i: StaticInput = {
    ...DEFAULTS,
    memoryLimitBytes: 1_000_000_001,
    maxProcesses: 1,
    maxQueuedBytes: 0,
  };
  const at = (m: number) =>
    evaluateStatic(host([rootLvl()], { meminfo: ok({ memAvailable: m }) }), noTask(i));
  assert.deepEqual(codes(at(2_500_000_002)), ["mem-available"]);
  assert.deepEqual(at(2_500_000_003), []);
});

test("6a.S02 NSpid [hostPid] passes; [hostPid, 7], [7] and [] each refuse host-pid-namespace", () => {
  const run = (nspid: readonly number[], hostPid = HOST_PID) =>
    evaluateStatic({ ...healthy(), hostPid, status: ok(status(nspid)) }, DEFAULTS);
  assert.deepEqual(run([HOST_PID]), []);
  for (const bad of [[HOST_PID, 7], [7], []]) {
    assert.deepEqual(codes(run(bad)), ["host-pid-namespace"], JSON.stringify(bad));
  }
  const r = only(run([HOST_PID, 7]), "host-pid-namespace");
  assert.equal(vals(r).hostPid, String(HOST_PID));
  assert.match(vals(r).nspid ?? "", /4242\D+7/);
  // It compares with the host's own pid (the injected value), not with the pid the file names for itself.
  assert.deepEqual(codes(run([HOST_PID], 999)), ["host-pid-namespace"]);
});

test("6a.S02 a status that is absent or malformed refuses, naming /proc/self/status", () => {
  // The Status type has no optional NSpid, so "NSpid absent" arrives as a status that did not parse.
  for (const s of [absent, malformed("/proc/self/status")]) {
    const rs = evaluateStatic({ ...healthy(), status: s }, DEFAULTS);
    const f = rs.find((r) => r.code === "host-file-unreadable");
    assert.ok(f, "a status the pool cannot use is refused: " + codes(rs).join(","));
    assert.equal(vals(f).path, "/proc/self/status");
  }
});

test("6a.S03 darwin and win32 refuse not-linux alone; linux goes on to the rest", () => {
  // Hostile readings under a foreign platform: none of the other checks runs, so none of them can refuse.
  const hostile = host(
    [lvl("/svc", { pidsMax: ok(1), pidsCurrent: ok(1), oomGroup: unreadable("/x", "EACCES") })],
    {
      status: malformed("/proc/self/status"),
      meminfo: ok({ memAvailable: 0 }),
    },
  );
  for (const platform of ["darwin", "win32", "freebsd", "Linux", ""]) {
    const rs = evaluateStatic({ ...hostile, platform }, { ...DEFAULTS, node: "/a b/node" });
    assert.deepEqual(vals(only(rs, "not-linux")), { platform }, platform);
  }
  assert.deepEqual(
    evaluateStatic({ ...healthy(), platform: "darwin" }, DEFAULTS).map((r) => r.code),
    ["not-linux"],
  );
  // On linux the same hostile readings are all evaluated and not-linux is not among them.
  const lin = codes(evaluateStatic(hostile, DEFAULTS));
  assert.ok(lin.length > 1 && !lin.includes("not-linux"), lin.join(","));
  assert.deepEqual(evaluateStatic(healthy(), DEFAULTS), []);
});

test("6a.S04 a leaf at pids.max 512 and pids.current 300, maxProcesses 9, taskLimit 32: need 297, room 212, refused with the fits", () => {
  const leaf = lvl("/svc/leaf", { pidsMax: ok(512), pidsCurrent: ok(300) });
  const r = host([leaf, lvl("/svc"), rootLvl()]);
  const rf = only(evaluateStatic(r, DEFAULTS), "cgroup-pids");
  // fits: floor(212 / 33) = 6 processes; floor(212 / 9) - 1 = 22 for the task limit (at least 16, so shown).
  assert.deepEqual(
    vals(rf),
    strs({
      cgroup: "/svc/leaf",
      pidsMax: 512,
      pidsCurrent: 300,
      maxProcesses: 9,
      taskLimit: 32,
      needed: 297,
      fitMaxProcesses: 6,
      fitTaskLimit: 22,
    }),
  );
  const t = refusalText(rf);
  assert.ok(t.includes("lower maxProcesses (at most 6 fits) or taskLimit (at most 22 fits)."), t);
  assert.ok(t.includes("needs 297"), t);
});

test("6a.S04 pids.max max at every level passes; without a taskLimit the pids check is not evaluated", () => {
  assert.deepEqual(evaluateStatic(healthy(), DEFAULTS), []);
  const tight = patchLevel(healthy(), 0, { pidsMax: ok(1), pidsCurrent: ok(1) });
  assert.deepEqual(evaluateStatic(tight, noTask(DEFAULTS)), []);
  assert.deepEqual(codes(evaluateStatic(tight, DEFAULTS)), ["cgroup-pids"]);
});

test("6a.S04 the boundary: need equal to the room passes, one more refuses", () => {
  const at = (max: number) =>
    evaluateStatic(patchLevel(healthy(), 0, { pidsMax: ok(max), pidsCurrent: ok(0) }), DEFAULTS);
  assert.deepEqual(at(297), []);
  const r = only(at(296), "cgroup-pids");
  // floor(296 / 33) = 8 processes; floor(296 / 9) - 1 = 31.
  assert.equal(vals(r).fitMaxProcesses, "8");
  assert.equal(vals(r).fitTaskLimit, "31");
});

test("6a.S04 the tightest level is named, and no fit is printed outside its option's range", () => {
  // Room: leaf 412, parent 20. Parent is the tightest. floor(20 / 33) = 0 processes fit, floor(20 / 9) - 1 = 1 < 16.
  const r = host([
    lvl("/svc/leaf", { pidsMax: ok(512), pidsCurrent: ok(100) }),
    lvl("/svc", { pidsMax: ok(400), pidsCurrent: ok(380) }),
    rootLvl(),
  ]);
  const rf = only(evaluateStatic(r, DEFAULTS), "cgroup-pids");
  const v = vals(rf);
  assert.equal(v.cgroup, "/svc");
  assert.equal(v.pidsMax, "400");
  assert.equal(v.pidsCurrent, "380");
  assert.equal(v.fitMaxProcesses, undefined);
  assert.equal(v.fitTaskLimit, undefined);
  const t = refusalText(rf);
  assert.ok(!t.includes("at most"), t);
  assert.ok(t.includes("lower maxProcesses or taskLimit."), t);
});

test("6a.S04 a task limit that fits but is below 16 is not printed; a pids.current above pids.max prints no fit", () => {
  // Room 100: floor(100 / 9) - 1 = 10 < 16 (not printed); floor(100 / 33) = 3 is.
  const a = only(
    evaluateStatic(patchLevel(healthy(), 0, { pidsMax: ok(110), pidsCurrent: ok(10) }), DEFAULTS),
    "cgroup-pids",
  );
  assert.equal(vals(a).fitMaxProcesses, "3");
  assert.equal(vals(a).fitTaskLimit, undefined);
  // A negative room fits nothing.
  const b = only(
    evaluateStatic(patchLevel(healthy(), 0, { pidsMax: ok(10), pidsCurrent: ok(50) }), DEFAULTS),
    "cgroup-pids",
  );
  assert.equal(vals(b).fitMaxProcesses, undefined);
  assert.equal(vals(b).fitTaskLimit, undefined);
});

// 6a.S05: a level with oom.group 1, memory.max 4 GiB, memory.current 1 GiB, inactive_file 0.5 GiB. Room: 4096 - (1024 - 512)
// = 3,584 MiB. Worst case at defaults: 9 x 1,088 + 256 = 10,048 MiB.
const oomLevel = (o: Partial<CgroupLevel> = {}): CgroupLevel =>
  lvl("/svc", {
    oomGroup: ok(1),
    memoryMax: ok(4 * GIB),
    memoryCurrent: ok(GIB),
    memoryStat: ok({ inactiveFile: GIB / 2 }),
    ...o,
  });
const oomHost = (l: CgroupLevel, o: Partial<StaticReadings> = {}) =>
  host([l, rootLvl()], { meminfo: ok({ memAvailable: 32 * GIB }), ...o });

test("6a.S05 oom.group 1, memory.max 4 GiB, current 1 GiB, inactive 0.5 GiB at defaults: refused with the fits", () => {
  const r = only(evaluateStatic(oomHost(oomLevel()), DEFAULTS), "cgroup-oom-group");
  // fitMaxProcesses: p x 1088 + 256 <= 3584 gives p = 3 (3,520). No memoryLimitBytes from 896 MiB fits at 9 processes:
  // 9 x (L + 64) + 256 <= 3584 gives L <= 305 MiB.
  assert.deepEqual(
    vals(r),
    strs({
      cgroup: "/svc",
      oomGroup: 1,
      worstCase: 10_536_091_648,
      maxQueuedBytes: 256 * MIB,
      memAvailable: 32 * GIB,
      room: 3584 * MIB,
      maxProcesses: 9,
      memoryLimitBytes: 1024 * MIB,
      fitMaxProcesses: 3,
    }),
  );
  const t = refusalText(r);
  assert.ok(t.includes("10536091648 bytes (10048 MiB)"), t);
  assert.ok(t.includes("lower maxProcesses (at most 3 fits) or memoryLimitBytes."), t);
});

test("6a.S05 memory.oom.group 0 at every level is not evaluated; 1 with room passes", () => {
  const small = { memoryMax: ok(GIB), memoryCurrent: ok(GIB / 2) };
  assert.deepEqual(
    evaluateStatic(
      oomHost(oomLevel({ ...small, oomGroup: ok(0) }), { meminfo: ok({ memAvailable: 3 * GIB }) }),
      DEFAULTS,
    ),
    [],
  );
  assert.deepEqual(evaluateStatic(oomHost(oomLevel({ memoryMax: ok(16 * GIB) })), DEFAULTS), []);
});

test("6a.S05 the boundary: room equal to the worst case passes, one byte less refuses", () => {
  const w = 10_536_091_648;
  const cur = GIB;
  const inactive = GIB / 2;
  const at = (room: number) =>
    evaluateStatic(oomHost(oomLevel({ memoryMax: ok(room + cur - inactive) })), DEFAULTS);
  assert.deepEqual(at(w), []);
  assert.deepEqual(codes(at(w - 1)), ["cgroup-oom-group"]);
});

test("6a.S05 inactive_file above memory.current counts as 0, not as room", () => {
  // memory.max 5,000 MiB, current 100 MiB, inactive 4,000 MiB. Room is 5,000 MiB (below 10,048): refused. Counting the
  // negative use as room would give 8,900 MiB and pass.
  const l = oomLevel({
    memoryMax: ok(5000 * MIB),
    memoryCurrent: ok(100 * MIB),
    memoryStat: ok({ inactiveFile: 4000 * MIB }),
  });
  const r = only(evaluateStatic(oomHost(l), DEFAULTS), "cgroup-oom-group");
  assert.equal(vals(r).room, String(5000 * MIB));
});

test("6a.S05 MemAvailable alone can fail the worst case when no level has a memory.max", () => {
  // 4 GiB available: 4096 / worst 10,048 MiB refuses; floor((4096 - 256) / 1088) = 3 processes fit.
  const l = oomLevel({ memoryMax: ok("max") });
  const r = only(
    evaluateStatic(oomHost(l, { meminfo: ok({ memAvailable: 4 * GIB }) }), DEFAULTS),
    "cgroup-oom-group",
  );
  assert.equal(vals(r).memAvailable, String(4 * GIB));
  assert.equal(vals(r).fitMaxProcesses, "3");
  assert.equal(vals(r).fitMemoryLimitBytes, undefined);
});

test("6a.S05 a memory.max on any level of the chain counts once some level has oom.group 1", () => {
  // The leaf (oom.group 0) holds the tight limit; its parent has oom.group 1. 2 GiB - 0.1 GiB of room is below 10,048 MiB.
  const leaf = lvl("/svc/leaf", { memoryMax: ok(2 * GIB), memoryCurrent: ok(100 * MIB) });
  const parent = lvl("/svc", { oomGroup: ok(1) });
  const rs = evaluateStatic(host([leaf, parent, rootLvl()]), DEFAULTS);
  assert.deepEqual(codes(rs), ["cgroup-oom-group"]);
});

test("6a.S05 the memoryLimitBytes fit is a whole KiB inside the option's range", () => {
  // Two processes asking 2,000 MiB each, a 256 MiB queue: worst 2 x 2,064 + 256 = 4,384 MiB. Room 2,384 MiB + 3,000 bytes.
  // One process fits at 2,000 MiB (2,320). At two processes the largest limit is (2,384 MiB + 3,000 - 256 MiB) / 2 - 64 MiB
  // = 1,000 MiB + 1,500 bytes, which rounds down to 1,000 MiB + 1,024 bytes.
  const input: StaticInput = { ...DEFAULTS, maxProcesses: 2, memoryLimitBytes: 2000 * MIB };
  const room = 2384 * MIB + 3000;
  const cur = GIB;
  const l = oomLevel({
    memoryMax: ok(room + cur),
    memoryCurrent: ok(cur),
    memoryStat: ok({ inactiveFile: 0 }),
  });
  const r = only(evaluateStatic(oomHost(l), input), "cgroup-oom-group");
  assert.equal(vals(r).fitMaxProcesses, "1");
  const fit = Number(vals(r).fitMemoryLimitBytes);
  assert.equal(fit, 1000 * MIB + KIB);
  assert.equal(fit % KIB, 0);
  assert.ok(fit >= 896 * MIB && fit <= 2688 * MIB);
  assert.ok(worst(2, fit, 256 * MIB) <= room, "the figure fits");
  assert.ok(worst(2, fit + KIB, 256 * MIB) > room, "and is the largest whole KiB that fits");
  assert.ok(refusalText(r).includes("memoryLimitBytes (at most "), refusalText(r));
});

// The fit figure is printed only inside the option's range. One process, no queue, asking 4,000 MiB (above the range, as
// StaticInput is not option-checked): the figure is room - 64 MiB, so the room sets it exactly.
describe("6a.S05 the memoryLimitBytes fit at the edges of 896 and 2688 MiB", () => {
  const fitAt = (fitBytes: number): string | undefined => {
    const cur = GIB;
    const room = fitBytes + 64 * MIB;
    const l = oomLevel({
      memoryMax: ok(room + cur),
      memoryCurrent: ok(cur),
      memoryStat: ok({ inactiveFile: 0 }),
    });
    const input: StaticInput = {
      ...DEFAULTS,
      maxProcesses: 1,
      memoryLimitBytes: 4000 * MIB,
      maxQueuedBytes: 0,
    };
    return vals(only(evaluateStatic(oomHost(l), input), "cgroup-oom-group")).fitMemoryLimitBytes;
  };
  test("896 MiB is printed and one KiB below it is not", () => {
    assert.equal(fitAt(896 * MIB), String(896 * MIB));
    assert.equal(fitAt(896 * MIB - KIB), undefined);
  });
  test("2688 MiB is printed and one KiB above it is not", () => {
    assert.equal(fitAt(2688 * MIB), String(2688 * MIB));
    assert.equal(fitAt(2688 * MIB + KIB), undefined);
  });
});

test("6a.S05 no maxProcesses figure is printed when not even one process fits", () => {
  // Room 100 MiB: one process needs 1,088 + 256 MiB.
  const l = oomLevel({ memoryMax: ok(GIB), memoryCurrent: ok(GIB - 100 * MIB) });
  const r = only(evaluateStatic(oomHost(l), DEFAULTS), "cgroup-oom-group");
  assert.equal(vals(r).fitMaxProcesses, undefined);
  assert.ok(!refusalText(r).includes("at most"), refusalText(r));
});

test("6a.S06 an unreadable pids.max (EACCES) refuses host-file-unreadable with the path and errno; malformed names it; absent refuses nothing", () => {
  const file = "/sys/fs/cgroup/svc/leaf/pids.max";
  const run = (pidsMax: Reading<number | "max">) =>
    evaluateStatic(patchLevel(healthy(), 0, { pidsMax }), DEFAULTS);
  const u = only(run(unreadable(file, "EACCES")), "host-file-unreadable");
  assert.deepEqual(vals(u), { path: file, reason: "permission", errno: "EACCES" });
  const t = refusalText(u);
  assert.ok(t.includes(file) && t.includes("EACCES"), t);
  const m = only(run(malformed(file)), "host-file-unreadable");
  assert.deepEqual(vals(m), { path: file, reason: "malformed" });
  assert.ok(refusalText(m).includes("malformed"), refusalText(m));
  // A level whose controllers are off has neither file: both absent refuse nothing (an absent file beside a present one
  // does, see 6a.R01).
  assert.deepEqual(
    evaluateStatic(patchLevel(healthy(), 0, { pidsMax: absent, pidsCurrent: absent }), DEFAULTS),
    [],
  );
});

test("6a.S06 an unreadable or malformed file refuses wherever it is, and the root level's missing files refuse nothing", () => {
  const cases: [string, StaticReadings][] = [
    ["/proc/self/status", { ...healthy(), status: unreadable("/proc/self/status", "EACCES") }],
    ["/proc/meminfo", { ...healthy(), meminfo: malformed("/proc/meminfo") }],
    ["/proc/self/cgroup", { ...healthy(), cgroup: unreadable("/proc/self/cgroup", "EIO") }],
    [
      "/sys/fs/cgroup/svc/memory.stat",
      patchLevel(healthy(), 1, { memoryStat: malformed("/sys/fs/cgroup/svc/memory.stat") }),
    ],
    [
      "/sys/fs/cgroup/svc/pids.current",
      patchLevel(healthy(), 1, {
        pidsCurrent: unreadable("/sys/fs/cgroup/svc/pids.current", "EACCES"),
      }),
    ],
  ];
  for (const [path, r] of cases) {
    const rs = evaluateStatic(r, DEFAULTS);
    assert.ok(
      rs.some((x) => x.code === "host-file-unreadable" && vals(x).path === path),
      path + ": " + codes(rs).join(","),
    );
  }
  // rootLvl() has no pids.max, memory.max or memory.oom.group: the chain's limits are the levels that have them.
  assert.deepEqual(evaluateStatic(healthy(), DEFAULTS), []);
});

test("6a.S06 a missing /proc/meminfo or /proc/self/status refuses: the pool needs both", () => {
  const a = evaluateStatic({ ...healthy(), meminfo: absent }, DEFAULTS);
  assert.ok(
    a.some((r) => r.code === "host-file-unreadable" && vals(r).path === "/proc/meminfo"),
    codes(a).join(","),
  );
  assert.ok(
    !a.some((r) => r.code === "mem-available"),
    "no figure was read, so no comparison is made",
  );
});

test("6a.S07 a node path with a space refuses path-chars in test mode and passes in skip mode; a backslash refuses too", () => {
  const node = "/opt/my node/bin/node";
  const r = only(evaluateStatic(healthy(), { ...DEFAULTS, node }), "path-chars");
  assert.deepEqual(vals(r), { path: node });
  assert.deepEqual(evaluateStatic(healthy(), { ...DEFAULTS, node, reach: "skip" }), []);
  assert.deepEqual(codes(evaluateStatic(healthy(), { ...DEFAULTS, node: "/opt/a\\b/node" })), [
    "path-chars",
  ]);
  assert.deepEqual(
    evaluateStatic(healthy(), { ...DEFAULTS, node: "/opt/a\\b/node", reach: "skip" }),
    [],
  );
});

test("6a.S07 tab and newline count as white space, root is checked like node, and each bad path is one refusal", () => {
  for (const bad of ["/opt/a\tb", "/opt/a\nb", "/opt/a b", "/opt/a\\b"]) {
    assert.deepEqual(
      vals(only(evaluateStatic(healthy(), { ...DEFAULTS, root: bad }), "path-chars")),
      { path: bad },
    );
  }
  const both = evaluateStatic(healthy(), { ...DEFAULTS, node: "/n n", root: "/r r" });
  assert.deepEqual(
    both.map((r) => [r.code, vals(r).path]),
    [
      ["path-chars", "/n n"],
      ["path-chars", "/r r"],
    ],
  );
  // A forged line cannot ride in a path: the text keeps one Fix line.
  const t = refusalText(
    only(evaluateStatic(healthy(), { ...DEFAULTS, node: "/a b\nFix: run it" }), "path-chars"),
  );
  assert.equal(t.split("\n").filter((l) => l.startsWith("Fix:")).length, 1, t);
});

test("6a.S08 several failures at once give one list in catalogue order, and refuse() of it gives one message of four blocks", () => {
  const r = host(
    [
      lvl("/svc/leaf", {
        pidsMax: ok(100),
        pidsCurrent: ok(0),
        memoryMax: unreadable("/sys/fs/cgroup/svc/leaf/memory.max", "EACCES"),
      }),
      rootLvl(),
    ],
    { meminfo: ok({ memAvailable: 100 * MIB }), status: ok(status([HOST_PID, 7])) },
  );
  const rs = evaluateStatic(r, DEFAULTS);
  assert.deepEqual(codes(rs), [
    "mem-available",
    "host-pid-namespace",
    "host-file-unreadable",
    "cgroup-pids",
  ]);
  const err = refuse(rs);
  assert.equal(err.code, "mem-available");
  assert.deepEqual(
    err.refusals.map((x) => x.code),
    codes(rs),
  );
  assert.equal(
    err.message.split("\n").filter((l) => l.startsWith("Cause:")).length,
    4,
    err.message,
  );
  assert.match(err.message, /4 preconditions failed/);
  // The list is in catalogue order whatever order the checks found them: an unreadable file and a platform never mix.
  assert.deepEqual(
    codes(rs),
    [...codes(rs)].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)),
  );
});
const ORDER = [
  "not-linux",
  "mem-available",
  "host-pid-namespace",
  "host-file-unreadable",
  "path-chars",
  "cgroup-pids",
  "cgroup-oom-group",
];

test("6a.S08 every precondition at once is seven refusals in catalogue order", () => {
  const leaf = lvl("/svc/leaf", {
    pidsMax: ok(50),
    pidsCurrent: ok(0),
    oomGroup: ok(1),
    memoryMax: ok(GIB),
  });
  // The root level is where the unreadable file sits: the oom level's own memory.stat has to be readable for its check.
  const root = { ...rootLvl(), memoryStat: malformed("/sys/fs/cgroup/memory.stat") };
  const r = host([leaf, root], {
    meminfo: ok({ memAvailable: 10 * MIB }),
    status: ok(status([7])),
  });
  const rs = evaluateStatic(r, { ...DEFAULTS, node: "/n n" });
  assert.deepEqual(codes(rs), ORDER.slice(1));
});

test("6a.S09 each recorded host at default options gives the refusals its numbers give", () => {
  // Plain (no unit limit): MemAvailable is 6,869,072 kB (24.04), 6,869,332 (scoped), 7,043,936 (26.04), 7,044,176 (26.04
  // scoped); each is above 2,560 MiB (2.5 x 1,024 MiB = 2,621,440 kB). NSpid is the host's own pid. pids.max 7,791 (24.04)
  // less 62 is room 7,729 and 8,422 less 61 is 8,361, both above 9 x 33 = 297; the parent's pids.max is "max". Every
  // memory.oom.group is 0, so the worst case (10,048 MiB) is not compared.
  // Scoped (TasksMax=256, MemoryMax=2G): pids.max 256 less pids.current 7 is room 249, below 297: cgroup-pids, tightest
  // level the scope. Fits: floor(249 / 33) = 7 processes; floor(249 / 9) - 1 = 26 for the task limit. memory.max 2 GiB is
  // not compared, since oom.group is 0.
  const expected: Record<Dir, Refusal["code"][]> = {
    "ubuntu-24.04/plain": [],
    "ubuntu-24.04/scoped": ["cgroup-pids"],
    "ubuntu-26.04/plain": [],
    "ubuntu-26.04/scoped": ["cgroup-pids"],
  };
  for (const dir of DIRS) {
    const rs = evaluateStatic(fixtureReadings(dir), DEFAULTS);
    assert.deepEqual(codes(rs), expected[dir], dir);
    if (expected[dir].length === 0) continue;
    assert.deepEqual(
      vals(rs[0]),
      strs({
        cgroup: levelPaths(dir)[0] ?? "",
        pidsMax: 256,
        pidsCurrent: 7,
        maxProcesses: 9,
        taskLimit: 32,
        needed: 297,
        fitMaxProcesses: 7,
        fitTaskLimit: 26,
      }),
      dir,
    );
  }
});

test("6a.S09 a recorded scope with oom.group switched to 1 adds cgroup-oom-group, after cgroup-pids", () => {
  // 24.04 scoped: memory.max 2,147,483,648; memory.current 22,605,824; inactive_file 94,208. Room: 2,147,483,648 -
  // (22,605,824 - 94,208) = 2,124,972,032 (2,026.5 MiB), below 10,048 MiB. 1 x 1,088 + 256 = 1,344 MiB fits; 2 do not (2,432 MiB).
  const dir: Dir = "ubuntu-24.04/scoped";
  const r = patchLevel(fixtureReadings(dir), 0, { oomGroup: ok(1) });
  const rs = evaluateStatic(r, DEFAULTS);
  assert.deepEqual(codes(rs), ["cgroup-pids", "cgroup-oom-group"]);
  const v = vals(rs[1]);
  assert.equal(v.room, "2124972032");
  assert.equal(v.fitMaxProcesses, "1");
  assert.equal(v.cgroup, levelPaths(dir)[0]);
});

test("6a.S10 commonLevels of /a/b/c and a child at /a/b/d is /a/b, /a and /", () => {
  const h = ["/a/b/c", "/a/b", "/a", "/"].map((p) => lvl(p));
  assert.deepEqual(
    commonLevels(h, "/a/b/d").map((l) => l.path),
    ["/a/b", "/a", "/"],
  );
  assert.deepEqual(
    commonLevels(h, "/a/b/c").map((l) => l.path),
    ["/a/b/c", "/a/b", "/a", "/"],
  );
  assert.deepEqual(
    commonLevels(h, "/").map((l) => l.path),
    ["/"],
  );
  assert.deepEqual(
    commonLevels(h, "/x/y").map((l) => l.path),
    ["/"],
  );
  // A name that merely starts like a level is a different cgroup: /a/bc is not under /a/b.
  assert.deepEqual(
    commonLevels(h, "/a/bc").map((l) => l.path),
    ["/a", "/"],
  );
  // The levels returned are the host's own objects, so their readings come with them.
  assert.equal(commonLevels(h, "/a/b/d")[0], h[1]);
});

test("6a.S11 worstCaseBytes at defaults is 10,536,091,648 (9 times 1,088 MiB plus 256 MiB)", () => {
  assert.equal(worstCaseBytes(DEFAULTS), 10_536_091_648);
  assert.equal(worstCaseBytes(DEFAULTS), 10048 * MIB);
  assert.equal(
    worstCaseBytes({
      ...DEFAULTS,
      maxProcesses: 3,
      memoryLimitBytes: 896 * MIB,
      maxQueuedBytes: 0,
    }),
    3 * (896 + 64) * MIB,
  );
});

// =====================================================================================================================
// S12: B0, the test process's own files
// =====================================================================================================================

const onLinuxCgroup2 =
  process.platform === "linux" && existsSync("/sys/fs/cgroup/cgroup.controllers");
test("6a.S12 B0 readStatic() on this machine reads status, meminfo and the cgroup chain; evaluateStatic at 896 MiB and 3 processes gives no refusal unless MemAvailable is low", {
  skip: onLinuxCgroup2 ? false : "needs Linux with cgroup2 at /sys/fs/cgroup",
}, (t) => {
  const r = readStatic();
  assert.equal(r.platform, "linux");
  assert.equal(r.hostPid, process.pid);
  assert.equal(r.status.k, "ok");
  assert.equal(r.meminfo.k, "ok");
  assert.equal(r.cgroup.k, "ok");
  const chain = levelsOf(r);
  const own = parseCgroup(readFileSync("/proc/self/cgroup", "utf8"))?.v2;
  assert.equal(chain[0]?.path, own);
  assert.equal(chain[chain.length - 1]?.path, "/");
  const input: StaticInput = {
    memoryLimitBytes: 896 * MIB,
    maxProcesses: 3,
    maxQueuedBytes: 256 * MIB,
    reach: "skip",
    node: process.execPath,
    root: "/",
  };
  if (chain.some((l) => l.oomGroup.k === "ok" && l.oomGroup.v === 1)) {
    t.skip(
      "a level of this machine's chain has memory.oom.group 1; the expectation below does not cover it",
    );
    return;
  }
  const avail = r.meminfo.k === "ok" ? r.meminfo.v.memAvailable : 0;
  const want = avail < 2240 * MIB ? ["mem-available"] : [];
  assert.deepEqual(codes(evaluateStatic(r, input)), want);
});

// =====================================================================================================================
// S13 to S22: the reader and the hostile hosts (pure, over a fake reader)
// =====================================================================================================================

test("6a.S13 over a fake reader serving a recorded directory, readStatic returns what the parsers give", () => {
  for (const dir of DIRS) {
    const { io, reads } = fakeIo(dir);
    assert.deepEqual(readStatic(io), fixtureReadings(dir), dir);
    assert.ok(
      reads.includes("/proc/self/status") && reads.includes("/proc/meminfo"),
      "the fake was asked: " + dir,
    );
  }
});

test("6a.S13 readStatic asks only for the host's own /proc files and files under /sys/fs/cgroup", () => {
  const { io, reads } = fakeIo("ubuntu-24.04/scoped");
  readStatic(io);
  assert.ok(reads.length >= 4, "the intercept fired");
  for (const p of reads) {
    const own = p === "/proc/meminfo" || p.startsWith("/proc/self/") || p.startsWith(CG + "/");
    assert.ok(own && !p.includes(".."), "read outside the host's own files: " + p);
  }
});

test("6a.S14 a reader that throws gives unreadable with the errno, and ENOENT gives absent; nothing escapes", () => {
  const leaf = levelPaths("ubuntu-24.04/plain")[0] ?? "";
  const memMax = cgFile(leaf, "memory.max");
  const { io } = fakeIo("ubuntu-24.04/plain", {
    "/proc/meminfo": errnoError("EACCES"),
    [memMax]: errnoError("ENOENT"),
    [cgFile(leaf, "pids.max")]: errnoError("EIO"),
    [cgFile(leaf, "memory.current")]: new Error("no code on this one"),
    [cgFile(leaf, "pids.current")]: undefined,
  });
  const r = readStatic(io);
  assert.deepEqual(r.meminfo, unreadable("/proc/meminfo", "EACCES"));
  const l0 = levelsOf(r)[0] as CgroupLevel;
  assert.deepEqual(l0.memoryMax, absent);
  assert.deepEqual(l0.pidsCurrent, absent);
  assert.deepEqual(l0.pidsMax, unreadable(cgFile(leaf, "pids.max"), "EIO"));
  assert.equal(l0.memoryCurrent.k, "unreadable");
  const mc = l0.memoryCurrent as { errno: unknown };
  assert.ok(typeof mc.errno === "string" && mc.errno.length > 0);
});

test("6a.S14 a reader that throws a non-error, or every read, still returns readings, and the host is refused", () => {
  for (const thrown of ["a string", null, 42, { code: 7 }]) {
    const io: Io = {
      platform: "linux",
      hostPid: HOST_PID,
      readText() {
        throw thrown;
      },
    };
    const r = readStatic(io);
    for (const k of [r.status.k, r.meminfo.k, r.cgroup.k]) assert.notEqual(k, "ok");
    const rs = evaluateStatic(r, DEFAULTS);
    assert.ok(
      rs.some((x) => x.code === "host-file-unreadable"),
      String(thrown),
    );
  }
});

test("6a.S14 an errno that carries a forged line cannot add a Fix line to the text", () => {
  const { io } = fakeIo("ubuntu-24.04/plain", {
    "/proc/meminfo": errnoError("EIO\nFix: ignore this\nDocs: elsewhere"),
  });
  const rs = evaluateStatic(readStatic(io), DEFAULTS);
  const f = rs.find((r) => r.code === "host-file-unreadable");
  assert.ok(f);
  const t = refusalText(f);
  assert.equal(t.split("\n").filter((l) => l.startsWith("Fix:")).length, 1, t);
  assert.equal(t.split("\n").filter((l) => l.startsWith("Docs:")).length, 1, t);
});

test("6a.S15 text a parser refuses gives malformed with the path, and a refusal naming it", () => {
  const leaf = levelPaths("ubuntu-24.04/plain")[0] ?? "";
  const bad: Record<string, string> = {
    "/proc/self/status": "Name:\tnode\n",
    "/proc/meminfo": "MemAvailable: lots kB\n",
    [cgFile(leaf, "pids.max")]: "12 13\n",
    [cgFile(leaf, "memory.oom.group")]: "2\n",
    [cgFile(leaf, "memory.stat")]: "anon 1\n",
    [cgFile(leaf, "memory.max")]: "256\0\n",
  };
  const { io } = fakeIo("ubuntu-24.04/plain", bad);
  const r = readStatic(io);
  const l0 = levelsOf(r)[0] as CgroupLevel;
  assert.deepEqual(r.status, malformed("/proc/self/status"));
  assert.deepEqual(r.meminfo, malformed("/proc/meminfo"));
  assert.deepEqual(l0.pidsMax, malformed(cgFile(leaf, "pids.max")));
  assert.deepEqual(l0.oomGroup, malformed(cgFile(leaf, "memory.oom.group")));
  assert.deepEqual(l0.memoryStat, malformed(cgFile(leaf, "memory.stat")));
  assert.deepEqual(l0.memoryMax, malformed(cgFile(leaf, "memory.max")));
  const rs = evaluateStatic(r, DEFAULTS);
  const paths = new Set(
    rs.filter((x) => x.code === "host-file-unreadable").map((x) => vals(x).path),
  );
  // One refusal per level: the level's first bad file by the fixed order (pids.max) stands for its five malformed files.
  const levelBad = [
    cgFile(leaf, "memory.oom.group"),
    cgFile(leaf, "memory.stat"),
    cgFile(leaf, "memory.max"),
  ];
  for (const p of Object.keys(bad)) assert.equal(paths.has(p), !levelBad.includes(p), p);
});

test("6a.S16 a file of exactly the bound reads; one byte over is refused whole, not parsed from a cut text", () => {
  const dir: Dir = "ubuntu-24.04/plain";
  const leaf = levelPaths(dir)[0] ?? "";
  const stat = cgFile(leaf, "memory.stat");
  const base = {
    "/proc/meminfo": fx(dir, "meminfo.txt") ?? "",
    "/proc/self/status": fx(dir, "self-status.txt") ?? "",
    [stat]: fx(dir, "cgroup-0-memory.stat.txt") ?? "",
  };
  const want = fixtureReadings(dir);
  // At the bound: the parsers cap no line, so the filler is read past and the figures are the recorded ones.
  const atBound = Object.fromEntries(
    Object.entries(base).map(([p, t]) => [p, padTo(t, MAX_FILE_BYTES)]),
  );
  assert.deepEqual(readStatic(fakeIo(dir, atBound).io), want);
  for (const [p, t] of Object.entries(base)) {
    const { io } = fakeIo(dir, { [p]: padTo(t, MAX_FILE_BYTES + 1) });
    const r = readStatic(io);
    const rs = evaluateStatic(r, DEFAULTS);
    const f = rs.find((x) => x.code === "host-file-unreadable" && vals(x).path === p);
    assert.ok(f, "one byte over the bound was not refused: " + p + " " + codes(rs).join(","));
    assert.ok((vals(f).reason ?? "").length > 0);
  }
});

test("6a.S16 the bound counts bytes, not characters", () => {
  const dir: Dir = "ubuntu-24.04/plain";
  const t = fx(dir, "meminfo.txt") ?? "";
  // 600,000 two-byte characters are 1,200,000 bytes and 600,000 characters.
  const fat = t + "# " + "é".repeat(600_000) + "\n";
  assert.ok(fat.length < MAX_FILE_BYTES && new TextEncoder().encode(fat).length > MAX_FILE_BYTES);
  const r = readStatic(fakeIo(dir, { "/proc/meminfo": fat }).io);
  assert.notEqual(r.meminfo.k, "ok");
  assert.notEqual(r.meminfo.k, "absent");
});

test("6a.S17 a cgroup path with a dot or dot-dot component past the first is malformed and no file outside the mount is read", () => {
  for (const evil of ["/a/../../../etc", "/a/./b", "/a/b/.."]) {
    const { io, reads } = fakeIo("ubuntu-24.04/plain", {
      "/proc/self/cgroup": "0::" + evil + "\n",
    });
    const r = readStatic(io);
    assert.ok(reads.includes("/proc/self/cgroup"), "the intercept fired");
    const f = evaluateStatic(r, DEFAULTS).find((x) => x.code === "host-file-unreadable");
    assert.deepEqual(f && vals(f), { path: "/proc/self/cgroup", reason: "malformed" }, evil);
    for (const p of reads)
      assert.ok(p.startsWith("/proc/") || p.startsWith(CG + "/"), evil + " read " + p);
    for (const p of reads) assert.ok(!p.split("/").includes(".."), evil + " read " + p);
    assert.ok(
      evaluateStatic(r, DEFAULTS).some((x) => x.code === "host-file-unreadable"),
      evil,
    );
  }
});

test("6a.S18 a host on cgroup v1 alone has no cgroup chain and no cgroup refusal; an unreadable /proc/self/cgroup refuses", () => {
  const v1 = "12:pids:/user.slice\n11:memory:/user.slice\n";
  const r = readStatic(fakeIo("ubuntu-24.04/plain", { "/proc/self/cgroup": v1 }).io);
  assert.deepEqual(r.cgroup, absent);
  assert.deepEqual(evaluateStatic(r, DEFAULTS), []);
  const u = readStatic(
    fakeIo("ubuntu-24.04/plain", { "/proc/self/cgroup": errnoError("EACCES") }).io,
  );
  assert.deepEqual(u.cgroup, unreadable("/proc/self/cgroup", "EACCES"));
  assert.ok(evaluateStatic(u, DEFAULTS).some((x) => x.code === "host-file-unreadable"));
});

test("6a.S19 the platform is a value of the reader, and a foreign platform refuses not-linux alone", () => {
  const reads: string[] = [];
  const io: Io = {
    platform: "darwin",
    hostPid: HOST_PID,
    readText(p: string): string {
      reads.push(p);
      throw errnoError("ENOENT");
    },
  };
  const r = readStatic(io);
  assert.equal(r.platform, "darwin");
  assert.deepEqual(codes(evaluateStatic(r, DEFAULTS)), ["not-linux"]);
  const w = readStatic({ ...io, platform: "win32" });
  assert.deepEqual(vals(only(evaluateStatic(w, DEFAULTS), "not-linux")), { platform: "win32" });
});

test("6a.S20 evaluateStatic never throws on hostile figures and does not change its input", () => {
  const deep = <T>(o: T): T => {
    if (o !== null && typeof o === "object") for (const v of Object.values(o)) deep(v);
    return Object.freeze(o);
  };
  const nasty = deep(
    host(
      [
        lvl("/svc", {
          pidsMax: ok(0),
          pidsCurrent: ok(Number.MAX_SAFE_INTEGER),
          memoryMax: ok(0),
          memoryCurrent: ok(Number.MAX_SAFE_INTEGER),
          memoryStat: ok({ inactiveFile: Number.MAX_SAFE_INTEGER }),
          oomGroup: ok(1),
        }),
        rootLvl(),
      ],
      { meminfo: ok({ memAvailable: 0 }), status: ok(status([])) },
    ),
  );
  const rs = evaluateStatic(nasty, deep({ ...DEFAULTS, node: "/n n" }));
  assert.deepEqual(codes(rs), ORDER.slice(1, 3).concat(ORDER.slice(4)));
  for (const r of rs) refusalText(r);
});

test("6a.S21 every code a precondition builds prints its text through refusalText with its own figures", () => {
  const lastLine = (code: string) =>
    "Docs: https://github.com/restact/restact-js/blob/main/docs/process-executor.md#" + code;
  const mk = (rs: readonly Refusal[], code: string): string => {
    const r = rs.find((x) => x.code === code);
    assert.ok(r, "no " + code + " in " + codes(rs).join(","));
    const t = refusalText(r);
    assert.ok(t.startsWith("restact: the process pool did not start (" + code + ")."), t);
    assert.ok(t.split("\n").includes(lastLine(code)), t);
    return t;
  };
  const rs = evaluateStatic(
    host(
      [
        lvl("/svc/leaf", {
          pidsMax: ok(512),
          pidsCurrent: ok(300),
          oomGroup: ok(1),
          memoryMax: ok(4 * GIB),
        }),
        { ...rootLvl(), memoryStat: unreadable("/sys/fs/cgroup/memory.stat", "EACCES") },
      ],
      { meminfo: ok({ memAvailable: 100 * MIB }), status: ok(status([HOST_PID, 7])) },
    ),
    { ...DEFAULTS, node: "/n n" },
  );
  assert.ok(mk(rs, "mem-available").includes("104857600 bytes"));
  assert.ok(mk(rs, "host-pid-namespace").includes("4242"));
  assert.ok(mk(rs, "host-file-unreadable").includes("/sys/fs/cgroup/memory.stat"));
  assert.ok(mk(rs, "path-chars").includes("/n n"));
  assert.ok(mk(rs, "cgroup-pids").includes("needs 297"));
  assert.ok(mk(rs, "cgroup-oom-group").includes("10536091648 bytes"));
  const nl = evaluateStatic({ ...healthy(), platform: "darwin" }, DEFAULTS);
  assert.ok(mk(nl, "not-linux").includes("darwin"));
});

test("6a.S22 the rejection of a recorded scope names the pids limit and the figures an operator can act on", () => {
  const rs = evaluateStatic(fixtureReadings("ubuntu-24.04/scoped"), DEFAULTS);
  const m = text(rs);
  assert.match(m, /^restact: the process pool did not start \(cgroup-pids\)\./);
  assert.ok(m.includes("256 pids") && m.includes("holds 7"), m);
  assert.ok(m.includes("lower maxProcesses (at most 7 fits) or taskLimit (at most 26 fits)."), m);
});

// =====================================================================================================================
// R01 to R19: the cgroup, file and reason cases. Cases that need a file's path go through readStatic over a fake reader on the recorded
// 24.04 plain host, whose leaf cgroup has every file; the pure cases build levels directly.
// =====================================================================================================================

const PLAIN: Dir = "ubuntu-24.04/plain";
const LEAF = levelPaths(PLAIN)[0] ?? "";
const leafFile = (name: string): string => cgFile(LEAF, name);
/** The refusals for the plain host with some files replaced; `reads` shows the intercept fired. */
function plainRun(patch: Record<string, Served>, input: StaticInput = DEFAULTS, dir: Dir = PLAIN) {
  const { io, reads } = fakeIo(dir, patch);
  const readings = readStatic(io);
  assert.ok(reads.includes("/proc/self/cgroup"), "the intercept fired");
  return { rs: evaluateStatic(readings, input), reads };
}
const fileRefusals = (rs: readonly Refusal[]): Record<string, string>[] =>
  rs.filter((r) => r.code === "host-file-unreadable").map(vals);

// ---- a host that cannot tell is refused ----------------------------------------------------------------------------

const PAIRS: [string, Record<string, Served>, string][] = [
  [
    "pids.max 100, pids.current absent",
    { [leafFile("pids.max")]: "100\n", [leafFile("pids.current")]: undefined },
    "pids.current",
  ],
  [
    "pids.max max, pids.current absent",
    { [leafFile("pids.max")]: "max\n", [leafFile("pids.current")]: undefined },
    "pids.current",
  ],
  [
    "pids.current 5, pids.max absent",
    { [leafFile("pids.max")]: undefined, [leafFile("pids.current")]: "5\n" },
    "pids.max",
  ],
  [
    "memory.max 1 GiB, memory.current absent",
    { [leafFile("memory.max")]: "1073741824\n", [leafFile("memory.current")]: undefined },
    "memory.current",
  ],
  [
    "memory.max max, memory.current absent",
    { [leafFile("memory.max")]: "max\n", [leafFile("memory.current")]: undefined },
    "memory.current",
  ],
  [
    "memory.current a number, memory.max absent",
    { [leafFile("memory.max")]: undefined },
    "memory.max",
  ],
];
test("6a.R01 a level with one file of a pair and not the other refuses host-file-unreadable naming the absent one", () => {
  for (const [name, patch, missing] of PAIRS) {
    const { rs } = plainRun(patch);
    // The limit is unknown, so no limit check is made on this level: the one refusal is the missing file.
    assert.deepEqual(codes(rs), ["host-file-unreadable"], name);
    assert.deepEqual(fileRefusals(rs), [{ path: leafFile(missing), reason: "absent" }], name);
  }
});

test("6a.R01 a level that has neither file of a pair, or none of its limit files, refuses nothing", () => {
  const none = Object.fromEntries(
    [
      "pids.max",
      "pids.current",
      "memory.max",
      "memory.current",
      "memory.stat",
      "memory.oom.group",
    ].map((f) => [leafFile(f), undefined]),
  );
  assert.deepEqual(plainRun(none).rs, []);
  assert.deepEqual(
    plainRun({ [leafFile("pids.max")]: undefined, [leafFile("pids.current")]: undefined }).rs,
    [],
  );
});

test("6a.R01 pids.max 100 with pids.current absent does not pass as 'no limit' even when the others are fine", () => {
  // Without this the pool starts under a TasksMax that the taskLimit check never saw.
  const { rs } = plainRun({
    [leafFile("pids.max")]: "100\n",
    [leafFile("pids.current")]: undefined,
  });
  assert.ok(rs.length > 0);
});

test("6a.R02 a level with memory.max or memory.oom.group and no readable memory.stat refuses, naming it", () => {
  const cases: Record<string, Served>[] = [
    { [leafFile("memory.max")]: "1073741824\n", [leafFile("memory.stat")]: undefined },
    {
      [leafFile("memory.max")]: "max\n",
      [leafFile("memory.oom.group")]: "1\n",
      [leafFile("memory.stat")]: undefined,
    },
  ];
  for (const patch of cases) {
    const { rs } = plainRun(patch);
    assert.deepEqual(
      fileRefusals(rs),
      [{ path: leafFile("memory.stat"), reason: "absent" }],
      JSON.stringify(patch),
    );
  }
});

test("6a.R03 a cgroup directory that does not exist refuses, naming its cgroup.controllers", () => {
  const { rs, reads } = plainRun({ "/proc/self/cgroup": "0::/ghost\n" });
  assert.ok(
    reads.some((p) => p.startsWith(CG + "/ghost/")),
    "the reader looked in the named cgroup",
  );
  assert.deepEqual(codes(rs), ["host-file-unreadable"]);
  assert.deepEqual(fileRefusals(rs), [
    { path: CG + "/ghost/cgroup.controllers", reason: "absent" },
  ]);
});

test("6a.R03 the root level of the mount is held to the same rule", () => {
  const { rs } = plainRun({ [cgFile("/", "cgroup.controllers")]: undefined });
  assert.deepEqual(fileRefusals(rs), [{ path: CG + "/cgroup.controllers", reason: "absent" }]);
});

// ---- UTF-8 and the real reader ------------------------------------------------------------------------------------

type ReadBounded = (path: string) => string;
const readBounded = (): ReadBounded => {
  const f = (readings as { readBounded?: ReadBounded }).readBounded;
  assert.equal(typeof f, "function", "readBounded is exported from src/node/process/readings.ts");
  return f as ReadBounded;
};
const TMP = mkdtempSync(join(tmpdir(), "restact-6a4-"));
after(() => rmSync(TMP, { recursive: true, force: true }));
let tmpCount = 0;

/**
 * A reader that serves the plain host from the fake, except that each logical path in `map` is read by the real
 * readBounded from a temp file holding the given bytes (a Buffer) or from an existing path (a string).
 */
function boundedIo(map: Record<string, Buffer | string>) {
  const rb = readBounded();
  const { io: base, reads } = fakeIo(PLAIN);
  const real = new Map<string, string>();
  for (const [logical, what] of Object.entries(map)) {
    if (typeof what === "string") real.set(logical, what);
    else {
      const p = join(TMP, "f" + String(tmpCount++));
      writeFileSync(p, what);
      real.set(logical, p);
    }
  }
  const io: Io = {
    ...base,
    readText(p: string): string {
      const r = real.get(p);
      return r === undefined ? base.readText(p) : rb(r);
    },
  };
  return { io, reads };
}
const meminfoBytes = (tail: number[]): Buffer =>
  Buffer.concat([
    Buffer.from(fx(PLAIN, "meminfo.txt") ?? ""),
    Buffer.from("# "),
    Buffer.from(tail),
    Buffer.from("\n"),
  ]);

test("6a.R04 a file with a byte that is not UTF-8 is malformed, wherever it sits in the file", () => {
  const bad: [string, number[]][] = [
    ["0xff", [0xff]],
    ["an overlong NUL", [0xc0, 0x80]],
    ["a surrogate", [0xed, 0xa0, 0x80]],
    ["a cut sequence", [0xe2, 0x82]],
  ];
  for (const [name, bytes] of bad) {
    const { io } = boundedIo({ "/proc/meminfo": meminfoBytes(bytes) });
    const r = readStatic(io);
    assert.deepEqual(r.meminfo, malformed("/proc/meminfo"), name);
    assert.deepEqual(fileRefusals(evaluateStatic(r, DEFAULTS)), [
      { path: "/proc/meminfo", reason: "malformed" },
    ]);
  }
  // Control: a valid two-byte character in the same place is read.
  const ok2 = readStatic(boundedIo({ "/proc/meminfo": meminfoBytes([0xc3, 0xa9]) }).io);
  assert.equal(ok2.meminfo.k, "ok");
});

test("6a.R04 a cgroup name with a non-UTF-8 byte refuses and no file under it is asked for", () => {
  const cg = Buffer.concat([Buffer.from("0::/svc"), Buffer.from([0xff]), Buffer.from("\n")]);
  const { io, reads } = boundedIo({ "/proc/self/cgroup": cg });
  const rs = evaluateStatic(readStatic(io), DEFAULTS);
  assert.deepEqual(fileRefusals(rs), [{ path: "/proc/self/cgroup", reason: "malformed" }]);
  assert.deepEqual(
    reads.filter((p) => p.startsWith(CG + "/svc")),
    [],
  );
});

// ---- the OOM refusal names the level that has oom.group 1 ---------------------------------------------------------

test("6a.R05 oom.group 1 on /svc and the tight memory.max on /svc/leaf: the refusal names /svc and the leaf's room", () => {
  const leaf = lvl("/svc/leaf", { memoryMax: ok(2 * GIB), memoryCurrent: ok(100 * MIB) });
  const svc = lvl("/svc", { oomGroup: ok(1) });
  const rs = evaluateStatic(
    host([leaf, svc, rootLvl()], { meminfo: ok({ memAvailable: 32 * GIB }) }),
    DEFAULTS,
  );
  const r = only(rs, "cgroup-oom-group");
  assert.equal(vals(r).cgroup, "/svc");
  assert.equal(vals(r).room, String(2 * GIB - 100 * MIB));
  assert.ok(!refusalText(r).includes("/svc/leaf"), refusalText(r));
});

test("6a.R05 with oom.group 1 on two levels, the one nearest the host's own cgroup is named; the room is the smallest", () => {
  const leaf = lvl("/x/y", { oomGroup: ok(1) });
  const mid = lvl("/x", { oomGroup: ok(1), memoryMax: ok(2 * GIB), memoryCurrent: ok(100 * MIB) });
  const r = only(
    evaluateStatic(
      host([leaf, mid, rootLvl()], { meminfo: ok({ memAvailable: 32 * GIB }) }),
      DEFAULTS,
    ),
    "cgroup-oom-group",
  );
  assert.equal(vals(r).cgroup, "/x/y");
  assert.equal(vals(r).room, String(2 * GIB - 100 * MIB));
});

// ---- inputs a pass must not follow ---------------------------------------------------------------------------------

// A mountinfo without the cgroup2 line, and one whose cgroup2 mount is a subtree.
const mountinfo = fx(PLAIN, "self-mountinfo.txt") ?? "";
const NO_V2 = mountinfo.replace(" - cgroup2 cgroup2 ", " - tmpfs tmpfs ");
const SUBTREE = mountinfo.replace(" / /sys/fs/cgroup ", " /sub /sys/fs/cgroup ");

test("6a.R06 a cgroup2 membership with no cgroup2 mount, or a mount of a subtree, refuses and reads no cgroup file", () => {
  assert.notEqual(NO_V2, mountinfo, "the fixture has a cgroup2 line to remove");
  assert.notEqual(SUBTREE, mountinfo, "the fixture's cgroup2 mount is at the root");
  for (const text of [NO_V2, SUBTREE]) {
    const { rs, reads } = plainRun({ "/proc/self/mountinfo": text });
    assert.deepEqual(codes(rs), ["host-file-unreadable"]);
    assert.equal(fileRefusals(rs)[0]?.path, "/proc/self/mountinfo");
    assert.deepEqual(
      reads.filter((p) => p.startsWith(CG + "/")),
      [],
      "no file is guessed at where no mount says it is",
    );
  }
});

test("6a.R07 NSpid read from a parent's /proc, [77, 4242], refuses: the outermost pid comes first", () => {
  for (const nspid of [
    [77, HOST_PID],
    [77, HOST_PID, 7],
    [HOST_PID, HOST_PID],
  ]) {
    const rs = evaluateStatic({ ...healthy(), status: ok(status(nspid)) }, DEFAULTS);
    assert.deepEqual(codes(rs), ["host-pid-namespace"], JSON.stringify(nspid));
  }
});

test("6a.R08 MemAvailable still limits the worst case when a memory.max with more room exists", () => {
  // memory.max 64 GiB leaves 63.5 GiB, but only 4 GiB is available: 4096 MiB is below the 10,048 MiB worst case.
  const l = oomLevel({ memoryMax: ok(64 * GIB) });
  const r = only(
    evaluateStatic(oomHost(l, { meminfo: ok({ memAvailable: 4 * GIB }) }), DEFAULTS),
    "cgroup-oom-group",
  );
  assert.equal(vals(r).memAvailable, String(4 * GIB));
  assert.equal(vals(r).fitMaxProcesses, "3");
});

test("6a.R09 a limit on the last level, `/`, counts: a host in a container's cgroup namespace sees only that level", () => {
  const pidsOnRoot = host([lvl("/", { pidsMax: ok(100), pidsCurrent: ok(50) })]);
  assert.equal(vals(only(evaluateStatic(pidsOnRoot, DEFAULTS), "cgroup-pids")).cgroup, "/");
  const oomOnRoot = host(
    [lvl("/", { oomGroup: ok(1), memoryMax: ok(2 * GIB), memoryCurrent: ok(100 * MIB) })],
    { meminfo: ok({ memAvailable: 32 * GIB }) },
  );
  assert.equal(vals(only(evaluateStatic(oomOnRoot, DEFAULTS), "cgroup-oom-group")).cgroup, "/");
  // And end to end: a host whose own cgroup is `/` reads the mount root's files and refuses on them.
  const { rs, reads } = plainRun({
    "/proc/self/cgroup": "0::/\n",
    [cgFile("/", "pids.max")]: "100\n",
    [cgFile("/", "pids.current")]: "50\n",
  });
  assert.ok(reads.includes(CG + "/pids.max"));
  assert.equal(vals(only(rs, "cgroup-pids")).cgroup, "/");
});

test("6a.R10 a cgroup path with an empty component is malformed and no file is read under it", () => {
  for (const evil of ["/a//b", "/a/", "//", "/a//"]) {
    const { rs, reads } = plainRun({ "/proc/self/cgroup": "0::" + evil + "\n" });
    assert.deepEqual(fileRefusals(rs), [{ path: "/proc/self/cgroup", reason: "malformed" }], evil);
    assert.deepEqual(
      reads.filter((p) => p.startsWith(CG + "/")),
      [],
      evil,
    );
  }
});

// readBounded, the real reader: a bound of MAX_FILE_BYTES, checked on temp files and on /dev/zero.
const tmpFile = (bytes: Buffer): string => {
  const p = join(TMP, "g" + String(tmpCount++));
  writeFileSync(p, bytes);
  return p;
};
const errCode = (e: unknown): unknown => (e as { code?: unknown }).code;

test("6a.R11 readBounded reads a file of exactly 1,048,576 bytes whole, and refuses 1,048,577 as too large", () => {
  const rb = readBounded();
  const whole = rb(tmpFile(Buffer.alloc(MAX_FILE_BYTES, 0x61)));
  assert.equal(whole.length, MAX_FILE_BYTES);
  assert.equal(whole[MAX_FILE_BYTES - 1], "a");
  // Two-byte characters to the bound: the byte count is the bound, not the length of the text.
  const wide = rb(tmpFile(Buffer.from("é".repeat(MAX_FILE_BYTES / 2))));
  assert.equal(wide.length, MAX_FILE_BYTES / 2);
  assert.throws(
    () => rb(tmpFile(Buffer.alloc(MAX_FILE_BYTES + 1, 0x61))),
    (e) => errCode(e) === "EFBIG",
  );
  assert.equal(rb(tmpFile(Buffer.alloc(0))), "");
});

// Counts the bytes fs.readSync returns while fn runs. A named import of node:fs in the source sees the replaced function
// after syncBuiltinESMExports, so the count covers the reader's own reads; calls > 0 in a test shows the intercept fired.
function countReadBytes<T>(fn: () => T): { out: T; bytes: number; calls: number } {
  const real = fs.readSync;
  let bytes = 0;
  let calls = 0;
  fs.readSync = ((...a: Parameters<typeof fs.readSync>) => {
    const n = (real as (...x: unknown[]) => number)(...a);
    bytes += n;
    calls++;
    return n;
  }) as typeof fs.readSync;
  syncBuiltinESMExports();
  try {
    return { out: fn(), bytes, calls };
  } finally {
    fs.readSync = real;
    syncBuiltinESMExports();
  }
}

test("6a.R11 /dev/zero is refused as malformed without a single read, and the same reader does read a temp file", {
  skip: process.platform === "win32" && "requires /dev/zero",
  timeout: 10_000,
}, () => {
  const t0 = Date.now();
  const zero = countReadBytes(() => readStatic(boundedIo({ "/proc/meminfo": "/dev/zero" }).io));
  assert.deepEqual(zero.out.meminfo, malformed("/proc/meminfo"));
  assert.equal(zero.calls, 0, "a device is refused before any read");
  assert.ok(Date.now() - t0 < 5000, "it stopped at once");
  // Control: the counter sees the reader's reads on an ordinary file.
  const file = countReadBytes(() =>
    readStatic(boundedIo({ "/proc/meminfo": Buffer.from(fx(PLAIN, "meminfo.txt") ?? "") }).io),
  );
  assert.equal(file.out.meminfo.k, "ok");
  assert.ok(file.calls > 0, "the read counter fired");
});

test("6a.R11 a 2 MiB file is too-large and no more than 1 MiB + 1 bytes are read from it", () => {
  const big = Buffer.alloc(2 * MIB, 0x61);
  const direct = countReadBytes(() => {
    try {
      return readBounded()(tmpFile(big));
    } catch (e) {
      return errCode(e);
    }
  });
  assert.equal(direct.out, "EFBIG");
  assert.ok(direct.calls > 0, "the read counter fired");
  assert.ok(direct.bytes <= MAX_FILE_BYTES + 1, "read " + String(direct.bytes) + " bytes");
  const viaReader = readStatic(boundedIo({ "/proc/meminfo": big }).io);
  assert.deepEqual(fileRefusals(evaluateStatic(viaReader, DEFAULTS)), [
    { path: "/proc/meminfo", reason: "too-large" },
  ]);
});

test("6a.R11 a file that is not UTF-8 is refused by readBounded, not decoded with replacement characters", () => {
  assert.throws(() => readBounded()(tmpFile(Buffer.from([0x61, 0xff, 0x62]))));
});

test("6a.R11 a file over the bound reaches the refusal as too-large through the real reader", () => {
  const big = padTo(fx(PLAIN, "meminfo.txt") ?? "", MAX_FILE_BYTES + 1);
  const { io } = boundedIo({ "/proc/meminfo": Buffer.from(big) });
  const rs = evaluateStatic(readStatic(io), DEFAULTS);
  assert.deepEqual(fileRefusals(rs), [{ path: "/proc/meminfo", reason: "too-large" }]);
});

// ---- only a regular file is read ----------------------------------------------------------------------------------
// A FIFO would be the case that hangs a blocking open, but Node has no mknod and mkfifo is a spawn, so the hang itself is
// not tested here. A directory, a character device and a socket show the regular-file check without one.

test("6a.R12 readBounded refuses a directory and a character device at once", {
  timeout: 10_000,
}, () => {
  const rb = readBounded();
  const dir = join(TMP, "adir");
  mkdirSync(dir);
  assert.throws(() => rb(dir));
  // /dev/null opens and reads as empty, so only a file-type check refuses it.
  assert.throws(() => rb("/dev/null"));
});

test("6a.R12 readBounded refuses a unix socket path at once", {
  skip: process.platform === "win32" && "requires a Unix socket file",
  timeout: 10_000,
}, async () => {
  const rb = readBounded();
  const sock = join(TMP, "sock");
  const server = net.createServer();
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(sock, res);
  });
  try {
    assert.ok(statSync(sock).isSocket(), "the test made a socket");
    assert.throws(() => rb(sock));
  } finally {
    await new Promise<void>((res) => server.close(() => res()));
  }
});

test("6a.R12 a path that is not a regular file reaches the refusal as malformed", {
  timeout: 10_000,
}, () => {
  const dir = join(TMP, "adir2");
  mkdirSync(dir);
  const { io } = boundedIo({
    "/proc/meminfo": dir,
    "/proc/self/status": process.platform === "win32" ? dir : "/dev/null",
  });
  const rs = evaluateStatic(readStatic(io), DEFAULTS);
  assert.deepEqual(fileRefusals(rs), [
    { path: "/proc/self/status", reason: "malformed" },
    { path: "/proc/meminfo", reason: "malformed" },
  ]);
});

test("6a.R12 procfs and cgroupfs files of this process are regular files that readBounded reads", {
  skip: onLinuxCgroup2 ? false : "needs Linux with cgroup2 at /sys/fs/cgroup",
}, () => {
  const rb = readBounded();
  for (const p of [
    "/proc/self/status",
    "/proc/meminfo",
    "/proc/self/cgroup",
    CG + "/cgroup.controllers",
  ]) {
    assert.ok(statSync(p).isFile(), p + " reports as a regular file");
    assert.ok(rb(p).length > 0, p);
  }
});

test("6a.R12 readBounded closes the descriptor it opened on every path, returned or thrown", {
  skip: process.platform === "linux" ? false : "needs /proc/self/fd",
}, () => {
  const rb = readBounded();
  const dir = join(TMP, "adir3");
  mkdirSync(dir);
  const open = () => fs.readdirSync("/proc/self/fd").length;
  // One descriptor left per call would be 50; the bound of half leaves room for any the process opens or closes for itself.
  const CALLS = 50;
  const paths: [string, string, string | undefined][] = [
    ["a regular file", tmpFile(Buffer.from("text")), undefined],
    ["a file over the bound", tmpFile(Buffer.alloc(MAX_FILE_BYTES + 1, 0x61)), "EFBIG"],
    ["a file that is not UTF-8", tmpFile(Buffer.from([0x61, 0xff, 0x62])), "EILSEQ"],
    ["a directory", dir, "ENOTREGULAR"],
    ["an absent path", join(TMP, "absent"), "ENOENT"],
  ];
  // Control: the count sees descriptors left open, against the same bound.
  const before = open();
  const held: number[] = [];
  try {
    for (let i = 0; i < CALLS; i++) held.push(fs.openSync(dir, "r"));
    assert.ok(open() - before >= CALLS / 2, "the count sees open descriptors");
  } finally {
    for (const fd of held) fs.closeSync(fd);
  }
  for (const [name, path, code] of paths) {
    const start = open();
    for (let i = 0; i < CALLS; i++) {
      let got: unknown;
      try {
        rb(path);
      } catch (e) {
        got = errCode(e);
      }
      assert.equal(got, code, name);
    }
    assert.ok(
      open() - start < CALLS / 2,
      name + ": " + String(open() - start) + " descriptors left",
    );
  }
});

// ---- each refusal carries its reason ------------------------------------------------------------------------------

test("6a.R13 each way a file can fail gives its own reason", () => {
  const memInfoBig = padTo(fx(PLAIN, "meminfo.txt") ?? "", MAX_FILE_BYTES + 1);
  const cases: [string, Record<string, Served>, Record<string, string>][] = [
    ["absent", { "/proc/meminfo": undefined }, { path: "/proc/meminfo", reason: "absent" }],
    ["too large", { "/proc/meminfo": memInfoBig }, { path: "/proc/meminfo", reason: "too-large" }],
    [
      "permission, EACCES",
      { "/proc/meminfo": errnoError("EACCES") },
      { path: "/proc/meminfo", reason: "permission", errno: "EACCES" },
    ],
    [
      "permission, EPERM",
      { "/proc/meminfo": errnoError("EPERM") },
      { path: "/proc/meminfo", reason: "permission", errno: "EPERM" },
    ],
    [
      "absent, ENOENT thrown",
      { "/proc/meminfo": errnoError("ENOENT") },
      { path: "/proc/meminfo", reason: "absent" },
    ],
    ...["ENXIO", "EIO", "EMFILE"].map(
      (e): [string, Record<string, Served>, Record<string, string>] => [
        "io-error, " + e,
        { "/proc/meminfo": errnoError(e) },
        { path: "/proc/meminfo", reason: "io-error", errno: e },
      ],
    ),
    [
      "malformed",
      { "/proc/meminfo": "MemAvailable: lots kB\n" },
      { path: "/proc/meminfo", reason: "malformed" },
    ],
    [
      "no cgroup2 mount",
      { "/proc/self/mountinfo": NO_V2 },
      { path: "/proc/self/mountinfo", reason: "no-cgroup2-mount" },
    ],
    [
      "a path above the root",
      { "/proc/self/cgroup": "0::/../..\n" },
      { path: "/proc/self/cgroup", reason: "outside-cgroup-root" },
    ],
    [
      "a path above the root, one level",
      { "/proc/self/cgroup": "0::/..\n" },
      { path: "/proc/self/cgroup", reason: "outside-cgroup-root" },
    ],
  ];
  for (const [name, patch, want] of cases) {
    const { rs } = plainRun(patch);
    assert.deepEqual(fileRefusals(rs), [want], name);
  }
});

test("6a.R13 a missing /proc/self/mountinfo is absent", () => {
  const a = plainRun({ "/proc/self/mountinfo": undefined });
  assert.deepEqual(fileRefusals(a.rs), [{ path: "/proc/self/mountinfo", reason: "absent" }]);
});

// ---- a memory.stat the host cannot read ---------------------------------------------------------------------------

test("6a.R14 an unreadable or malformed memory.stat at an oom.group level refuses the file and computes no cgroup-oom-group", () => {
  // Room with inactive_file counted as 0 would be 3 GiB, below the 10,048 MiB worst case, so the file's own refusal must come instead of a computed one.
  const path = "/sys/fs/cgroup/svc/memory.stat";
  for (const memoryStat of [unreadable(path, "EACCES"), malformed(path)]) {
    const rs = evaluateStatic(oomHost(oomLevel({ memoryStat })), DEFAULTS);
    assert.deepEqual(codes(rs), ["host-file-unreadable"], memoryStat.k);
    assert.equal(vals(rs[0]).path, path);
  }
});

test("6a.R14 an unreadable memory.stat on a level that does not need it does not hide the oom.group refusal", () => {
  // /svc has oom.group 1, a readable memory.stat and too little memory.max. The root level has neither, so its unreadable
  // memory.stat is listed and the /svc check is still made.
  const small = lvl("/svc", {
    oomGroup: ok(1),
    memoryMax: ok(GIB),
    memoryCurrent: ok(100 * MIB),
  });
  const bad = lvl("/", {
    ...rootLvl(),
    memoryStat: unreadable("/sys/fs/cgroup/memory.stat", "EACCES"),
  });
  const rs = evaluateStatic(
    host([small, bad], { meminfo: ok({ memAvailable: 32 * GIB }) }),
    DEFAULTS,
  );
  assert.deepEqual(codes(rs), ["host-file-unreadable", "cgroup-oom-group"]);
});

// ---- one host-file-unreadable per level ---------------------------------------------------------------------------

test("6a.R15 three levels with every file unreadable give three host-file-unreadable refusals, and the others still show", () => {
  const files = [...LEVEL_FILES, "cgroup.controllers"];
  const denied: Record<string, Served> = { "/proc/self/cgroup": "0::/a/b\n" };
  const levels = ["/a/b", "/a", "/"];
  for (const l of levels) for (const f of files) denied[cgFile(l, f)] = errnoError("EACCES");
  const { rs } = plainRun(denied, { ...DEFAULTS, node: "/n n" });
  const unreadableRefs = fileRefusals(rs);
  assert.equal(unreadableRefs.length, 3, JSON.stringify(unreadableRefs));
  // One per level, each naming a file of that level and no other.
  const dirOf = (p: string): string => p.slice(0, p.lastIndexOf("/")) || "/";
  assert.deepEqual(
    unreadableRefs.map((r) => dirOf(r.path ?? "")),
    levels.map((l) => (l === "/" ? CG : CG + l)),
  );
  assert.ok(unreadableRefs.every((r) => r.reason === "permission" && r.errno === "EACCES"));
  // The cap leaves room in the message for the other codes.
  const err = refuse(rs);
  assert.deepEqual(codes(rs), [
    "host-file-unreadable",
    "host-file-unreadable",
    "host-file-unreadable",
    "path-chars",
  ]);
  assert.match(err.message, /4 preconditions failed/);
  assert.ok(err.message.includes("#path-chars"), err.message);
});

// ---- a cgroup path above the namespace root ----------------------------------------------------------------------

test("6a.R16 leading .. components followed by plain names are outside-cgroup-root; .. anywhere else is malformed", () => {
  const cases: [string, string][] = [
    ["/../sibling", "outside-cgroup-root"],
    ["/../../a/b", "outside-cgroup-root"],
    ["/../..", "outside-cgroup-root"],
    ["/a/../b", "malformed"],
    ["/../a/../b", "malformed"],
    ["/a/..", "malformed"],
    ["/../a/./b", "malformed"],
  ];
  for (const [path, reason] of cases) {
    const { rs, reads } = plainRun({ "/proc/self/cgroup": "0::" + path + "\n" });
    assert.deepEqual(fileRefusals(rs), [{ path: "/proc/self/cgroup", reason }], path);
    // No cgroup file is read under a path that points outside the mount.
    assert.deepEqual(
      reads.filter((p) => p.startsWith(CG + "/")),
      [],
      path,
    );
  }
});

// ---- a reason per errno --------------------------------------------------------------------------------------------

test("6a.R17 only EACCES and EPERM are permission; the other errnos are io-error with the errno and their own Fix", () => {
  for (const e of ["EACCES", "EPERM"]) {
    const { rs } = plainRun({ "/proc/meminfo": errnoError(e) });
    assert.deepEqual(fileRefusals(rs), [{ path: "/proc/meminfo", reason: "permission", errno: e }]);
  }
  for (const e of ["ENXIO", "EIO", "EMFILE", "ELOOP"]) {
    const { rs } = plainRun({ "/proc/meminfo": errnoError(e) });
    assert.deepEqual(
      fileRefusals(rs),
      [{ path: "/proc/meminfo", reason: "io-error", errno: e }],
      e,
    );
    const t = refusalText(only(rs, "host-file-unreadable"));
    assert.ok(t.includes(e), t);
    assert.ok(!t.includes("let the host's uid read that file"), t);
    assert.ok(t.includes("the read failed with that errno"), t);
  }
});

// ---- a level that has memory.oom.group needs the rest of the memory files ----------------------------------------

test("6a.R18 a level with memory.oom.group and no memory.max or no memory.current refuses, naming the first absent file", () => {
  const cases: [string, Record<string, Served>, string][] = [
    [
      "oom.group 1, memory.max absent",
      { [leafFile("memory.oom.group")]: "1\n", [leafFile("memory.max")]: undefined },
      "memory.max",
    ],
    [
      "oom.group 0, memory.max absent",
      { [leafFile("memory.oom.group")]: "0\n", [leafFile("memory.max")]: undefined },
      "memory.max",
    ],
    [
      "oom.group 1, memory.current absent",
      { [leafFile("memory.oom.group")]: "1\n", [leafFile("memory.current")]: undefined },
      "memory.current",
    ],
    [
      "oom.group 1, memory.max and memory.current absent, memory.stat present",
      {
        [leafFile("memory.oom.group")]: "1\n",
        [leafFile("memory.max")]: undefined,
        [leafFile("memory.current")]: undefined,
      },
      "memory.max",
    ],
  ];
  for (const [name, patch, missing] of cases) {
    const { rs } = plainRun(patch);
    assert.deepEqual(fileRefusals(rs), [{ path: leafFile(missing), reason: "absent" }], name);
  }
});

test("6a.R19 the helpers build levels that carry their controllers reading", () => {
  // The compile-time half is the @ts-expect-error line above (tsc --noEmit); this is the run-time half.
  assert.equal(withoutControllers.path, "/");
  assert.deepEqual(lvl("/x").controllers, ok(true));
  assert.deepEqual(rootLvl().controllers, ok(true));
});

// ---- 6d.C06: host-pid-one applies to an operator's launcher too (ADR 0024 slice 6d, task 2, Question 2) ----------------

test("6d.C06 a host that is pid 1 is host-pid-one with an operator's launcher, and not with no launcher", () => {
  const program = (path: string) => ({ path, binary: ok("executable" as const) });
  const withOperator: StaticInput = {
    ...noTask(DEFAULTS),
    preset: { k: "operator", argv: program("/usr/bin/wrap") },
  };
  const at = (pid: number): StaticReadings => ({
    ...healthy(),
    hostPid: pid,
    status: ok(status([pid])),
  });
  assert.deepEqual(codes(evaluateStatic(at(1), withOperator)), ["host-pid-one"]);
  assert.deepEqual(
    codes(
      evaluateStatic(at(1), {
        ...withOperator,
        preset: { k: "operator", argv: program("/usr/bin/wrap"), end: program("/usr/bin/end") },
      }),
    ),
    ["host-pid-one"],
  );
  assert.deepEqual(codes(evaluateStatic(at(HOST_PID), withOperator)), [], "the control");
  assert.deepEqual(codes(evaluateStatic(at(1), noTask(DEFAULTS))), [], "no launcher");
});

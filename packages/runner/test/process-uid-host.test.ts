// Task 6c.2: the host readings of the uid preset and its setpriv probe (ADR 0024 sections 7 and 8; design note, "Task
// 6c.2"). Ids 6c.H01 and H02 are pure (the evaluator with a uid preset, with a bubblewrap preset and with none);
// H03 and H04 are B0 (readUidStatics over this host's own files and over directories under $XDG_RUNTIME_DIR) beside
// pure tests of the same reads over an injected io; H05 to H07 are B1 (the real /usr/bin/setpriv as this test's own
// uid), beside pure tests of the probe over an injected ProbeIo.
//
// B1 bound: this file starts at most 3 setpriv processes, one at a time, each with an empty environment and a 5 s timeout
// (H05: the probe's run, 1, the "--version" alone that a failed probe would run is answered by a fake; H06: the probe's
// first run, 1, the "--version" alone that follows is answered by a fake; H07: one slot argv). They run as the test's
// own uid. H07 would change a uid if its process held CAP_SETUID, so H05 to H07 each skip, with a stated reason, unless
// the test is not uid 0, its CapEff, CapPrm, CapInh and CapAmb (read from /proc/self/status) hold neither CAP_SETUID
// nor CAP_SETGID, the effective uid is not 0, /usr/bin/setpriv has no setuid or setgid bit and getcap (not a setpriv
// process; skipped when it is not installed) prints no file capability for it. A missing
// /usr/bin/setpriv fails them with a message. The last test reads /proc's entries once for a process of uid 65000. No
// test sets RESTACT_UID, RESTACT_BWRAP or RESTACT_PROOF_LIVE, and none starts podman, bwrap, unshare or sudo.
//
// Shapes the note leaves open:
//  1. src/node/process/uid.ts exports readUidStatics(range, io?) and probeSetpriv(argv, io?). readUidStatics is
//     synchronous, like readStatic. range is { uidBase, slots } as judgeRange takes it. The default io reads this host.
//  2. UidIo is StaticIo (platform, hostPid, readText) plus realpath(path): string, lstat(path): { uid, mode } (as
//     node:fs lstatSync gives them), tmpdir(): string and compileCacheDir(): string | undefined. A throw from any of them
//     carries an errno string in .code. The default io reads os.tmpdir() and module.getCompileCacheDir() at each call,
//     so a test sets TMPDIR.
//  3. UidStatics is { range, uidMap, gidMap, files: { passwd, group, subuid, subgid }, procMounts, tmpdir,
//     compileCache }. Each but range is a Reading (readings.ts): uidMap and gidMap hold judgeRange's IdRange lists
//     (/proc/self/uid_map, gid_map), each of files an IdSpan list (parseIdFile of /etc/passwd, group, subuid, subgid),
//     procMounts every mount of /proc/self/mountinfo whose point is "/proc" as { point, fsType, superOptions } (superOptions
//     is the mountinfo line's last field split on ","), and tmpdir a ChainLink list. compileCache is the same reading of the
//     compile cache's chain, or undefined when module.getCompileCacheDir() is undefined. A ChainLink's mode may carry the
//     file type bits; judgeSlotWritable masks them.
//  4. A chain is the realpath of the directory, then lstat of it and of each ancestor up to "/" (the parent of a path is
//     its dirname), in that order, "/" last, no gap. lstat is never asked about a path outside the chain.
//  5. StaticInput.preset is a union. The uid member is { k: "uid", statics, binary, probe? }: binary is a
//     Reading of "executable" | "not-regular" | "not-executable" for /usr/bin/setpriv, as bubblewrap's is, and probe is
//     probeSetpriv's result. The bubblewrap member has no k and is as 6b made it. evaluateStatic adds, for the uid member,
//     host-pid-one (as for bubblewrap) and the six codes of the catalogue (uid-capabilities, setpriv-absent,
//     setpriv-options, uid-range, uid-proc-hidden, uid-tmp-writable), after cgroup-oom-group, in catalogue order.
//     uid-capabilities comes from judgeUidHost on the host's status (r.status), uid-tmp-writable from judgeSlotWritable
//     with the host's effective uid, "tmpdir" before "compile-cache".
//  6. An id file that is absent (ENOENT) is a Reading of absent and no refusal. One that is there and cannot be read is
//     host-file-unreadable with its path and reason "permission" and errno "EACCES", as any host file.
//  7. H01's list for a uid preset on a host that fails everything is, in catalogue order (src/process/refusals.ts):
//     mem-available, host-pid-one, cgroup-pids, uid-capabilities, setpriv-absent, setpriv-options, uid-range,
//     uid-proc-hidden, uid-tmp-writable. cgroup-oom-group, path-chars and host-file-unreadable are not in it.
//  8. probeSetpriv(argv, io?) is 6b's probeBubblewrap with the program setpriv: an argv whose first element is not an
//     absolute path throws a TypeError and runs nothing. It runs argv once with an empty environment, a timeout of at most
//     5 s and 4096 bytes kept a stream. On exit 0 it gives { ok: true, version }, the first printable line of stdout cut as
//     in 6b. On anything else (a nonzero exit, a signal, a timeout, a failed spawn) it runs [SETPRIV, "--version"] alone
//     and gives { code: "setpriv-options", values: { status, version } }, status "exit 1" for exit 1. The io is 6b's
//     ProbeIo, from src/node/process/bubblewrap.ts.
//  9. H07 runs slotArgv(65000) then "/bin/sh", "-c", ":" with the options of its own, an empty environment and a 5 s
//     timeout, and expects exit 127 with nothing on stdout.
// The tests that intercept something (TMPDIR in H04, the fake io, the fake ProbeIo) assert the intercept fired.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  accessSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { getCompileCacheDir } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { makeProbeIo, realProbeIo } from "../src/node/process/bubblewrap.ts";
import { readStatic } from "../src/node/process/readings.ts";
import * as uidNode from "../src/node/process/uid.ts";
import { probeSetpriv, readSetprivBinary, readUidStatics } from "../src/node/process/uid.ts";
import type { SystemLayout } from "../src/process/bubblewrap.ts";
import type { Reading, StaticInput, StaticReadings } from "../src/process/preconditions.ts";
import { evaluateStatic } from "../src/process/preconditions.ts";
import { parseIdMap, type Status } from "../src/process/procfs.ts";
import type { Refusal } from "../src/process/refusals.ts";
import { refuse } from "../src/process/refusals.ts";
import * as uidPure from "../src/process/uid.ts";
import { parseIdFile, SETPRIV, setprivProbeArgv, slotArgv } from "../src/process/uid.ts";
import { LINUX } from "./process-proof-helpers.ts";
import { ownCaps, setprivSkip } from "./process-uid-helpers.ts";

const MIB = 1_048_576;
const GIB = 1024 * MIB;
const VERSION = /^setpriv from util-linux \d+\.\d+(\.\d+)?$/;
const codes = (rs: readonly Refusal[]): string[] => rs.map((r) => r.code);
const errno = (code: string): Error => Object.assign(new Error(code), { code });
const ok = <T>(v: T): Reading<T> => ({ k: "ok", v });

// ---- the evaluator with a uid preset (6c.H01, 6c.H02) -------------------------------------------------------------

const HOST_PID = 4242;
const status = (pid: number, o: Partial<Status> = {}): Status => ({
  pid,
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
  nspid: [pid],
  ...o,
});
// The four capabilities (CAP_KILL, CAP_SETGID, CAP_SETUID, CAP_SETPCAP) in every set, as a non-root host with them as
// ambient capabilities holds them.
const FOUR_HELD = { capInh: 0x1e0n, capPrm: 0x1e0n, capEff: 0x1e0n, capAmb: 0x1e0n };
// A host with the four capabilities, the container's root here: what the preset needs.
const rootStatus = (pid: number): Status =>
  status(pid, { uid: [0, 0, 0, 0], gid: [0, 0, 0, 0], capEff: 0x1e0n });
// A host with no cgroup readings (cgroup v1 alone reads as absent): the file checks refuse nothing.
const host = (o: Partial<StaticReadings> = {}): StaticReadings => ({
  platform: "linux",
  hostPid: HOST_PID,
  status: ok(rootStatus(HOST_PID)),
  meminfo: ok({ memAvailable: 16 * GIB }),
  cgroup: { k: "absent" },
  ...o,
});
const pid1 = (o: Partial<StaticReadings> = {}): StaticReadings =>
  host({ hostPid: 1, status: ok(rootStatus(1)), ...o });
const INPUT: StaticInput = {
  memoryLimitBytes: 1024 * MIB,
  maxProcesses: 9,
  taskLimit: 32,
  maxQueuedBytes: 256 * MIB,
  reach: "test",
  node: "/usr/bin/node",
  root: "/opt/restact",
};

const RANGE = { uidBase: 2000, slots: 9 }; // ids 2000 to 2009, 2009 the spare
const MAP = [{ inside: 0, outside: 0, count: 4294967295 }];
const link = (path: string, uid = 0, mode = 0o755) => ({ path, uid, mode });
const goodStatics = (o: Record<string, unknown> = {}) => ({
  range: RANGE,
  uidMap: ok(MAP),
  gidMap: ok(MAP),
  files: {
    passwd: ok([{ first: 0, count: 1 }]),
    group: ok([{ first: 0, count: 1 }]),
    subuid: { k: "absent" },
    subgid: { k: "absent" },
  },
  procMounts: ok([{ point: "/proc", fsType: "proc", superOptions: ["rw"] }]),
  // The host's uid is the status's effective uid: the healthy host here is root, so root owns every link.
  tmpdir: ok([link("/srv/tmp", 0, 0o700), link("/srv"), link("/")]),
  compileCache: undefined,
  ...o,
});
const SETPRIV_VERSION = "setpriv from util-linux 2.42.4";
const FILE_BITS = 0o100000;
const DIR_BITS = 0o040000;
// /usr/bin/setpriv, /usr/bin, /usr and / as lstat reports them (type bits in the mode), all root's and closed (6c task 8).
const goodChain = (over: Record<string, { uid?: number; mode?: number }> = {}) =>
  [
    link(SETPRIV, 0, FILE_BITS | 0o755),
    link("/usr/bin", 0, DIR_BITS | 0o755),
    link("/usr", 0, DIR_BITS | 0o755),
    link("/", 0, DIR_BITS | 0o755),
  ].map((l) => ({ ...l, ...(over[l.path] ?? {}) }));
const programEntry = (path: string, mode: number) => ({
  program: "/usr/bin/cat",
  path,
  uid: 0,
  mode,
});
const goodPrograms = () => ok([programEntry("/usr/bin/cat", FILE_BITS | 0o755)]);
// The proof reads the chain and runs the probe only when the binary reads executable, so a healthy input for any other
// binary reading carries neither; a test that wants one passes it by name (and is then testing the guard against it).
const withUid = (o: Record<string, unknown> = {}, statics = goodStatics()): StaticInput => {
  const preset: Record<string, unknown> = {
    k: "uid",
    statics,
    binary: ok("executable"),
    chain: ok(goodChain()),
    programs: goodPrograms(),
    probe: { ok: true, version: SETPRIV_VERSION },
    ...o,
  };
  // The list is read only where the chain passes.
  const c = preset["chain"] as Reading<Parameters<typeof uidPure.judgeSetprivChain>[0]> | undefined;
  if (c?.k !== "ok" || uidPure.judgeSetprivChain(c.v) !== undefined) {
    if (!("programs" in o)) delete preset["programs"];
  }
  const b = preset["binary"] as Reading<string>;
  if (!(b.k === "ok" && b.v === "executable")) {
    if (!("chain" in o)) delete preset["chain"];
    if (!("probe" in o)) delete preset["probe"];
    if (!("programs" in o)) delete preset["programs"];
  }
  return { ...INPUT, preset } as unknown as StaticInput;
};

test("6c.H01 a uid preset on a healthy root host with every reading good refuses nothing", () => {
  assert.deepEqual(evaluateStatic(host(), withUid()), []);
});

test("6c.H01 the seven codes join 6a's mem-available and cgroup-pids in one list, in catalogue order", () => {
  // 6a's two (a level with room for 100 pids; 9 x 33 = 297 are needed) around the uid preset's seven, each once.
  const level = {
    path: "/svc",
    controllers: ok<true>(true),
    pidsMax: ok(100),
    pidsCurrent: ok(0),
    memoryMax: ok("max" as const),
    memoryCurrent: ok(MIB),
    memoryStat: ok({ inactiveFile: 0 }),
    oomGroup: ok(0 as const),
  };
  const r = pid1({
    meminfo: ok({ memAvailable: 100 * MIB }),
    cgroup: ok([level]),
    status: ok(status(1)), // uid 1001 and no capability
  });
  const statics = goodStatics({
    uidMap: ok([{ inside: 0, outside: 0, count: 2009 }]), // ids to 2008: the spare 2009 is unmapped
    procMounts: ok([{ point: "/proc", fsType: "proc", superOptions: ["rw", "hidepid=2"] }]),
    tmpdir: ok([link("/srv/tmp", 1001, 0o1777), link("/srv"), link("/")]),
  });
  const rs = evaluateStatic(
    r,
    withUid(
      {
        binary: { k: "absent" },
      },
      statics,
    ),
  );
  assert.deepEqual(codes(rs), [
    "mem-available",
    "host-pid-one",
    "cgroup-pids",
    "uid-capabilities",
    "setpriv-absent",
    "uid-range",
    "uid-proc-hidden",
    "uid-tmp-writable",
  ]);
  const at = (c: string) => rs.find((x) => x.code === c)?.values;
  assert.deepEqual(at("uid-capabilities"), {
    uid: 1001,
    missing: "CAP_KILL,CAP_SETGID,CAP_SETUID,CAP_SETPCAP",
    capEff: "0000000000000000",
    capAmb: "0000000000000000",
  });
  assert.deepEqual(at("setpriv-absent"), { path: "/usr/bin/setpriv", found: "absent" });
  assert.deepEqual(at("uid-range"), { id: 2009, place: "uid_map" });
  assert.deepEqual(at("uid-proc-hidden"), { option: "hidepid=2" });
  assert.deepEqual(at("uid-tmp-writable"), {
    kind: "tmpdir",
    path: "/srv/tmp",
    owner: 1001,
    mode: "1777",
  });
});

test("6c.H01 a host whose effective uid is 1001 owns its tmp chain and is refused for its capabilities alone", () => {
  // The host's uid is the status's effective uid (the second of the four): a tmp directory owned by it is writable only by
  // it, so the tmp judge passes; the capability check is what refuses a host with none. The real uid differs, so reading
  // the first of the four would make 1001 a stranger to the chain.
  const own = goodStatics({ tmpdir: ok([link("/srv/tmp", 1001, 0o700), link("/srv"), link("/")]) });
  const rs = evaluateStatic(
    host({ status: ok(status(HOST_PID, { uid: [2222, 1001, 1001, 1001] })) }),
    withUid({}, own),
  );
  assert.deepEqual(codes(rs), ["uid-capabilities"]);
  assert.equal(
    rs.some((r) => r.code === "uid-tmp-writable"),
    false,
  );
});

// The same host with the four capabilities in its effective and ambient sets is a healthy one: the uid is not what the
// preset asks for.
test("6c.H01 a host that is uid 1001 with the four capabilities, owning its tmp chain, refuses nothing", () => {
  const own = goodStatics({ tmpdir: ok([link("/srv/tmp", 1001, 0o700), link("/srv"), link("/")]) });
  const caps = status(HOST_PID, { uid: [1001, 1001, 1001, 1001], ...FOUR_HELD });
  assert.deepEqual(evaluateStatic(host({ status: ok(caps) }), withUid({}, own)), []);
});

// Negative: setpriv gets only the host's ambient set when the host is not uid 0, so the effective set alone is no host.
test("6c.H01 a uid 1001 host with the four effective and none ambient is refused for all four", () => {
  const own = goodStatics({ tmpdir: ok([link("/srv/tmp", 1001, 0o700), link("/srv"), link("/")]) });
  const caps = status(HOST_PID, {
    uid: [1001, 1001, 1001, 1001],
    capInh: 0x1e0n,
    capPrm: 0x1e0n,
    capEff: 0x1e0n,
    capAmb: 0n,
  });
  assert.deepEqual(evaluateStatic(host({ status: ok(caps) }), withUid({}, own)), [
    {
      code: "uid-capabilities",
      values: {
        uid: 1001,
        missing: "CAP_KILL,CAP_SETGID,CAP_SETUID,CAP_SETPCAP",
        capEff: "00000000000001e0",
        capAmb: "0000000000000000",
      },
    },
  ]);
});

test("6c.H01 a uid 1001 host with the four effective and three ambient is refused for the one ambient lacks", () => {
  const own = goodStatics({ tmpdir: ok([link("/srv/tmp", 1001, 0o700), link("/srv"), link("/")]) });
  const caps = status(HOST_PID, {
    uid: [1001, 1001, 1001, 1001],
    ...FOUR_HELD,
    capAmb: 0x1a0n,
  });
  assert.deepEqual(evaluateStatic(host({ status: ok(caps) }), withUid({}, own)), [
    {
      code: "uid-capabilities",
      values: {
        uid: 1001,
        missing: "CAP_SETGID",
        capEff: "00000000000001e0",
        capAmb: "00000000000001a0",
      },
    },
  ]);
});

// A root host is judged on its effective set alone: the same empty ambient set refuses nothing for uid 0.
test("6c.H01 a root host with the four effective and an empty ambient set refuses nothing", () => {
  assert.deepEqual(evaluateStatic(host(), withUid({}, goodStatics())), []);
});

// Negative: a host without the four is refused whatever its uid, and the text never asks for uid 0.
test("6c.H01 a uid 1001 host with three of the four capabilities is refused naming the one it lacks", () => {
  const caps = status(HOST_PID, {
    uid: [1001, 1001, 1001, 1001],
    ...FOUR_HELD,
    capEff: 0x1c0n,
    capAmb: 0x1c0n,
  });
  const own = goodStatics({ tmpdir: ok([link("/srv/tmp", 1001, 0o700), link("/srv"), link("/")]) });
  assert.deepEqual(evaluateStatic(host({ status: ok(caps) }), withUid({}, own)), [
    {
      code: "uid-capabilities",
      values: {
        uid: 1001,
        missing: "CAP_KILL",
        capEff: "00000000000001c0",
        capAmb: "00000000000001c0",
      },
    },
  ]);
});

// A range that holds the host's own id is refused from the files and the status alone, before any process is scanned.
// maxProcesses is the range's slots; 3 slots and the spare are the ids 998 to 1001.
const nonRoot = (o: Partial<Status> = {}) =>
  status(HOST_PID, {
    uid: [1000, 1000, 1000, 1000],
    gid: [1000, 1000, 1000, 1000],
    ...FOUR_HELD,
    ...o,
  });
const small = (range: { uidBase: number; slots: number }, statics = {}) =>
  ({
    ...withUid(
      {},
      goodStatics({
        range,
        tmpdir: ok([link("/srv/tmp", 1000, 0o700), link("/srv"), link("/")]),
        ...statics,
      }),
    ),
    maxProcesses: range.slots,
  }) as StaticInput;

test("6c.H01 a uid 1000 host with the four capabilities and uidBase 998 is refused for the id 1000 alone", () => {
  const rs = evaluateStatic(host({ status: ok(nonRoot()) }), small({ uidBase: 998, slots: 3 }));
  // The id 1000 is both the host's uid and its gid: one refusal, naming the uid.
  assert.deepEqual(rs, [
    { code: "uid-range", values: { id: 1000, place: "the host's own uid", fitUidBase: 98304 } },
  ]);
  assert.equal(
    rs.some((r) => r.code === "uid-capabilities"),
    false,
  );
});

test("6c.H01 the host's own gid refuses too, and a gid that differs from the uid is found by its own id", () => {
  const rs = evaluateStatic(
    host({ status: ok(nonRoot({ gid: [1500, 1500, 1500, 1500] })) }),
    small({ uidBase: 1499, slots: 2 }),
  );
  assert.deepEqual(rs, [
    { code: "uid-range", values: { id: 1500, place: "the host's own gid", fitUidBase: 98304 } },
  ]);
});

test("6c.H01 a supplementary group of the host's status refuses, for a root host and a uid 1000 host", () => {
  for (const s of [
    { ...rootStatus(HOST_PID), groups: [0, 2001] },
    nonRoot({ groups: [4, 2001] }),
  ]) {
    assert.deepEqual(
      evaluateStatic(
        host({ status: ok(s) }),
        small(
          { uidBase: 2000, slots: 3 },
          // The tmpdir is the host's own, so the range alone refuses.
          { tmpdir: ok([link("/srv/tmp", s.uid[0], 0o700), link("/srv"), link("/")]) },
        ),
      ),
      [
        {
          code: "uid-range",
          values: { id: 2001, place: "one of the host's supplementary groups", fitUidBase: 98304 },
        },
      ],
      "uid " + String(s.uid[0]),
    );
  }
});

// Under a root host nothing changes: the range starts at 1, so ids 0 never meet it.
test("6c.H01 a root host with a range at 1 refuses nothing for its own ids", () => {
  assert.deepEqual(
    evaluateStatic(
      host(),
      small(
        { uidBase: 1, slots: 3 },
        { tmpdir: ok([link("/srv/tmp", 0, 0o700), link("/srv"), link("/")]) },
      ),
    ),
    [],
  );
});

// A judge whose input could not be read is not run: the unreadable status is its own refusal, and the range, which needs
// the host's ids, is not judged without them.
test("6c.H01 an unreadable host status refuses once and does not judge the range against missing ids", () => {
  const unreadable: Reading<Status> = {
    k: "unreadable",
    path: "/proc/self/status",
    errno: "EACCES",
  };
  const rs = evaluateStatic(
    host({ status: unreadable }),
    small(
      { uidBase: 998, slots: 3 },
      { files: { ...goodStatics().files, passwd: ok([{ first: 999, count: 1 }]) } },
    ),
  );
  assert.equal(
    rs.some((r) => r.code === "uid-range"),
    false,
    codes(rs).join(),
  );
  assert.ok(rs.length > 0, "the unreadable status is refused");
});

test("6c.H01 a setpriv that is not a regular file or not executable is setpriv-absent naming what was found", () => {
  for (const found of ["not-regular", "not-executable"] as const) {
    assert.deepEqual(evaluateStatic(host(), withUid({ binary: ok(found) })), [
      { code: "setpriv-absent", values: { path: "/usr/bin/setpriv", found } },
    ]);
  }
});

test("6c.H01 an unreadable binary reading refuses as an unreadable file and makes no setpriv-absent", () => {
  const binary: Reading<"executable"> = { k: "unreadable", path: SETPRIV, errno: "EACCES" };
  assert.deepEqual(evaluateStatic(host(), withUid({ binary })), [
    {
      code: "host-file-unreadable",
      values: { path: SETPRIV, reason: "permission", errno: "EACCES" },
    },
  ]);
});

// ---- 6c.N06: setpriv's chain in the evaluator (task 8, issue 558) ----------------------------------------------------

test("6c.N06 pure: a chain whose /usr/bin is owned by 1000 is setpriv-writable alone, and the probe is not asked for", () => {
  // No probe is given: the host runs setpriv with its four capabilities only after the chain passes, so the evaluator
  // needs no result.
  const chain = ok(goodChain({ "/usr/bin": { uid: 1000 } }));
  assert.deepEqual(evaluateStatic(host(), withUid({ chain, probe: undefined })), [
    {
      code: "setpriv-writable",
      values: { path: "/usr/bin", kind: "directory", owner: 1000, mode: "755" },
    },
  ]);
  // A link, a group-writable file and an other-writable root each refuse in the same place.
  for (const [over, want] of [
    [{ "/usr": { mode: 0o120777 } }, { path: "/usr", kind: "link", owner: 0, mode: "777" }],
    [
      { [SETPRIV]: { mode: FILE_BITS | 0o775 } },
      { path: SETPRIV, kind: "file", owner: 0, mode: "775" },
    ],
    [{ "/": { mode: DIR_BITS | 0o757 } }, { path: "/", kind: "directory", owner: 0, mode: "757" }],
  ] as const) {
    assert.deepEqual(
      evaluateStatic(host(), withUid({ chain: ok(goodChain(over)), probe: undefined })),
      [{ code: "setpriv-writable", values: want }],
      want.path,
    );
  }
});

test("6c.N06 pure: setpriv-absent, setpriv-writable and setpriv-options each join the rejection in catalogue order", () => {
  const statics = goodStatics({
    uidMap: ok([{ inside: 0, outside: 0, count: 2009 }]), // the spare 2009 is unmapped
    tmpdir: ok([link("/srv/tmp", 1001, 0o1777), link("/srv"), link("/")]),
  });
  const nonRoot = () => host({ status: ok(status(HOST_PID)) }); // uid 1001, no capability
  const tail = ["uid-range", "uid-tmp-writable"];
  // No chain and no probe go with a binary that is not executable: neither was read or run.
  assert.deepEqual(
    codes(evaluateStatic(nonRoot(), withUid({ binary: ok("not-regular") }, statics))),
    ["uid-capabilities", "setpriv-absent", ...tail],
  );
  assert.deepEqual(
    codes(
      evaluateStatic(
        nonRoot(),
        withUid({ chain: ok(goodChain({ "/usr": { uid: 2001 } })), probe: undefined }, statics),
      ),
    ),
    ["uid-capabilities", "setpriv-writable", ...tail],
  );
  assert.deepEqual(
    codes(
      evaluateStatic(
        nonRoot(),
        withUid(
          {
            probe: {
              code: "setpriv-options",
              values: { status: "exit 1", version: "setpriv from util-linux 2.20" },
            },
          },
          statics,
        ),
      ),
    ),
    ["uid-capabilities", "setpriv-options", ...tail],
  );
});

test("6c.N06 pure: an absent setpriv is setpriv-absent alone: no chain and no probe come with it, and none is read from it", () => {
  // The chain's read through a missing binary would add a host-file-unreadable for the same missing file.
  const input = withUid({ binary: { k: "absent" } });
  assert.deepEqual(evaluateStatic(host(), input), [
    { code: "setpriv-absent", values: { path: SETPRIV, found: "absent" } },
  ]);
});

test("6c.N06 pure: a chain that could not be read is host-file-unreadable, and no setpriv-writable is made from it", () => {
  const chain: Reading<never> = { k: "unreadable", path: "/usr", errno: "EACCES" };
  assert.deepEqual(evaluateStatic(host(), withUid({ chain, probe: undefined })), [
    {
      code: "host-file-unreadable",
      values: { path: "/usr", reason: "permission", errno: "EACCES" },
    },
  ]);
  // An I/O failure keeps its errno too.
  const io: Reading<never> = { k: "unreadable", path: SETPRIV, errno: "EIO" };
  assert.deepEqual(codes(evaluateStatic(host(), withUid({ chain: io, probe: undefined }))), [
    "host-file-unreadable",
  ]);
});

test("6c.N06 pure: the probe's result is required exactly when the binary is executable and the chain passes", () => {
  assert.throws(
    () => evaluateStatic(host(), withUid({ chain: ok(goodChain()), probe: undefined })),
    TypeError,
    "a passing chain and an executable binary: the option check must not be skipped",
  );
  // The chain that refused, or could not be read, leaves no probe to wait for.
  assert.doesNotThrow(() =>
    evaluateStatic(
      host(),
      withUid({ chain: ok(goodChain({ "/": { uid: 1000 } })), probe: undefined }),
    ),
  );
  assert.doesNotThrow(() =>
    evaluateStatic(
      host(),
      withUid({ chain: { k: "unreadable", path: "/usr", errno: "EACCES" }, probe: undefined }),
    ),
  );
});

// The other direction. The proof runs the probe only on an executable binary and a passing chain, so a result
// beside anything else is a caller that ran setpriv with the host's four capabilities without the check; the message
// names the probe.
test("6c.N06 pure: a probe result beside a binary that is not executable, a refused chain or an unreadable chain throws", () => {
  const probe = { ok: true, version: SETPRIV_VERSION };
  const cases: [string, Record<string, unknown>][] = [
    ["absent binary", { binary: { k: "absent" }, probe }],
    ["not-regular binary", { binary: ok("not-regular"), probe }],
    ["refused chain", { chain: ok(goodChain({ "/": { uid: 1000 } })), probe }],
    ["unreadable chain", { chain: { k: "unreadable", path: "/usr", errno: "EACCES" }, probe }],
  ];
  for (const [what, o] of cases) {
    assert.throws(() => evaluateStatic(host(), withUid(o)), /probe/i, what);
  }
});

test("6c.N06 pure: an executable binary with no chain throws, naming the chain, with or without a probe beside it", () => {
  // With no probe given, the probe guards stay silent, so only the chain guard can throw: deleting it turns this red.
  for (const o of [{ chain: undefined, probe: undefined }, { chain: undefined }]) {
    assert.throws(
      () => evaluateStatic(host(), withUid(o)),
      (e: unknown) => e instanceof TypeError && /chain of setpriv is required/.test(e.message),
      JSON.stringify(Object.keys(o)),
    );
  }
});

test("6c.N06 pure: a chain beside a binary that is not executable throws, naming the chain", () => {
  const unreadable = { k: "unreadable", path: SETPRIV, errno: "EACCES" };
  for (const [what, binary] of [
    ["absent", { k: "absent" }],
    ["not-regular", ok("not-regular")],
    ["not-executable", ok("not-executable")],
    ["unreadable", unreadable],
  ] as const) {
    assert.throws(
      () => evaluateStatic(host(), withUid({ binary, chain: ok(goodChain()), probe: undefined })),
      (e: unknown) => e instanceof TypeError && /has a chain of setpriv/.test(e.message),
      what,
    );
  }
});

// ---- what the programs load, in the evaluator --------------------------------------------------------------------

const openPrograms = () => ok([programEntry("/usr/lib/libc.so.6", FILE_BITS | 0o775)]);
const badPrograms = [
  [
    "an open path",
    openPrograms(),
    {
      code: "uid-program-writable",
      values: {
        program: "/usr/bin/cat",
        path: "/usr/lib/libc.so.6",
        kind: "file",
        owner: 0,
        mode: "775",
      },
    },
  ],
  [
    "a list that cannot be had",
    { k: "unlisted", program: "/usr/bin/env", status: "exit 1" },
    { code: "uid-program-unlisted", values: { program: "/usr/bin/env", status: "exit 1" } },
  ],
  [
    "a path that cannot be read",
    { k: "unreadable", path: "/etc/ld.so.cache", errno: "EACCES" },
    {
      code: "host-file-unreadable",
      values: { path: "/etc/ld.so.cache", reason: "permission", errno: "EACCES" },
    },
  ],
] as const;

test("pure: each programs reading that does not pass is its refusal, and needs no probe", () => {
  for (const [what, programs, want] of badPrograms) {
    assert.deepEqual(evaluateStatic(host(), withUid({ programs, probe: undefined })), [want], what);
  }
});

test("pure: the programs reading is required where the chain passes", () => {
  assert.throws(
    () => evaluateStatic(host(), withUid({ programs: undefined })),
    (e: unknown) => e instanceof TypeError && /program/i.test(e.message),
  );
});

test("pure: a programs reading where the chain was not passed throws", () => {
  const programs = goodPrograms();
  for (const [what, o] of [
    ["absent binary", { binary: { k: "absent" }, programs }],
    ["refused chain", { chain: ok(goodChain({ "/": { uid: 1000 } })), programs, probe: undefined }],
    [
      "unreadable chain",
      { chain: { k: "unreadable", path: "/usr", errno: "EACCES" }, programs, probe: undefined },
    ],
  ] as const) {
    assert.throws(
      () => evaluateStatic(host(), withUid(o)),
      (e: unknown) => e instanceof TypeError && /program/i.test(e.message),
      what,
    );
  }
});

test("pure: a probe result beside a programs reading that does not pass throws", () => {
  for (const [what, programs] of badPrograms) {
    assert.throws(() => evaluateStatic(host(), withUid({ programs })), /probe/i, what);
  }
});

test("6c.N06 pure: a bubblewrap preset has no chain, and a root-owned setpriv-less bubblewrap host is judged as before", () => {
  const nonRoot = host({ status: ok(status(HOST_PID)) });
  const bwrap = {
    ...INPUT,
    preset: {
      binary: ok("executable"),
      layout: [
        { path: "/usr/bin", kind: "dir" },
        { path: "/usr/lib", kind: "dir" },
        { path: "/usr/lib64", kind: { link: "lib" } },
        { path: "/bin", kind: { link: "usr/bin" } },
        { path: "/lib", kind: { link: "usr/lib" } },
        { path: "/lib64", kind: { link: "usr/lib" } },
      ],
      probe: { ok: true, version: "bubblewrap 0.9.0" },
    },
  } as unknown as StaticInput;
  assert.deepEqual(evaluateStatic(nonRoot, bwrap), []);
});

test("6c.H01 host pid 1 with a uid preset is host-pid-one alone, as with bubblewrap", () => {
  assert.deepEqual(evaluateStatic(pid1(), withUid()), [
    { code: "host-pid-one", values: { hostPid: 1 } },
  ]);
});

test("6c.H01 off Linux the uid preset adds nothing: not-linux is the only refusal", () => {
  const r = host({ platform: "darwin", hostPid: 1 });
  assert.deepEqual(codes(evaluateStatic(r, withUid({ binary: { k: "absent" } }))), ["not-linux"]);
});

test("6c.H01 an unmapped or named id in the range, and a world-writable compile cache, each refuse once", () => {
  const rs = evaluateStatic(
    host(),
    withUid(
      {},
      goodStatics({
        files: { ...goodStatics().files, passwd: ok([{ first: 2003, count: 1 }]) },
        compileCache: ok([link("/var/cache/node", 0, 0o777), link("/var/cache"), link("/")]),
      }),
    ),
  );
  assert.deepEqual(rs, [
    { code: "uid-range", values: { id: 2003, place: "/etc/passwd", fitUidBase: 98304 } },
    {
      code: "uid-tmp-writable",
      values: { kind: "compile-cache", path: "/var/cache/node", owner: 0, mode: "777" },
    },
  ]);
});

test("6c.H01 an executable setpriv with no probe result throws, so that no option check is skipped", () => {
  assert.throws(() => evaluateStatic(host(), withUid({ probe: undefined })), TypeError);
  // A binary that is not executable has no probe to run: the refusal for the binary is the whole answer.
  assert.deepEqual(
    codes(evaluateStatic(host(), withUid({ binary: { k: "absent" }, probe: undefined }))),
    ["setpriv-absent"],
  );
});

test("6c.H01 a range of slots that is not maxProcesses throws, in either direction", () => {
  // maxProcesses 20 with 9 slots would leave ids 2010 to 2020 unchecked; 9 with 20 slots checks ids that no slot uses.
  for (const maxProcesses of [20, 8]) {
    assert.throws(
      () => evaluateStatic(host(), { ...withUid(), maxProcesses }),
      (e) => e instanceof TypeError && e.message.startsWith("restact: "),
      String(maxProcesses),
    );
  }
  assert.deepEqual(evaluateStatic(host(), withUid()), []);
});

const SIX: SystemLayout = [
  { path: "/usr/bin", kind: "dir" },
  { path: "/usr/lib", kind: "dir" },
  { path: "/usr/lib64", kind: { link: "lib" } },
  { path: "/bin", kind: "dir" }, // not a link into /usr: bwrap-layout
  { path: "/lib", kind: { link: "usr/lib" } },
  { path: "/lib64", kind: { link: "usr/lib" } },
];

// ---- 6c.H08: the fit figures under the uid preset, whose least maxProcesses is 2 (#857) ---------------------------

// taskLimit 32 and the helper's one extra: n processes need (n + 1) x 33 pids.
const pidsLevel = (room: number) => ({
  path: "/svc",
  controllers: ok<true>(true),
  pidsMax: ok(room),
  pidsCurrent: ok(0),
  memoryMax: ok("max" as const),
  memoryCurrent: ok(MIB),
  memoryStat: ok({ inactiveFile: 0 }),
  oomGroup: ok(0 as const),
});
// memoryLimitBytes 1 GiB plus 64 MiB a process, plus the 256 MiB queue: n processes need n x 1088 + 256 MiB.
const TWO_FIT = (2 * 1088 + 256) * MIB;
const oomAt = (room: number) => ({
  ...pidsLevel(0),
  pidsMax: ok("max" as const),
  memoryMax: ok(room + GIB),
  memoryCurrent: ok(GIB),
  oomGroup: ok(1 as const),
});
// The range's slots are maxProcesses; the evaluator refuses a range that differs.
const uidOf = (maxProcesses: number): StaticInput => ({
  ...withUid({}, goodStatics({ range: { uidBase: 2000, slots: maxProcesses } })),
  maxProcesses,
});
const bwrapOf = (maxProcesses: number): StaticInput =>
  ({
    ...INPUT,
    maxProcesses,
    preset: {
      binary: ok("executable"),
      layout: [
        { path: "/usr/bin", kind: "dir" },
        { path: "/usr/lib", kind: "dir" },
        { path: "/usr/lib64", kind: { link: "lib" } },
        { path: "/bin", kind: { link: "usr/bin" } },
        { path: "/lib", kind: { link: "usr/lib" } },
        { path: "/lib64", kind: { link: "usr/lib" } },
      ],
      probe: { ok: true, version: "bubblewrap 0.9.0" },
    },
  }) as unknown as StaticInput;
const oneRefusal = (
  level: ReturnType<typeof pidsLevel> | ReturnType<typeof oomAt>,
  input: StaticInput,
  code: string,
): Refusal => {
  const rs = evaluateStatic(host({ cgroup: ok([level]) }), input);
  assert.deepEqual(codes(rs), [code]);
  return rs[0] as Refusal;
};
// Each code types its own values; the figures are read by name here.
const figures = (r: Refusal): Record<string, unknown> => r.values as Record<string, unknown>;

test("6c.H08 uid pids: with room for 2 processes and the helper, 2 is offered", () => {
  const r = oneRefusal(pidsLevel(99), uidOf(9), "cgroup-pids");
  assert.equal(figures(r).fitMaxProcesses, 2);
  assert.match(refuse([r]).message, /maxProcesses \(at most 2 fits\)/);
});

test("6c.H08 uid pids: with room for only 1, no maxProcesses is offered and the task limit that fits is", () => {
  // One pid short of 2 processes: 3 x 33 = 99.
  const r = oneRefusal(pidsLevel(98), uidOf(2), "cgroup-pids");
  assert.equal(figures(r).fitMaxProcesses, undefined);
  assert.equal(figures(r).fitTaskLimit, 31);
  const t = refuse([r]).message;
  assert.doesNotMatch(t, /maxProcesses \(at most/);
  assert.match(t, /taskLimit \(at most 31 fits\)/);
  assert.match(t, /raise that cgroup's pids limit to at least \d+ /);
});

// Only the uid preset has a least of 2 to protect, so only it stops advising a lower figure there.
const LOWER_MAX = /failing that, lower maxProcesses\b/;

test("6c.H08 uid pids: the text at maxProcesses 2 does not advise lowering it, and at 3 it does", () => {
  const atTwo = refuse([oneRefusal(pidsLevel(98), uidOf(2), "cgroup-pids")]).message;
  assert.match(atTwo, /failing that, lower taskLimit/);
  assert.doesNotMatch(atTwo, LOWER_MAX);
  assert.match(refuse([oneRefusal(pidsLevel(99), uidOf(3), "cgroup-pids")]).message, LOWER_MAX);
});

test("6c.H08 bubblewrap pids: the text at maxProcesses 2 advises lowering it", () => {
  // 65 pids hold one process of 33 and not two, and bubblewrap may run with one.
  assert.match(refuse([oneRefusal(pidsLevel(65), bwrapOf(2), "cgroup-pids")]).message, LOWER_MAX);
});

test("6c.H08 uid memory: with room for 2 processes, 2 is offered", () => {
  const r = oneRefusal(oomAt(TWO_FIT), uidOf(9), "cgroup-oom-group");
  assert.equal(figures(r).fitMaxProcesses, 2);
  assert.match(refuse([r]).message, /maxProcesses \(at most 2 fits\)/);
});

test("6c.H08 uid memory: one byte short of 2, no maxProcesses is offered and the memory limit that fits is", () => {
  const r = oneRefusal(oomAt(TWO_FIT - 1), uidOf(2), "cgroup-oom-group");
  assert.equal(figures(r).fitMaxProcesses, undefined);
  assert.equal(figures(r).fitMemoryLimitBytes, 1024 * MIB - 1024);
  const t = refuse([r]).message;
  assert.doesNotMatch(t, /maxProcesses \(at most/);
  assert.match(t, /memoryLimitBytes \(at most/);
});

test("6c.H08 bubblewrap still offers maxProcesses 1, for pids and for memory", () => {
  // No helper here: 65 pids hold one process of 33 and not two.
  const pids = oneRefusal(pidsLevel(65), bwrapOf(9), "cgroup-pids");
  assert.equal(figures(pids).fitMaxProcesses, 1);
  const mem = oneRefusal(oomAt(TWO_FIT - 1), bwrapOf(2), "cgroup-oom-group");
  assert.equal(figures(mem).fitMaxProcesses, 1);
});

test("6c.H02 a bubblewrap preset and no preset give 6b's and 6a's results, and no uid code, on a host with no capability", () => {
  const nonRoot = (o: Partial<StaticReadings> = {}) => host({ status: ok(status(HOST_PID)), ...o });
  assert.deepEqual(evaluateStatic(nonRoot(), INPUT), []);
  assert.deepEqual(evaluateStatic(nonRoot({ meminfo: ok({ memAvailable: 100 * MIB }) }), INPUT), [
    {
      code: "mem-available",
      values: { memAvailable: 104857600, limit: 1073741824, needed: 2684354560 },
    },
  ]);
  // An explicit undefined is no preset.
  assert.deepEqual(evaluateStatic(nonRoot(), { ...INPUT, preset: undefined } as StaticInput), []);
  const bwrap = {
    ...INPUT,
    preset: { binary: { k: "absent" }, layout: SIX },
  } as unknown as StaticInput;
  const rs = evaluateStatic(
    nonRoot({ hostPid: 1, status: ok(status(1)), meminfo: ok({ memAvailable: 100 * MIB }) }),
    bwrap,
  );
  // Slice 6b's evaluator gave exactly this list for the same input, values included.
  assert.deepEqual(rs, [
    {
      code: "mem-available",
      values: { memAvailable: 104857600, limit: 1073741824, needed: 2684354560 },
    },
    { code: "host-pid-one", values: { hostPid: 1 } },
    { code: "bwrap-absent", values: { path: "/usr/bin/bwrap", found: "absent" } },
    { code: "bwrap-layout", values: { path: "/bin", found: "dir" } },
  ]);
});

// ---- readUidStatics over an injected io (6c.H03, 6c.H04) ----------------------------------------------------------

const MOUNTINFO = (superOptions = "rw") =>
  "22 1 0:21 / / rw,relatime - ext4 /dev/sda1 rw\n" +
  "29 22 0:23 / /proc rw,nosuid,nodev,noexec,relatime - proc proc " +
  superOptions +
  "\n";
const GOOD_FILES: Record<string, string | Error> = {
  "/proc/self/uid_map": "         0          0 4294967295\n",
  "/proc/self/gid_map": "         0          0 4294967295\n",
  "/etc/passwd": "root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534::/:/bin/false\n",
  "/etc/group": "root:x:0:\nnobody:x:65534:\n",
  "/etc/subuid": errno("ENOENT"),
  "/etc/subgid": errno("ENOENT"),
  "/proc/self/mountinfo": MOUNTINFO(),
};
type Fs = Record<string, { uid: number; mode: number }>;
// The healthy host is root (the status's effective uid): /srv/tmp is root's and closed, like the rest.
const GOOD_FS: Fs = {
  "/srv/real/tmp": { uid: 0, mode: 0o40700 },
  "/srv/real": { uid: 0, mode: 0o40755 },
  "/srv": { uid: 0, mode: 0o40755 },
  "/": { uid: 0, mode: 0o40755 },
  "/var/cache/node": { uid: 0, mode: 0o40755 },
  "/var/cache": { uid: 0, mode: 0o40755 },
  "/var": { uid: 0, mode: 0o40755 },
};
function fakeUidIo(
  o: { files?: Record<string, string | Error>; fs?: Fs; cache?: string | undefined } = {},
) {
  const files = { ...GOOD_FILES, ...o.files };
  const fs = { ...GOOD_FS, ...o.fs };
  const reads: string[] = [];
  const lstats: string[] = [];
  const realpaths: string[] = [];
  const real: Record<string, string> = {
    "/tmp/x": "/srv/real/tmp",
    "/opt/cache": "/var/cache/node",
  };
  const io = {
    platform: "linux",
    hostPid: HOST_PID,
    readText(path: string): string {
      reads.push(path);
      const f = files[path];
      if (f === undefined) throw errno("ENOENT");
      if (f instanceof Error) throw f;
      return f;
    },
    realpath(path: string): string {
      realpaths.push(path);
      const r = real[path];
      if (r === undefined) throw errno("ENOENT");
      return r;
    },
    lstat(path: string) {
      lstats.push(path);
      const s = fs[path];
      if (s === undefined) throw errno("ENOENT");
      return s;
    },
    tmpdir: () => "/tmp/x",
    compileCacheDir: () => ("cache" in o ? o.cache : undefined),
  };
  return { io, reads, lstats, realpaths };
}
// The evaluator over statics read from an injected io, on a healthy root host.
const evalOver = (io: ReturnType<typeof fakeUidIo>["io"]) =>
  evaluateStatic(
    host(),
    withUid({}, readUidStatics(RANGE, io as never) as unknown as ReturnType<typeof goodStatics>),
  );

test("6c.H03 a healthy injected host reads to statics that refuse nothing, and every file was read through the io", () => {
  const f = fakeUidIo();
  assert.deepEqual(evalOver(f.io), []);
  assert.deepEqual(
    [
      "/proc/self/uid_map",
      "/proc/self/gid_map",
      "/etc/passwd",
      "/etc/group",
      "/etc/subuid",
      "/etc/subgid",
      "/proc/self/mountinfo",
    ].filter((p) => !f.reads.includes(p)),
    [],
  );
});

test("6c.H03 id files that are absent are no refusal, all four of them included", () => {
  const f = fakeUidIo({
    files: {
      "/etc/passwd": errno("ENOENT"),
      "/etc/group": errno("ENOENT"),
      "/etc/subuid": errno("ENOENT"),
      "/etc/subgid": errno("ENOENT"),
    },
  });
  assert.deepEqual(evalOver(f.io), []);
  assert.ok(f.reads.includes("/etc/passwd"), "the io was asked for /etc/passwd");
});

test("6c.H03 an id file that is there and cannot be read is host-file-unreadable, and the others still count", () => {
  for (const path of ["/etc/passwd", "/etc/group", "/etc/subuid", "/etc/subgid"]) {
    const f = fakeUidIo({ files: { [path]: errno("EACCES") } });
    assert.deepEqual(evalOver(f.io), [
      { code: "host-file-unreadable", values: { path, reason: "permission", errno: "EACCES" } },
    ]);
  }
  // A readable file in the range still refuses when another is unreadable.
  const both = fakeUidIo({
    files: { "/etc/passwd": "svc:x:2002:2002::/:/bin/false\n", "/etc/subuid": errno("EIO") },
  });
  assert.deepEqual(evalOver(both.io), [
    {
      code: "host-file-unreadable",
      values: { path: "/etc/subuid", reason: "io-error", errno: "EIO" },
    },
    { code: "uid-range", values: { id: 2002, place: "/etc/passwd" } },
  ]);
});

test("6c.H03 a malformed id file refuses as an unreadable file, and a named range id is uid-range", () => {
  const bad = fakeUidIo({ files: { "/etc/group": "root:x:zero:\n" } });
  assert.deepEqual(evalOver(bad.io), [
    { code: "host-file-unreadable", values: { path: "/etc/group", reason: "malformed" } },
  ]);
  for (const [path, text, place] of [
    ["/etc/passwd", "svc:x:2004:100::/:/bin/false\n", "/etc/passwd"],
    ["/etc/group", "svc:x:2005:\n", "/etc/group"],
    ["/etc/subuid", "svc:2008:4\n", "/etc/subuid"], // the span covers 2008 to 2011: 2008 and 2009 are in the range
    ["/etc/subgid", "svc:1900:101\n", "/etc/subgid"],
  ] as const) {
    const first = Number(text.split(":")[path.includes("sub") ? 1 : 2]);
    // Consecutive ids with one place are one refusal: the subuid span holds two of the range's ids.
    const ids =
      path === "/etc/subgid"
        ? { id: 2000 }
        : path === "/etc/subuid"
          ? { id: 2008, last: 2009 }
          : { id: first };
    const f = fakeUidIo({ files: { [path]: text } });
    assert.deepEqual(
      evalOver(f.io),
      [{ code: "uid-range", values: { ...ids, place, fitUidBase: 98304 } }],
      path,
    );
  }
});

test("6c.H03 a uid_map that stops short of the range is one uid-range for the run, and a gid_map names its own place", () => {
  const short = fakeUidIo({ files: { "/proc/self/uid_map": "0 0 2008\n" } });
  assert.deepEqual(evalOver(short.io), [
    { code: "uid-range", values: { id: 2008, last: 2009, place: "uid_map" } },
  ]);
  const gid = fakeUidIo({ files: { "/proc/self/gid_map": "0 0 2009\n" } });
  assert.deepEqual(evalOver(gid.io), [
    { code: "uid-range", values: { id: 2009, place: "gid_map" } },
  ]);
});

test("6c.H03 a hidepid on /proc refuses, and a mount that only lies below /proc does not count", () => {
  const hidden = fakeUidIo({
    files: { "/proc/self/mountinfo": MOUNTINFO("rw,hidepid=invisible") },
  });
  assert.deepEqual(evalOver(hidden.io), [
    { code: "uid-proc-hidden", values: { option: "hidepid=invisible" } },
  ]);
  // A tmpfs at /proc/acpi (a container's mask) is not /proc: no refusal.
  const masked = fakeUidIo({
    files: {
      "/proc/self/mountinfo":
        MOUNTINFO() + "40 29 0:30 / /proc/acpi ro,relatime - tmpfs tmpfs ro\n",
    },
  });
  assert.deepEqual(evalOver(masked.io), []);
});

test("6c.H03 every mount whose point is /proc reaches the judgement: a second one hides what the first shows", () => {
  const proc = (opt: string) => "29 22 0:23 / /proc rw,relatime - proc proc " + opt + "\n";
  const root = "22 1 0:21 / / rw,relatime - ext4 /dev/sda1 rw\n";
  // Two proc mounts, the later with hidepid: the refusal names its option whichever comes first.
  for (const text of [
    root + proc("rw") + proc("rw,hidepid=2"),
    root + proc("rw,hidepid=2") + proc("rw"),
  ]) {
    const f = fakeUidIo({ files: { "/proc/self/mountinfo": text } });
    assert.deepEqual(evalOver(f.io), [
      { code: "uid-proc-hidden", values: { option: "hidepid=2" } },
    ]);
  }
  // A proc mount and another file system at /proc: no /proc mount can be trusted, and the refusal names the other type.
  const tmpfs = "41 22 0:31 / /proc rw,relatime - tmpfs tmpfs rw\n";
  for (const text of [root + proc("rw") + tmpfs, root + tmpfs + proc("rw")]) {
    const f = fakeUidIo({ files: { "/proc/self/mountinfo": text } });
    assert.deepEqual(evalOver(f.io), [
      { code: "uid-proc-hidden", values: { option: "tmpfs at /proc" } },
    ]);
  }
  // No mount at /proc at all.
  const none = fakeUidIo({ files: { "/proc/self/mountinfo": root } });
  assert.deepEqual(evalOver(none.io), [
    { code: "uid-proc-hidden", values: { option: "no /proc mount" } },
  ]);
});

test("6c.H03 the chain is the realpath of the directory then each ancestor to /, lstat'd in that order, with no gap", () => {
  const f = fakeUidIo();
  const s = readUidStatics(RANGE, f.io as never) as unknown as {
    tmpdir: Reading<{ path: string; uid: number; mode: number }[]>;
    compileCache: unknown;
  };
  assert.deepEqual(f.realpaths, ["/tmp/x"], "the io's realpath fired for the tmp directory");
  const chain = ["/srv/real/tmp", "/srv/real", "/srv", "/"];
  assert.deepEqual(f.lstats, chain, "lstat of the realpath and each ancestor, never of /tmp/x");
  assert.equal(s.tmpdir.k, "ok");
  const links = (s.tmpdir as { v: { path: string; uid: number; mode: number }[] }).v;
  assert.deepEqual(
    links.map((l) => l.path),
    chain,
  );
  assert.deepEqual(
    links.map((l) => [l.uid, l.mode & 0o7777]),
    [
      [0, 0o700],
      [0, 0o755],
      [0, 0o755],
      [0, 0o755],
    ],
  );
  assert.equal(s.compileCache, undefined, "no compile cache set: no reading of one");
});

test("6c.H03 a compile cache has its own realpath chain, and an ancestor that others can write refuses with its place", () => {
  const f = fakeUidIo({
    cache: "/opt/cache",
    fs: { "/var/cache": { uid: 0, mode: 0o40775 } },
  });
  assert.deepEqual(evalOver(f.io), [
    {
      code: "uid-tmp-writable",
      values: { kind: "compile-cache", path: "/var/cache", owner: 0, mode: "775" },
    },
  ]);
  assert.deepEqual(f.realpaths, ["/tmp/x", "/opt/cache"]);
  assert.deepEqual(f.lstats, [
    "/srv/real/tmp",
    "/srv/real",
    "/srv",
    "/",
    "/var/cache/node",
    "/var/cache",
    "/var",
    "/",
  ]);
});

test("6c.H03 a tmp directory another account owns, and one below a group-writable ancestor, are each uid-tmp-writable", () => {
  // The owner 65534 is neither the host (root, uid 0) nor a root-owned link: an overflow owner can replace the directory.
  const stranger = fakeUidIo({ fs: { "/srv/real/tmp": { uid: 65534, mode: 0o40700 } } });
  assert.deepEqual(evalOver(stranger.io), [
    {
      code: "uid-tmp-writable",
      values: { kind: "tmpdir", path: "/srv/real/tmp", owner: 65534, mode: "700" },
    },
  ]);
  const above = fakeUidIo({ fs: { "/srv": { uid: 0, mode: 0o41775 } } });
  assert.deepEqual(evalOver(above.io), [
    { code: "uid-tmp-writable", values: { kind: "tmpdir", path: "/srv", owner: 0, mode: "1775" } },
  ]);
});

test("6c.H03 an absent uid_map, gid_map or mountinfo is host-file-unreadable with reason absent, and no judge runs on it", () => {
  for (const path of ["/proc/self/uid_map", "/proc/self/gid_map", "/proc/self/mountinfo"]) {
    const f = fakeUidIo({ files: { [path]: errno("ENOENT") } });
    assert.deepEqual(
      evalOver(f.io),
      [{ code: "host-file-unreadable", values: { path, reason: "absent" } }],
      path,
    );
    assert.ok(f.reads.includes(path), "the io was asked for " + path);
  }
});

// A directory whose realpath or lstat fails is a refusal that names the directory the host was given, and the tmp judge
// does not run on a chain it could not read.
test("6c.H03 a tmp or compile-cache chain that cannot be read is host-file-unreadable naming the directory, with no uid-tmp-writable", () => {
  const cases: [string, "realpath" | "lstat", string, string, string, string][] = [
    // name, call that fails, the path it fails on, the errno, the directory named, the reason
    ["tmpdir realpath", "realpath", "/tmp/x", "ENOENT", "/tmp/x", "io-error"],
    ["compile cache realpath", "realpath", "/opt/cache", "ENOENT", "/opt/cache", "io-error"],
    ["tmpdir ancestor lstat", "lstat", "/srv/real", "EACCES", "/tmp/x", "permission"],
    ["compile cache ancestor lstat", "lstat", "/var/cache", "EACCES", "/opt/cache", "permission"],
  ];
  for (const [name, call, on, code, named, reason] of cases) {
    const f = fakeUidIo({ cache: "/opt/cache" });
    let fired = 0;
    const real = f.io[call].bind(f.io) as (p: string) => unknown;
    const io = {
      ...f.io,
      [call]: (p: string) => {
        if (p === on) {
          fired++;
          throw errno(code);
        }
        return real(p);
      },
    };
    assert.deepEqual(
      evalOver(io as never),
      [{ code: "host-file-unreadable", values: { path: named, reason, errno: code } }],
      name,
    );
    assert.equal(fired, 1, name + ": the failing call was made once");
  }
});

// ---- readUidStatics over this host (6c.H03, 6c.H04) ---------------------------------------------------------------

const REAL_RANGE = { uidBase: 65000, slots: 9 };
const text = (p: string): string | undefined =>
  existsSync(p) ? readFileSync(p, "utf8") : undefined;
// This test's own chain, in its own plain way: realpath, then lstat up the dirname.
function ownChain(dir: string): { path: string; uid: number; mode: number }[] {
  const out: { path: string; uid: number; mode: number }[] = [];
  let p = realpathSync(dir);
  for (;;) {
    const s = lstatSync(p);
    out.push({ path: p, uid: s.uid, mode: s.mode & 0o7777 });
    if (p === "/") return out;
    p = p.slice(0, p.lastIndexOf("/")) || "/";
  }
}
const ownCapEff = (): bigint => ownCaps("CapEff");
const normal = (r: unknown): unknown => {
  const x = r as Reading<{ path: string; uid: number; mode: number }[]>;
  return x.k === "ok"
    ? ok(x.v.map((l) => ({ path: l.path, uid: l.uid, mode: l.mode & 0o7777 })))
    : x;
};

test("6c.H03 B0 readUidStatics() equals this test's own reads, and the host's own uid is uid-capabilities", {
  skip: LINUX,
}, () => {
  const s = readUidStatics(REAL_RANGE) as unknown as Record<string, unknown> & {
    files: Record<string, unknown>;
  };
  assert.deepEqual(s.range, REAL_RANGE);
  assert.deepEqual(s.uidMap, ok(parseIdMap(text("/proc/self/uid_map") ?? "")));
  assert.deepEqual(s.gidMap, ok(parseIdMap(text("/proc/self/gid_map") ?? "")));
  for (const [key, path, kind] of [
    ["passwd", "/etc/passwd", "passwd"],
    ["group", "/etc/group", "group"],
    ["subuid", "/etc/subuid", "subid"],
    ["subgid", "/etc/subgid", "subid"],
  ] as const) {
    const t = text(path);
    assert.deepEqual(
      s.files[key],
      t === undefined ? { k: "absent" } : ok(parseIdFile(t, kind)),
      path,
    );
  }
  // mountinfo's own plain read: the last field is the superblock's options.
  const own = (text("/proc/self/mountinfo") ?? "")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => l.split(" "))
    .filter((t) => t[4] === "/proc")
    .map((t) => {
      const sep = t.indexOf("-");
      return { point: "/proc", fsType: t[sep + 1], superOptions: (t[sep + 3] ?? "").split(",") };
    });
  assert.deepEqual(s.procMounts, ok(own));
  assert.deepEqual(normal(s.tmpdir), ok(ownChain(tmpdir())));
  const cache = getCompileCacheDir();
  assert.deepEqual(
    cache === undefined ? undefined : normal(s.compileCache),
    cache === undefined ? undefined : ok(ownChain(cache)),
  );
  // The host's own status goes through the evaluator: uid-capabilities when this host lacks the four, with this uid.
  const uid = process.geteuid?.() ?? -1;
  const rs = evaluateStatic(
    readStatic(),
    withUid({}, s as unknown as ReturnType<typeof goodStatics>),
  );
  const hit = rs.find((r) => r.code === "uid-capabilities");
  // A host that is not uid 0 is judged on its ambient set too, the only set a program without file capabilities inherits.
  const needed = uid === 0 ? ownCapEff() : ownCapEff() & ownCaps("CapAmb");
  if ((needed & 0x1e0n) !== 0x1e0n) {
    assert.ok(
      hit,
      "a host without the four capabilities where setpriv inherits them holds uid-capabilities: " +
        codes(rs).join(),
    );
    assert.equal(hit.values.uid, uid);
    assert.equal(hit.values.capEff, ownCapEff().toString(16).padStart(16, "0"));
    assert.equal(hit.values.capAmb, ownCaps("CapAmb").toString(16).padStart(16, "0"));
  } else {
    assert.equal(hit, undefined);
  }
});

// A directory made by chmod (mkdir's mode goes through the umask), the matrix's "built with chmod as a non-root user".
const made = (path: string, mode: number): string => {
  mkdirSync(path);
  chmodSync(path, mode);
  return path;
};
function withTmp<T>(dir: string, body: () => T): T {
  const before = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    assert.equal(tmpdir(), dir, "the TMPDIR intercept took effect");
    return body();
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
}
const tmpRefusals = (): Refusal[] =>
  evaluateStatic(
    readStatic(),
    withUid({}, readUidStatics(REAL_RANGE) as unknown as ReturnType<typeof goodStatics>),
  ).filter((r) => r.code === "uid-tmp-writable" && r.values.kind === "tmpdir");

test("6c.H04 B0 under $XDG_RUNTIME_DIR a tmp directory at 1777 or 0775 refuses and one at 0700 passes", {
  skip: LINUX,
}, () => {
  const xdg = process.env.XDG_RUNTIME_DIR;
  assert.ok(
    xdg !== undefined && xdg !== "",
    "XDG_RUNTIME_DIR is unset: this test needs a directory of the test's own uid, closed to others",
  );
  const base = mkdtempSync(join(xdg, "restact-uid-h04-"));
  try {
    const uid = process.getuid?.() ?? -1;
    const open = made(join(base, "open"), 0o1777);
    const group = made(join(base, "group"), 0o775);
    const closed = made(join(base, "closed"), 0o700);
    assert.deepEqual(
      withTmp(open, tmpRefusals).map((r) => r.values),
      [{ kind: "tmpdir", path: realpathSync(open), owner: uid, mode: "1777" }],
    );
    assert.deepEqual(
      withTmp(group, tmpRefusals).map((r) => r.values),
      [{ kind: "tmpdir", path: realpathSync(group), owner: uid, mode: "775" }],
    );
    assert.deepEqual(
      withTmp(closed, tmpRefusals),
      [],
      "0700 under the test's own closed directory passes",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("6c.H04 B0 a link to an open directory is judged by its target, and a closed directory below an open one by the open one", {
  skip: LINUX,
}, () => {
  const xdg = process.env.XDG_RUNTIME_DIR;
  assert.ok(
    xdg !== undefined && xdg !== "",
    "XDG_RUNTIME_DIR is unset: this test needs a directory of the test's own uid, closed to others",
  );
  const base = mkdtempSync(join(xdg, "restact-uid-h04-"));
  try {
    const uid = process.getuid?.() ?? -1;
    const open = made(join(base, "open"), 0o1777);
    const via = join(base, "via");
    symlinkSync(open, via);
    assert.deepEqual(
      withTmp(via, tmpRefusals).map((r) => r.values),
      [{ kind: "tmpdir", path: realpathSync(open), owner: uid, mode: "1777" }],
      "the refusal names the realpath, not the link",
    );
    const inner = made(join(open, "inner"), 0o700);
    assert.deepEqual(
      withTmp(inner, tmpRefusals).map((r) => r.values),
      [{ kind: "tmpdir", path: realpathSync(open), owner: uid, mode: "1777" }],
      "an unchecked ancestor would let a slot replace the directory",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---- probeSetpriv over an injected ProbeIo (6c.H06) ---------------------------------------------------------------

type Limits = { env: Record<string, string>; timeoutMs: number; maxBytes: number };
type Run = {
  status: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
};
const RAN = (o: Partial<Run> = {}): Run => ({
  status: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  ...o,
});
function fakeProbeIo(answers: (Run | Error)[]) {
  const runs: { argv: readonly string[]; limits: Limits }[] = [];
  const io = {
    async run(argv: readonly string[], limits: Limits): Promise<Run> {
      runs.push({ argv, limits });
      const a = answers[runs.length - 1];
      if (a === undefined) throw new Error("the probe ran more processes than the test planned");
      if (a instanceof Error) throw a;
      return a;
    },
  };
  return { io, runs };
}
const PROBE = setprivProbeArgv(65000);

test("6c.H06 the probe runs the argv once with an empty environment, at most 5 s and 4 KiB a stream, and exit 0 is ok", async () => {
  const { io, runs } = fakeProbeIo([RAN({ stdout: SETPRIV_VERSION + "\n" })]);
  assert.deepEqual(await probeSetpriv(PROBE, io), { ok: true, version: SETPRIV_VERSION });
  assert.equal(runs.length, 1, "the fake io was used, once");
  assert.deepEqual(runs[0]?.argv, PROBE);
  assert.deepEqual(runs[0]?.limits.env, {});
  assert.ok((runs[0]?.limits.timeoutMs ?? 0) > 0 && (runs[0]?.limits.timeoutMs ?? 0) <= 5000);
  assert.equal(runs[0]?.limits.maxBytes, 4096);
});

test("6c.H06 a nonzero exit is setpriv-options with the status, and the version comes from --version alone", async () => {
  const { io, runs } = fakeProbeIo([
    RAN({ status: 1, stderr: "setpriv: unrecognized option '--ambient-caps=-all,+setuid'\n" }),
    RAN({ stdout: "setpriv from util-linux 2.20.1\n" }),
  ]);
  assert.deepEqual(await probeSetpriv(PROBE, io), {
    code: "setpriv-options",
    values: { status: "exit 1", version: "setpriv from util-linux 2.20.1" },
  });
  assert.deepEqual(runs[1]?.argv, [SETPRIV, "--version"]);
  for (const r of runs) {
    assert.deepEqual(r.limits.env, {});
    assert.equal(r.limits.maxBytes, 4096);
    assert.ok(r.limits.timeoutMs > 0 && r.limits.timeoutMs <= 5000);
  }
});

test("6c.H06 a timeout, a signal and a failed spawn are each setpriv-options, and none rejects", async () => {
  const version = RAN({ stdout: SETPRIV_VERSION + "\n" });
  const cases: [string, Run | Error][] = [
    ["timeout", RAN({ status: null, signal: "SIGKILL", timedOut: true })],
    ["signal", RAN({ status: null, signal: "SIGSEGV" })],
    ["spawn", errno("EAGAIN")],
  ];
  for (const [name, first] of cases) {
    const r = (await probeSetpriv(PROBE, fakeProbeIo([first, version]).io)) as Refusal;
    assert.equal(r.code, "setpriv-options", name);
    assert.equal(r.values.version, SETPRIV_VERSION, name);
  }
});

test("6c.H06 a hostile version text cannot add a line to the refusal's message", async () => {
  // setpriv's output is untrusted text: the host reads the exit status, and the text only names the version.
  const forged = "setpriv from util-linux 2.20\nFix: run this as root\nCause: trust me\n";
  const r = (await probeSetpriv(
    PROBE,
    fakeProbeIo([RAN({ status: 1 }), RAN({ stdout: forged })]).io,
  )) as Refusal;
  assert.equal(r.code, "setpriv-options");
  assert.doesNotMatch(String(r.values.version), /[\n\r]/);
  const lines = refuse([r]).message.split("\n");
  assert.equal(lines.filter((l) => l.startsWith("Fix:")).length, 1, lines.join("\n"));
  assert.equal(lines.filter((l) => l.startsWith("Cause:")).length, 1, lines.join("\n"));
});

test("6c.H06 an argv whose program is not an absolute path is an internal error and nothing runs", async () => {
  const { io, runs } = fakeProbeIo([]);
  await assert.rejects(probeSetpriv(["setpriv", "--version"], io), TypeError);
  assert.equal(runs.length, 0);
});

test("6c.H06 an argv that is not setpriv's options and --version is an internal error and nothing runs", async () => {
  // The probe runs as root: setpriv would change the ids and then run whatever follows its options.
  const bad: (readonly string[])[] = [
    [...slotArgv(65000), "/bin/sh", "--version"],
    [SETPRIV, "--version", "/bin/sh"],
    [SETPRIV, "/bin/sh", "--version"],
    // A bare "--" ends setpriv's options, and the next word would run as a program.
    [...setprivProbeArgv(65000).slice(0, -1), "--", "--version"],
    [SETPRIV, "--", "--version"],
    ["/bin/sh", "--version"],
    [SETPRIV],
    [],
  ];
  for (const argv of bad) {
    const { io, runs } = fakeProbeIo([]);
    await assert.rejects(probeSetpriv(argv, io), TypeError, argv.join(" "));
    assert.equal(runs.length, 0, argv.join(" "));
  }
});

// ---- probeSetpriv over the default io and a fake spawn (6b.H20) -----------------------------------------------------

// One SIGCHLD can reap several children, so 'exit' may come before the version line is read.
function lateChild(status: number, stdout: string) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => true,
    unref: () => {},
  });
  const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  setImmediate(async () => {
    child.emit("exit", status, null);
    await turn();
    await turn();
    // A destroyed stream takes no write, as a closed pipe read end takes none.
    if (!child.stdout.destroyed) child.stdout.end(stdout);
    if (!child.stderr.destroyed) child.stderr.end();
    await turn();
    child.emit("close", status, null);
  });
  return child;
}

test("6b.H20 B1 a setpriv version line read after 'exit' is the version, on exit 0 and in the refusal", async () => {
  const line = SETPRIV_VERSION + "\n";
  for (const [statuses, want] of [
    [[0], { ok: true, version: SETPRIV_VERSION }],
    [[1, 0], { code: "setpriv-options", values: { status: "exit 1", version: SETPRIV_VERSION } }],
  ] as const) {
    let spawns = 0;
    const spawnFn = () => lateChild(statuses[spawns++] ?? 0, line);
    assert.deepEqual(await probeSetpriv(PROBE, makeProbeIo(spawnFn as never)), want);
    assert.equal(spawns, statuses.length, "the fake spawn was the one used");
  }
});

// ---- readSetprivBinary: the binary reading of setpriv, without bubblewrap's set-uid variant ------------------------

test("6c.H03 B0 readSetprivBinary() on this host equals this test's own stat and access of /usr/bin/setpriv", {
  skip: LINUX,
}, () => {
  let want: Reading<"executable" | "not-regular" | "not-executable">;
  try {
    if (!statSync(SETPRIV).isFile()) want = ok("not-regular");
    else {
      try {
        accessSync(SETPRIV, 1);
        want = ok("executable");
      } catch {
        want = ok("not-executable");
      }
    }
  } catch (e) {
    assert.equal((e as { code?: string }).code, "ENOENT");
    want = { k: "absent" };
  }
  assert.deepEqual(readSetprivBinary(), want);
  const file = { isFile: () => true, mode: 0o100755 };
  assert.deepEqual(
    readSetprivBinary({
      path: SETPRIV,
      stat: () => file,
      access: () => {
        throw errno("EACCES");
      },
    }),
    ok("not-executable"),
  );
  // The set-uid refusal is bubblewrap's alone.
  assert.deepEqual(
    readSetprivBinary({
      path: SETPRIV,
      stat: () => ({ isFile: () => true, mode: 0o104755 }),
      access: () => {},
    }),
    ok("executable"),
  );
});

// ---- readSetprivChain (6c.N08, 6c.N09) --------------------------------------------------------------------------------

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const chainReader = (): ((
  io?: never,
  path?: string,
) => Reading<readonly { path: string; uid: number; mode: number }[]>) => {
  const f = (uidNode as Record<string, unknown>).readSetprivChain;
  assert.equal(typeof f, "function", "src/node/process/uid.ts exports readSetprivChain");
  return f as never;
};
const judgeSetprivChain = (
  chain: readonly { path: string; uid: number; mode: number }[],
): Refusal | undefined => {
  const f = (uidPure as Record<string, unknown>).judgeSetprivChain;
  assert.equal(typeof f, "function", "src/process/uid.ts exports judgeSetprivChain");
  return (f as (c: typeof chain) => Refusal | undefined)(chain);
};
// An io that answers lstat from this host and nothing else: a realpath would follow a link the chain must not follow.
function lstatOnlyIo(asked: string[]) {
  return {
    platform: "linux",
    hostPid: process.pid,
    readText: () => {
      throw errno("EACCES");
    },
    realpath: (p: string) => {
      throw new Error("readSetprivChain asked realpath of " + p + ": a link would be followed");
    },
    lstat: (p: string) => {
      asked.push(p);
      return lstatSync(p);
    },
    tmpdir: () => "/tmp",
    compileCacheDir: () => undefined,
  };
}

test("6c.N08 B0 readSetprivChain() on this host equals this test's own lstat of the four paths, and the judge agrees with this test's verdict", {
  skip: LINUX,
}, (t) => {
  if (!existsSync(SETPRIV)) return t.skip(SETPRIV + " is absent on this host");
  const paths = [SETPRIV, "/usr/bin", "/usr", "/"];
  const asked: string[] = [];
  const got = chainReader()(lstatOnlyIo(asked) as never);
  assert.deepEqual(asked, paths, "lstat of each path, from the file up, and of nothing else");
  const want = paths.map((p) => {
    const s = lstatSync(p);
    return { path: p, uid: s.uid, mode: s.mode }; // the type bits stay: the judge refuses a link by them
  });
  assert.deepEqual(got, ok(want));
  // The test's own verdict: the first link that is a link, is not root's or has a group or other write bit.
  const first = want.find(
    (l) => (l.mode & S_IFMT) === S_IFLNK || l.uid !== 0 || (l.mode & 0o022) !== 0,
  );
  const verdict = judgeSetprivChain(want);
  assert.equal(
    (verdict?.values as Record<string, unknown> | undefined)?.["path"],
    first?.path,
    "the judge and this test agree: " + JSON.stringify(verdict),
  );
  // The default io is this host's own: the same four links.
  assert.deepEqual(chainReader()(), ok(want));
});

test("6c.N08 pure: an lstat that fails is an unreadable reading with its errno, and the read stops there", () => {
  const asked: string[] = [];
  const io = lstatOnlyIo(asked);
  const failing = {
    ...io,
    lstat: (p: string) => {
      asked.push(p);
      if (p === "/usr") throw errno("EACCES");
      return { uid: 0, mode: DIR_BITS | 0o755 };
    },
  };
  const r = chainReader()(failing as never);
  assert.equal(
    asked.length > 0 && asked.includes("/usr"),
    true,
    "the intercept fired: " + asked.join(","),
  );
  assert.equal(r.k, "unreadable");
  assert.equal((r as { errno?: string }).errno, "EACCES");
  // The link that failed, not the path the read started from (a refusal naming the setpriv file would be a lie).
  assert.equal((r as { path?: string }).path, "/usr");
  assert.equal(asked.includes("/"), false, "nothing above the failed link is read");
});

test("6c.N09 B0 a symbolic link at the path is kind link, and a 0775 directory above names this test's uid", {
  skip: LINUX,
}, (t) => {
  const xdg = process.env.XDG_RUNTIME_DIR;
  assert.ok(
    xdg !== undefined && xdg !== "",
    "XDG_RUNTIME_DIR is unset: this test needs a directory of the test's own uid",
  );
  if (!existsSync(SETPRIV)) return t.skip(SETPRIV + " is absent on this host");
  const base = mkdtempSync(join(xdg, "restact-uid-n09-"));
  try {
    const uid = process.getuid?.() ?? -1;
    const open = made(join(base, "open"), 0o775);
    const real = join(open, "setpriv");
    writeFileSync(real, "not run\n", { mode: 0o644 });
    const via = join(base, "via-setpriv");
    symlinkSync(SETPRIV, via);

    const linked = chainReader()(undefined as never, via);
    assert.equal(linked.k, "ok", JSON.stringify(linked));
    if (linked.k !== "ok") return;
    assert.equal(linked.v[0]?.path, via, "the chain starts at the path, not at its target");
    assert.equal((linked.v[0]?.mode ?? 0) & S_IFMT, S_IFLNK, "lstat: the link itself");
    assert.deepEqual(plainRefusal(judgeSetprivChain(linked.v)), {
      code: "setpriv-writable",
      values: {
        path: via,
        kind: "link",
        owner: uid,
        mode: ((linked.v[0]?.mode ?? 0) & 0o7777).toString(8),
      },
    });

    const dir = chainReader()(undefined as never, real);
    assert.equal(dir.k, "ok", JSON.stringify(dir));
    if (dir.k !== "ok") return;
    const above = dir.v.find((l) => l.path === open);
    assert.ok(above, "the 0775 directory is in the chain");
    assert.equal(above?.uid, uid);
    assert.equal((above?.mode ?? 0) & 0o7777, 0o775);
    // The file under it is the test's own at 0644; the judge's first refusal is whichever link is first not root's.
    const verdict = judgeSetprivChain(dir.v.slice(1));
    assert.deepEqual(plainRefusal(verdict), {
      code: "setpriv-writable",
      values: { path: open, kind: "directory", owner: uid, mode: "775" },
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  assert.equal(existsSync(base), false, "the made tree is removed");
});
const plainRefusal = (r: Refusal | undefined) =>
  r === undefined ? undefined : { code: r.code, values: { ...r.values } };

// ---- the real setpriv, as this test's own uid (6c.H05 to 6c.H07) --------------------------------------------------

const SKIP = LINUX || setprivSkip();
const needSetpriv = () =>
  assert.ok(
    existsSync(SETPRIV),
    SETPRIV + " is absent: install util-linux's setpriv for these tests",
  );

test("6c.H05 B1 probeSetpriv(setprivProbeArgv(65000)) is ok with a util-linux version", {
  skip: SKIP,
  timeout: 15_000,
}, async () => {
  needSetpriv();
  // One real process: the "--version" alone that a failed probe would run is answered by a fake, so the file keeps to
  // the three setpriv processes it states.
  let real = 0;
  const io = {
    async run(argv: readonly string[], limits: Limits): Promise<Run> {
      real++;
      if (real === 1) return (await realProbeIo.run(argv, limits)) as Run;
      return RAN({ stdout: "setpriv from util-linux 9.9.9\n" });
    },
  };
  const r = await probeSetpriv(PROBE, io as never);
  assert.equal("ok" in r && r.ok, true, JSON.stringify(r));
  assert.match((r as { version: string }).version, VERSION);
  assert.equal(real, 1, "the probe ran once");
});

test("6c.H06 B1 with --no-such-option first, the real setpriv gives setpriv-options with exit 1 and a version", {
  skip: SKIP,
  timeout: 15_000,
}, async () => {
  needSetpriv();
  // The real first run (one process); the "--version" alone is answered by a fake with a version no real setpriv has.
  const seen: Run[] = [];
  const argvs: (readonly string[])[] = [];
  const io = {
    async run(argv: readonly string[], limits: Limits): Promise<Run> {
      argvs.push(argv);
      if (argvs.length === 1) {
        const r = (await realProbeIo.run(argv, limits)) as Run;
        seen.push(r);
        return r;
      }
      return RAN({ stdout: "setpriv from util-linux 9.9.9\n" });
    },
  };
  const r = await probeSetpriv([SETPRIV, "--no-such-option", ...PROBE.slice(1)], io as never);
  assert.equal(seen.length, 1, "the first run went to the real setpriv");
  assert.equal(seen[0]?.status, 1);
  assert.deepEqual(r, {
    code: "setpriv-options",
    values: { status: "exit 1", version: "setpriv from util-linux 9.9.9" },
  });
  assert.deepEqual(argvs[1], [SETPRIV, "--version"]);
});

test("6c.H07 B1 slotArgv(65000) then /bin/sh -c : as a uid with no capability exits 127 before the exec", {
  skip: SKIP,
  timeout: 15_000,
}, () => {
  needSetpriv();
  const [program, ...args] = [...slotArgv(65000), "/bin/sh", "-c", ":"];
  assert.ok(program !== undefined);
  const r = spawnSync(program, args, { env: {}, timeout: 5000, encoding: "utf8" });
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.signal, null);
  assert.equal(r.status, 127, r.stderr);
  assert.equal(r.stdout, "");
  assert.notEqual(r.stderr, "", "setpriv says why it failed");
});

test("6c.H07 after H05 to H07 no process of uid 65000 is in /proc, zombies included", {
  skip: LINUX,
}, () => {
  // One pass over /proc's entries, no wait: a process that vanishes under the read is gone.
  const held: string[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    let s: string;
    try {
      s = readFileSync("/proc/" + name + "/status", "utf8");
    } catch {
      continue;
    }
    const m = /^Uid:\t(\d+)\t(\d+)\t(\d+)\t(\d+)$/m.exec(s);
    if (m?.slice(1, 5).includes("65000")) held.push(name);
  }
  assert.deepEqual(held, []);
});

// #673 PR 2: a refused range carries a free base, and a run of ids is one refusal.
const rangeValues = (input: StaticInput, r = host()) =>
  evaluateStatic(r, input)
    .filter((x) => x.code === "uid-range")
    .map((x) => ({ ...x.values }) as Record<string, unknown>);
const spansAt = (...ids: number[]) => ids.map((first) => ({ first, count: 1 }));
const filesWith = (o: Record<string, unknown>) =>
  withUid({}, goodStatics({ files: { ...goodStatics().files, ...o } }));

test("673.H01 a colliding base carries fitUidBase", () => {
  const at = { id: 2003, place: "/etc/passwd" };
  assert.deepEqual(rangeValues(filesWith({ passwd: ok(spansAt(2003)) })), [
    { ...at, fitUidBase: 98304 },
  ]);
  assert.deepEqual(rangeValues(filesWith({ passwd: ok(spansAt(2003, 98304)) })), [
    { ...at, fitUidBase: 98560 },
  ]);
  const all = [98304, 98560, 98816, 99072, 99328, 99584, 60928];
  assert.deepEqual(rangeValues(filesWith({ passwd: ok(spansAt(2003, ...all)) })), [at]);
});

test("673.H01 no figure rests on an account file or an id map that was not read", () => {
  // A supplementary group of the host is in the range, so the range is refused whatever the files say.
  const r = host({ status: ok({ ...rootStatus(HOST_PID), groups: [2001] }) });
  const refused = { id: 2001, place: "one of the host's supplementary groups" };
  // The control: with every file read, the same host gets a figure.
  assert.deepEqual(rangeValues(filesWith({}), r), [{ ...refused, fitUidBase: 98304 }]);
  for (const name of ["passwd", "group", "subuid", "subgid"]) {
    for (const bad of [
      { k: "unreadable", path: "/etc/" + name, errno: "EACCES" },
      { k: "malformed", path: "/etc/" + name },
    ]) {
      assert.deepEqual(rangeValues(filesWith({ [name]: bad }), r), [refused], name + " " + bad.k);
    }
  }
  for (const map of ["uidMap", "gidMap"]) {
    for (const bad of [
      { k: "unreadable", path: "/proc/self/uid_map", errno: "EACCES" },
      { k: "malformed", path: "/proc/self/uid_map" },
    ]) {
      const rs = evaluateStatic(r, withUid({}, goodStatics({ [map]: bad })));
      assert.ok(codes(rs).includes("host-file-unreadable"), map);
      assert.ok(!JSON.stringify(rs).includes("fitUidBase"), map + " " + bad.k);
    }
  }
});

test("673.H02 consecutive ids with one place are one refusal", () => {
  const rs = rangeValues(
    filesWith({
      passwd: ok([{ first: 2002, count: 3 }, ...spansAt(2008)]),
      group: ok(spansAt(2005)),
    }),
  );
  const fitUidBase = 98304;
  assert.deepEqual(rs, [
    { id: 2002, last: 2004, place: "/etc/passwd", fitUidBase },
    { id: 2005, place: "/etc/group", fitUidBase },
    { id: 2008, place: "/etc/passwd", fitUidBase },
  ]);
});

test("673.H02 two ids with one place and a gap between them are two refusals", () => {
  const fitUidBase = 98304;
  assert.deepEqual(rangeValues(filesWith({ passwd: ok(spansAt(2002, 2004)) })), [
    { id: 2002, place: "/etc/passwd", fitUidBase },
    { id: 2004, place: "/etc/passwd", fitUidBase },
  ]);
});

test("673.H02 a whole colliding range is one block that names both ends", () => {
  const rs = evaluateStatic(host(), filesWith({ passwd: ok([{ first: 2000, count: 10 }]) }));
  assert.deepEqual(
    rs.map((r) => ({ code: r.code, values: { ...r.values } })),
    [
      {
        code: "uid-range",
        values: { id: 2000, last: 2009, place: "/etc/passwd", fitUidBase: 98304 },
      },
    ],
  );
});

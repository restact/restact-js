// The privilege floor under an operator's launcher (ADR 0024 sections 4 and 6, slice 6d, task 4). The names are the
// plan's 6d.F01 to 6d.F09; 6d.F10 and 6d.F11 are the fail-closed rows for the two readings. 6d.F01 to F05, F07's
// injected rows, F09's first test, F10 and F99 start no process. The others are B2: at most one idle canary at a time,
// under /usr/bin/env as the whole argv, or one stand-in shell.
//
// No test here may let the proof grow a canary. Each proof stops at its first canary: at the floor, or else at the host's
// read of the canary's descriptors (the readHostState seam says EACCES). A guard on the canary's stdin kills it instead
// of writing a second probe.
//
// The plan fixes judgeFloor, FloorHost and readFloorHost. It does not fix the seams below, which these tests need:
//  - readFloorHost(io?): io's members, each the real one when left out, are read(path): string, openAppend(path): void
//    (opens to append and closes; throws when it cannot) and ownerOf(path): number. The host reads
//    /proc/self/status, /proc/self/uid_map and /proc/sys/kernel/overflowuid.
//  - ProveIo gains readFloorHost(): FloorHost | Refusal, uidMap(pid): IdRange[] | undefined (undefined: does not parse;
//    a failed read throws) and readHostState(f): HostState. The floor reads the child's status through ProveIo.status.
import assert from "node:assert/strict";
import cp from "node:child_process";
import fs, {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Launcher } from "../src/node/process/launchers.ts";
import type { Spawned, SpawnSpec } from "../src/node/process/spawn.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import {
  type IdRange,
  parseIdMap,
  parseStat,
  parseStatus,
  type Status,
} from "../src/process/procfs.ts";
import { ProcessPoolRefusedError, type Refusal } from "../src/process/refusals.ts";
import type { FloorSkip } from "../src/process/shell.ts";
import { polluted } from "./pollute.ts";
import { loadLaunchers, loadProof, loadSpawn } from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { holders, hostFacts, LINUX, show, sleep } from "./process-proof-helpers.ts";
import { healthyReadings } from "./process-uid-proof-helpers.ts";

const UNGATED = { skip: LINUX, timeout: 30_000 };
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "restact-floor-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

type Privileges = Readonly<{
  uids: readonly number[];
  capPrm: bigint;
  noNewPrivs: 0 | 1;
  uidMap: readonly IdRange[] | undefined;
}>;
type FloorHost = Readonly<{ own: Privileges; skips: readonly FloorSkip[] }>;
type FloorIo = {
  read(path: string): string;
  openAppend(path: string): void;
  ownerOf(path: string): number;
};

// Lazy, so a missing module or export fails the test that needs it and not the file.
const loadFloor = () => import("../src/process/floor.ts");
const loadOperator = () => import("../src/node/process/operator.ts");

async function judge(child: Privileges, host: Privileges): Promise<Refusal | undefined> {
  return (await loadFloor()).judgeFloor(child, host);
}
type ReadFloorHost = (io?: Partial<FloorIo>) => FloorHost | Refusal;
async function floorReader(): Promise<ReadFloorHost> {
  const { readFloorHost: read } = await loadOperator();
  assert.equal(typeof read, "function", "operator.ts exports readFloorHost");
  return read as ReadFloorHost;
}
async function readFloorHost(io?: Partial<FloorIo>): Promise<FloorHost | Refusal> {
  return (await floorReader())(io);
}
const hostOf = (r: FloorHost | Refusal): FloorHost => {
  assert.ok(!("code" in r), show(r));
  return r as FloorHost;
};

// ---- privileges by hand --------------------------------------------------------------------------------------------

const FULL: readonly IdRange[] = [{ inside: 0, outside: 0, count: 4294967295 }];
const of = (p: Partial<Privileges> = {}): Privileges => ({
  uids: [1000, 1000, 1000, 1000],
  capPrm: 0n,
  noNewPrivs: 0,
  uidMap: FULL,
  ...p,
});
const ROOT_UIDS = [0, 0, 0, 0];
const ALL_CAPS = 0x000001ffffffffffn;
const BIT = 0x400n;

const floorRefusal = (check: string, got: string, host: string): object => ({
  code: "launcher-floor",
  values: { check, got, host },
});
const said = (r: Refusal | undefined): object | undefined =>
  r === undefined ? undefined : { code: r.code, values: r.values };

// ---- 6d.F01 to F04: the rule ----------------------------------------------------------------------------------------

test("6d.F01 pure: equal privileges pass, for a plain host, a root host and a host with NoNewPrivs 1", async () => {
  for (const p of [of(), of({ uids: ROOT_UIDS, capPrm: ALL_CAPS }), of({ noNewPrivs: 1 })]) {
    assert.equal(await judge(p, p), undefined, show(p));
  }
});

test("6d.F02 pure: uid 0 as real, effective, saved and file-system uid, each alone", async () => {
  for (let at = 0; at < 4; at++) {
    const uids = [1000, 1000, 1000, 1000];
    uids[at] = 0;
    assert.deepEqual(
      said(await judge(of({ uids }), of())),
      floorRefusal("uid", uids.join(","), "1000,1000,1000,1000"),
      "field " + at,
    );
  }
  // A host with uid 0 in any of its four has it: the child's gives nothing new.
  assert.equal(
    await judge(of({ uids: ROOT_UIDS }), of({ uids: [1000, 1000, 0, 1000] })),
    undefined,
  );
  // Another uid than the host's is not the floor's matter.
  assert.equal(await judge(of({ uids: [7, 7, 7, 7] }), of()), undefined);
});

test("6d.F02 pure: a child that breaks all three rules is refused by uid, and one that breaks the last two by NoNewPrivs", async () => {
  const host = of({ noNewPrivs: 1 });
  const all = of({ uids: ROOT_UIDS, noNewPrivs: 0, capPrm: BIT });
  assert.deepEqual(
    said(await judge(all, host)),
    floorRefusal("uid", "0,0,0,0", "1000,1000,1000,1000"),
  );
  assert.deepEqual(
    said(await judge(of({ noNewPrivs: 0, capPrm: BIT }), host)),
    floorRefusal("no-new-privs", "0", "1"),
  );
});

test("6d.F03 pure: NoNewPrivs in its four pairs", async () => {
  for (const [child, host] of [
    [0, 0],
    [1, 0],
    [1, 1],
  ] as const) {
    assert.equal(await judge(of({ noNewPrivs: child }), of({ noNewPrivs: host })), undefined);
  }
  assert.deepEqual(
    said(await judge(of({ noNewPrivs: 0 }), of({ noNewPrivs: 1 }))),
    floorRefusal("no-new-privs", "0", "1"),
  );
});

test("6d.F04 pure: one added bit with the host's map, with a map that holds outer 0, with one that does not, with a map that does not parse, and with an unmapped outer id", async () => {
  const refused = floorRefusal("cap-prm", "0000000000000400", "0000000000000000");
  const added = (uidMap: readonly IdRange[] | undefined, host = of()) =>
    judge(of({ capPrm: BIT, uidMap }), host);
  // The same namespace: an equal map, also one that holds no outer 0.
  assert.deepEqual(said(await added(FULL)), refused, "the host's map");
  const inContainer = [{ inside: 0, outside: 100_000, count: 65_536 }];
  assert.deepEqual(
    said(await added([{ ...inContainer[0] }] as IdRange[], of({ uidMap: inContainer }))),
    refused,
    "an equal map that holds no outer 0",
  );
  // A range that holds outer 0, whatever its inside id.
  for (const uidMap of [
    [{ inside: 0, outside: 0, count: 1 }],
    [
      { inside: 0, outside: 1000, count: 1 },
      { inside: 1000, outside: 0, count: 1 },
    ],
  ]) {
    assert.deepEqual(said(await added(uidMap)), refused, show(uidMap));
  }
  // A namespace below that does not map the host's uid 0.
  assert.equal(await added([{ inside: 0, outside: 1000, count: 1 }]), undefined);
  assert.deepEqual(said(await added(undefined)), refused, "a map that does not parse");
  assert.deepEqual(
    said(await added(undefined, of({ uidMap: undefined }))),
    refused,
    "two maps that do not parse are never equal",
  );
  const unmapped = parseIdMap("         0 4294967295          1\n");
  assert.deepEqual(said(await added(unmapped)), refused, "the outer id 4294967295");
});

// A parsed child map says nothing without the host's to hold it against.
test("6d.F04 pure: an unreadable host map refuses an added bit, and only an added one", async () => {
  const host = of({ uidMap: undefined });
  const uidMap = [{ inside: 0, outside: 1000, count: 1 }];
  assert.equal(await judge(of({ uidMap }), host), undefined, "no added capability");
  assert.deepEqual(
    said(await judge(of({ capPrm: BIT, uidMap }), host)),
    floorRefusal("cap-prm", "0000000000000400", "0000000000000000"),
  );
});

test("6d.F04 pure: only a bit the host lacks counts, and the values are sixteen hex digits", async () => {
  assert.equal(await judge(of({ capPrm: BIT }), of({ capPrm: ALL_CAPS })), undefined, "fewer");
  assert.equal(await judge(of({ capPrm: BIT }), of({ capPrm: BIT })), undefined, "the same");
  assert.deepEqual(
    said(await judge(of({ capPrm: 0x2n }), of({ capPrm: 0x1n }))),
    floorRefusal("cap-prm", "0000000000000002", "0000000000000001"),
    "as many bits, another one",
  );
});

// ---- 6d.F05: recorded /proc texts -----------------------------------------------------------------------------------

// Recorded on 2026-12-25 in `systemd-run --user --scope` on a development machine (Linux 7.3, not root); the pids,
// uids and group ids are replaced. The lines the parser does not read are left out.
const USER_SCOPE_STATUS = [
  "Name:\tcat",
  "Umask:\t0022",
  "State:\tR (running)",
  "Tgid:\t4242",
  "Ngid:\t0",
  "Pid:\t4242",
  "PPid:\t4241",
  "TracerPid:\t0",
  "Uid:\t1000\t1000\t1000\t1000",
  "Gid:\t1000\t1000\t1000\t1000",
  "FDSize:\t64",
  "Groups:\t1001 1002 1003 ",
  "NStgid:\t4242",
  "NSpid:\t4242",
  "Threads:\t1",
  "CapInh:\t0000000800000000",
  "CapPrm:\t0000000000000000",
  "CapEff:\t0000000000000000",
  "CapBnd:\t000001ffffffffff",
  "CapAmb:\t0000000000000000",
  "NoNewPrivs:\t0",
  "Seccomp:\t0",
  "",
].join("\n");
const INITIAL_UID_MAP = "         0          0 4294967295\n";

const withLine = (text: string, key: string, value: string): string => {
  const re = new RegExp("^" + key + ":.*$", "m");
  assert.match(text, re, "the text has the line " + key);
  return text.replace(re, key + ":\t" + value);
};

// Not recorded: no sudo, service or podman runs here. Written from proc(5) (the Uid, CapPrm and NoNewPrivs lines) and
// user_namespaces(7) (uid_map as a reader in the initial namespace sees it), on the text above.
const SUDO_STATUS = withLine(
  withLine(USER_SCOPE_STATUS, "Uid", "0\t0\t0\t0"),
  "CapPrm",
  "000001ffffffffff",
);
const SERVICE_STATUS = withLine(USER_SCOPE_STATUS, "Uid", "1001\t1001\t1001\t1001");
// Rootless podman: the container's root is the user's own uid outside, with the runtime's default capabilities.
const ROOTLESS_STATUS = withLine(USER_SCOPE_STATUS, "CapPrm", "00000000800405fb");
const ROOTLESS_UID_MAP = "         0       1000          1\n         1     100000      65536\n";

function privileges(status: string, uidMap: string): Privileges {
  const s = parseStatus(status);
  assert.ok(s, "the status text parses");
  return { uids: s.uid, capPrm: s.capPrm, noNewPrivs: s.noNewPrivs, uidMap: parseIdMap(uidMap) };
}

test("6d.F05 pure: recorded /proc texts: sudo without --uid refuses by uid; a user scope, a service with --uid and a rootless container pass", async () => {
  const host = privileges(USER_SCOPE_STATUS, INITIAL_UID_MAP);
  assert.deepEqual(
    said(await judge(privileges(SUDO_STATUS, INITIAL_UID_MAP), host)),
    floorRefusal("uid", "0,0,0,0", "1000,1000,1000,1000"),
  );
  for (const [what, status, map] of [
    ["a user scope", USER_SCOPE_STATUS, INITIAL_UID_MAP],
    ["a service with --uid", SERVICE_STATUS, INITIAL_UID_MAP],
    ["a rootless container", ROOTLESS_STATUS, ROOTLESS_UID_MAP],
  ] as const) {
    assert.equal(await judge(privileges(status, map), host), undefined, what);
  }
});

// ---- 6d.F07, F10: the host's own reading ----------------------------------------------------------------------------

type Reads = {
  status?: string;
  uidMap?: string;
  overflow?: string;
  opens?: boolean;
  owner?: number;
  fail?: Record<string, string>;
};
const PATHS = {
  status: "/proc/self/status",
  uidMap: "/proc/self/uid_map",
  overflow: "/proc/sys/kernel/overflowuid",
};

// A host that reads what it is told. Its members count, so a test sees that they were used.
function hostIo(r: Reads = {}): { io: FloorIo; read: string[]; opened: string[] } {
  const read: string[] = [];
  const opened: string[] = [];
  const texts: Record<string, string> = {
    [PATHS.status]: r.status ?? USER_SCOPE_STATUS,
    [PATHS.uidMap]: r.uidMap ?? INITIAL_UID_MAP,
    [PATHS.overflow]: r.overflow ?? "65534\n",
  };
  const fail = (path: string): void => {
    const code = r.fail?.[path];
    if (code !== undefined) throw Object.assign(new Error(code), { code });
  };
  return {
    read,
    opened,
    io: {
      read: (path) => {
        read.push(path);
        fail(path);
        const t = texts[path];
        assert.ok(t !== undefined, "an unexpected read: " + path);
        return t;
      },
      openAppend: (path) => {
        opened.push(path);
        fail(path);
        if (r.opens !== true) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
      ownerOf: (path) => {
        fail(path);
        assert.equal(path, "/dev/null");
        return r.owner ?? 0;
      },
    },
  };
}

const CORE_PATTERN = "/proc/sys/kernel/core_pattern";
const corePattern = (): string => readFileSync(CORE_PATTERN, "utf8");

test(
  "6d.F07 B2, no child: readFloorHost on this machine gives its own privileges and no skips",
  UNGATED,
  async () => {
    const before = corePattern();
    const h = hostOf(await readFloorHost());
    const s = parseStatus(readFileSync("/proc/self/status", "utf8")) as Status;
    assert.deepEqual(h.own, {
      uids: s.uid,
      capPrm: s.capPrm,
      noNewPrivs: s.noNewPrivs,
      uidMap: parseIdMap(readFileSync("/proc/self/uid_map", "utf8")),
    });
    assert.notEqual(s.uid[1], 0, "this test is for a host that is not root");
    assert.deepEqual(h.skips, []);
    assert.equal(corePattern(), before);
  },
);

test("6d.F07 pure: with injected reads that succeed, both skips", async () => {
  const h = hostIo({ status: SUDO_STATUS, opens: true, owner: 0 });
  const got = hostOf(await readFloorHost(h.io));
  assert.deepEqual([...got.skips].sort(), ["core-pattern", "dev-null-owner"]);
  assert.deepEqual(got.own, privileges(SUDO_STATUS, INITIAL_UID_MAP));
  assert.deepEqual(h.opened, [CORE_PATTERN]);
  assert.ok(h.read.includes(PATHS.status) && h.read.includes(PATHS.uidMap), show(h.read));
});

test("6d.F07 pure: an attempt the host cannot make for itself is not skipped", async () => {
  const skips = async (r: Reads) =>
    [...hostOf(await readFloorHost(hostIo({ status: SUDO_STATUS, ...r }).io)).skips].sort();
  assert.deepEqual(await skips({ opens: false, owner: 0 }), ["dev-null-owner"]);
  assert.deepEqual(await skips({ opens: true, owner: 5 }), ["core-pattern"], "another's /dev/null");
  assert.deepEqual(
    await skips({
      opens: true,
      owner: 65534,
      status: withLine(SUDO_STATUS, "Uid", "65534\t65534\t65534\t65534"),
    }),
    ["core-pattern"],
    "the overflow uid owns nothing",
  );
  for (const path of [PATHS.overflow, "/dev/null"]) {
    assert.deepEqual(
      await skips({ opens: true, fail: { [path]: "EACCES" } }),
      ["core-pattern"],
      path,
    );
  }
});

test(
  "6d.F07 B2, no child: the real attempt opens core_pattern to append, closes it and writes nothing",
  UNGATED,
  async () => {
    const before = corePattern();
    const real = { open: fs.openSync, close: fs.closeSync, write: fs.writeSync };
    const flags: unknown[] = [];
    const closed: number[] = [];
    let fd: number | undefined;
    let writes = 0;
    // The open is answered with /dev/null, so nothing here can reach the file whatever the code does next.
    fs.openSync = ((path: fs.PathLike, flag: fs.OpenMode, mode?: fs.Mode) => {
      if (path !== CORE_PATTERN) return real.open(path, flag, mode);
      flags.push(flag);
      fd = real.open("/dev/null", "a");
      // The number may have been closed before: only a close after this open counts.
      closed.length = 0;
      return fd;
    }) as typeof fs.openSync;
    fs.closeSync = (n: number) => {
      closed.push(n);
      real.close(n);
    };
    fs.writeSync = ((n: number, ...rest: [string]) => {
      if (n === fd) writes++;
      return real.write(n, ...rest);
    }) as typeof fs.writeSync;
    syncBuiltinESMExports();
    let got: FloorHost;
    try {
      got = hostOf(await readFloorHost());
    } finally {
      fs.openSync = real.open;
      fs.closeSync = real.close;
      fs.writeSync = real.write;
      syncBuiltinESMExports();
      if (fd !== undefined && !closed.includes(fd)) real.close(fd);
    }
    assert.equal(flags.length, 1, "the open was intercepted");
    const [flag] = flags;
    const { O_APPEND, O_TRUNC } = fs.constants;
    assert.ok(
      flag === "a" ||
        (typeof flag === "number" && (flag & O_APPEND) !== 0 && (flag & O_TRUNC) === 0),
      "opened to append: " + String(flag),
    );
    assert.ok(closed.includes(fd as number), "closed");
    assert.equal(writes, 0);
    assert.deepEqual(got.skips, ["core-pattern"]);
    assert.equal(corePattern(), before);
  },
);

test("6d.F14 pure: /dev/null is held against the host's effective uid, not its real, saved or file-system one", async () => {
  const status = withLine(USER_SCOPE_STATUS, "Uid", "1000\t1001\t1002\t1003");
  for (const [owner, skips] of [
    [1001, ["dev-null-owner"]],
    [1000, []],
    [1002, []],
    [1003, []],
  ] as const) {
    const h = hostIo({ status, owner });
    assert.deepEqual([...hostOf(await readFloorHost(h.io)).skips], skips, "owner " + String(owner));
    assert.ok(h.read.includes(PATHS.overflow), "the injected reads were used");
  }
});

test("6d.F10 pure: a host status or uid_map that cannot be read, or a status that does not parse, is a refusal", async () => {
  const unreadable = async (r: Reads, path: string, what: string) => {
    const got = await readFloorHost(hostIo(r).io);
    assert.ok("code" in got, what + ": " + show(got));
    assert.equal(got.code, "host-file-unreadable", what);
    assert.equal((got.values as Record<string, unknown>)["path"], path, what);
  };
  for (const path of [PATHS.status, PATHS.uidMap]) {
    for (const code of ["EACCES", "ENOENT", "EIO"]) {
      await unreadable({ fail: { [path]: code } }, path, path + " " + code);
    }
  }
  const bad: [string, string][] = [["empty", ""]];
  for (const key of ["Uid", "CapPrm", "NoNewPrivs"]) {
    const line = new RegExp("^" + key + ":.*\n", "m").exec(USER_SCOPE_STATUS)?.[0] as string;
    bad.push([key + " missing", USER_SCOPE_STATUS.replace(line, "")]);
    bad.push([key + " doubled", USER_SCOPE_STATUS.replace(line, line + line)]);
    bad.push([
      key + " cut short",
      USER_SCOPE_STATUS.slice(0, USER_SCOPE_STATUS.indexOf(line) + line.length - 3),
    ]);
    bad.push([key + " unparsable", withLine(USER_SCOPE_STATUS, key, "x")]);
  }
  for (const [what, status] of bad) await unreadable({ status }, PATHS.status, what);
});

test("6d.F10 pure: a host uid_map that is read and does not parse is no refusal, and its map is undefined", async () => {
  const got = hostOf(await readFloorHost(hostIo({ uidMap: "0 0\n" }).io));
  assert.equal(got.own.uidMap, undefined);
});

test(
  "6d.F10 pure: readFloorHost takes no member of its reads from Object.prototype",
  UNGATED,
  async () => {
    const read = await floorReader();
    let inherited = 0;
    const got = polluted(
      "openAppend",
      () => void inherited++,
      () => read({}),
    );
    assert.equal(inherited, 0);
    assert.deepEqual(hostOf(got).skips, []);
  },
);

// ---- 6d.F09: the host reads itself for each child -------------------------------------------------------------------

const hostSpec = async (
  mode: string,
  extra: object = {},
  launcher?: Launcher,
): Promise<SpawnSpec> => {
  const host = await hostFacts();
  return {
    launcher: launcher ?? { prefix: [], node: host.node, root: host.root },
    host,
    mode,
    dataBytes: CANARY_DATA,
    extraDescriptor: false,
    ...extra,
  } as unknown as SpawnSpec;
};

test(
  "6d.F09 pure: a host reading that changes between two children, from uid 0 to another uid",
  UNGATED,
  async () => {
    const child = privileges(SUDO_STATUS, INITIAL_UID_MAP);
    const reads: Reads = { status: SUDO_STATUS, opens: true, owner: 0 };
    const asRoot = hostIo(reads).io;
    const asUser = hostIo({ status: USER_SCOPE_STATUS, opens: false, owner: 0 }).io;
    let gaveUp = false;
    const io: FloorIo = {
      read: (p) => (gaveUp ? asUser : asRoot).read(p),
      openAppend: (p) => (gaveUp ? asUser : asRoot).openAppend(p),
      ownerOf: (p) => (gaveUp ? asUser : asRoot).ownerOf(p),
    };
    const first = hostOf(await readFloorHost(io));
    assert.equal(await judge(child, first.own), undefined);
    // The host gives up its uid between the two children.
    gaveUp = true;
    const second = hostOf(await readFloorHost(io));
    assert.deepEqual(
      said(await judge(child, second.own)),
      floorRefusal("uid", "0,0,0,0", "1000,1000,1000,1000"),
    );
    assert.deepEqual(second.skips, []);
    const { shellInputOf } = await loadSpawn();
    const input = shellInputOf(await hostSpec("floor", { floorSkips: second.skips }));
    assert.equal(input.mode, "floor");
    assert.deepEqual(input.floorSkips, []);
  },
);

// ---- 6d.F08: the spawn's mode ---------------------------------------------------------------------------------------

// A stand-in launcher that writes the words it is given and ends.
const DUMP = join(scratch, "dump.sh");
writeFileSync(DUMP, '#!/bin/sh\nout=$1\nshift\nprintf \'%s\\0\' "$@" >"$out"\n');
chmodSync(DUMP, 0o755);

async function operator(argv: string[]): Promise<Launcher> {
  const checked = checkProcessOptions({ launcher: { argv }, trustedLauncher: true });
  return (await loadLaunchers()).launcherFor(checked, await hostFacts(), []);
}

const modeOf = (words: readonly string[]): string | undefined => {
  const at = words.indexOf("restact-limit");
  return at < 0 ? undefined : words[at + 2];
};

let dumps = 0;
async function spawnedMode(mode: string, extra: object = {}): Promise<string | undefined> {
  const out = join(scratch, "words-" + String(dumps++));
  const spec = await hostSpec(mode, extra, await operator([DUMP, out]));
  const { spawnChild } = await loadSpawn();
  const sp = spawnChild(spec);
  try {
    const x = await Promise.race([sp.exited, sleep(10_000)]);
    assert.equal((x as { code?: number } | undefined)?.code, 0, sp.stderrHead());
  } finally {
    sp.killGroup();
  }
  return modeOf(readFileSync(out, "utf8").split("\0"));
}

test(
  "6d.F08 B2, 1 process at a time: a spawn under the floor passes the shell floor and its suffixes",
  UNGATED,
  async () => {
    assert.equal(await spawnedMode("floor"), "floor");
    assert.equal(await spawnedMode("floor", { floorSkips: [] }), "floor");
    assert.equal(
      await spawnedMode("floor", { floorSkips: ["core-pattern"] }),
      "floor+core-pattern",
    );
    assert.equal(
      await spawnedMode("floor", { floorSkips: ["dev-null-owner", "core-pattern"] }),
      "floor+core-pattern+dev-null-owner",
    );
  },
);

test(
  "6d.F08 B2, 1 process at a time: a spawn under the reach test or none never passes floor",
  UNGATED,
  async () => {
    assert.equal(await spawnedMode("test"), "reach");
    assert.equal(await spawnedMode("skip"), "skip");
  },
);

test(
  "6d.F08 B2, 1 process at a time: a floorSkips on Object.prototype reaches no spawn",
  UNGATED,
  async () => {
    const real = Object.getOwnPropertyDescriptor(Object.prototype, "floorSkips");
    assert.equal(real, undefined);
    Object.defineProperty(Object.prototype, "floorSkips", {
      configurable: true,
      value: ["core-pattern"],
    });
    try {
      assert.equal(await spawnedMode("floor"), "floor");
      assert.equal(await spawnedMode("test"), "reach");
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>)["floorSkips"];
    }
  },
);

// ---- 6d.F06, F09, F11: the floor in the proof -----------------------------------------------------------------------

const ids = new Set<string>();

const ownPrivileges = (): Privileges =>
  privileges(readFileSync("/proc/self/status", "utf8"), readFileSync("/proc/self/uid_map", "utf8"));
const childStatus = (pid: number): Status | undefined =>
  parseStatus(readFileSync("/proc/" + String(pid) + "/status", "utf8"));
const eacces = (): never => {
  throw Object.assign(new Error("EACCES"), { code: "EACCES" });
};

type Proven = {
  refusals: readonly Refusal[];
  pid: number;
  modes: (string | undefined)[];
  statusPids: number[];
  uidMapPids: number[];
  startTimePids: number[];
  hostReads: number;
  stateReads: number;
};

async function proven(o: {
  host?: (read: number) => FloorHost | Refusal;
  child?: (s: Status) => Status | undefined;
  status?: (pid: number) => Status | undefined;
  uidMap?: (pid: number) => readonly IdRange[] | undefined;
  // The answer to the first read of a start time, given the real one; every later read is the real one.
  firstStartTime?: (real: bigint) => bigint | undefined;
  nsLink?: (pid: number) => void;
}): Promise<Proven> {
  const { prove, readHostState } = await loadProof();
  const out: Proven = {
    refusals: [],
    pid: 0,
    modes: [],
    statusPids: [],
    uidMapPids: [],
    startTimePids: [],
    hostReads: 0,
    stateReads: 0,
  };
  const spawned: Spawned[] = [];
  let grew = false;
  const io: Record<string, unknown> = {
    readStatic: () => healthyReadings(),
    status: (pid: number) => {
      out.statusPids.push(pid);
      if (o.status !== undefined) return o.status(pid);
      const s = childStatus(pid);
      return s === undefined || o.child === undefined ? s : o.child(s);
    },
    // Step 4's reads of the canary are denied, so a proof that passes the floor stops here and grows nothing.
    readHostState: (f: { pid: number; startTime: bigint }) => {
      out.stateReads++;
      return { ...readHostState(f), extraFd: { denied: "EACCES" }, environ: { denied: "EACCES" } };
    },
  };
  if (o.firstStartTime !== undefined) {
    io["startTime"] = (pid: number) => {
      out.startTimePids.push(pid);
      const real = parseStat(readFileSync("/proc/" + String(pid) + "/stat", "utf8"))?.startTime;
      assert.ok(real !== undefined, "the stat of " + String(pid) + " parses");
      return out.startTimePids.length === 1 ? o.firstStartTime?.(real) : real;
    };
  }
  if (o.host !== undefined) io["readFloorHost"] = () => o.host?.(out.hostReads++);
  if (o.nsLink !== undefined) io["nsLink"] = o.nsLink;
  if (o.uidMap !== undefined) {
    io["uidMap"] = (pid: number) => {
      out.uidMapPids.push(pid);
      return o.uidMap?.(pid);
    };
  }
  const realSpawn = cp.spawn;
  cp.spawn = ((file: string, args: string[], options: object) => {
    if (args.includes("restact-limit")) out.modes.push(modeOf(args));
    return realSpawn(file, args, options);
  }) as typeof cp.spawn;
  syncBuiltinESMExports();
  try {
    const err = await prove({
      memoryLimitBytes: 1024 * 1024 * 1024,
      size: 2,
      maxProcesses: 9,
      maxQueuedBytes: 256 * 1024 * 1024,
      reach: "floor" as never,
      launcher: await operator(["/usr/bin/env"]),
      io,
      onSpawn: (s) => {
        ids.add(s.id);
        spawned.push(s);
        const write = s.write;
        let writes = 0;
        // The first write is the state probe; the next would be the control's growth.
        (s as { write: Spawned["write"] }).write = (bytes) => {
          if (++writes === 1) return write(bytes);
          grew = true;
          s.killGroup();
        };
      },
    }).then(
      () => assert.fail("the proof passed"),
      (e: unknown) => e,
    );
    assert.equal(grew, false, "the proof went on to grow a canary: " + String(err));
    assert.ok(err instanceof ProcessPoolRefusedError, String(err));
    assert.equal(spawned.length, 1, "one canary");
    out.refusals = err.refusals;
    out.pid = (spawned[0] as Spawned).pid;
  } finally {
    cp.spawn = realSpawn;
    syncBuiltinESMExports();
    for (const s of spawned) s.killGroup();
  }
  return out;
}

// What a proof that passed the floor is refused: the host's denied read of the extra descriptor.
function passedFloor(p: Proven, what: string): void {
  assert.deepEqual(
    p.refusals.map((r) => r.code),
    ["host-file-unreadable"],
    what + ": " + show(p.refusals),
  );
  assert.equal(
    (p.refusals[0]?.values as Record<string, unknown> | undefined)?.["path"],
    "/proc/" + String(p.pid) + "/fd/100",
    what,
  );
  assert.equal(p.stateReads, 1, what + ": step 4's read was intercepted");
  assert.ok(p.statusPids.includes(p.pid), what + ": the canary's status was read");
}

const NNP_1 = (): FloorHost => ({ own: { ...ownPrivileges(), noNewPrivs: 1 }, skips: [] });

test("6d.F06 B2, 1 child: under /usr/bin/env the real reads pass the floor", UNGATED, async () => {
  const p = await proven({});
  passedFloor(p, "real reads");
  assert.deepEqual(p.modes, ["floor"]);
});

test(
  "6d.F06 B2, 1 child: a host reading with NoNewPrivs 1 is launcher-floor, before step 4's reads",
  UNGATED,
  async () => {
    const p = await proven({ host: NNP_1, child: (s) => ({ ...s, noNewPrivs: 0 }) });
    assert.ok(p.hostReads > 0, "the host's reading was intercepted");
    assert.deepEqual(
      p.refusals.map(said),
      [floorRefusal("no-new-privs", "0", "1")],
      show(p.refusals),
    );
  },
);

test(
  "6d.F06 B2, 1 child: a child with a bit the host lacks is launcher-floor",
  UNGATED,
  async () => {
    assert.equal(ownPrivileges().capPrm & BIT, 0n, "this test is for a host without the bit");
    const p = await proven({ child: (s) => ({ ...s, capPrm: s.capPrm | BIT }) });
    assert.ok(p.statusPids.includes(p.pid), "the canary's status was read");
    assert.deepEqual(
      p.refusals.map(said),
      [floorRefusal("cap-prm", "0000000000000400", "0000000000000000")],
      show(p.refusals),
    );
  },
);

test(
  "6d.F06 B2, 1 child: the canary's spawn takes the skips of the host's reading",
  UNGATED,
  async () => {
    const p = await proven({
      host: () => ({ own: ownPrivileges(), skips: ["core-pattern"] }),
    });
    assert.ok(p.hostReads > 0, "the host's reading was intercepted");
    assert.deepEqual(p.modes, ["floor+core-pattern"]);
    passedFloor(p, "with a skip");
  },
);

test(
  "6d.F09 B2, 1 child: the host reads itself again before it judges the child, after its spawn",
  UNGATED,
  async () => {
    // The first reading is the spawn's. Every later one has NoNewPrivs 1, as if the host had set it since.
    const p = await proven({
      host: (n) => (n === 0 ? { own: ownPrivileges(), skips: [] } : NNP_1()),
      child: (s) => ({ ...s, noNewPrivs: 0 }),
    });
    assert.ok(p.hostReads >= 2, "two readings: " + String(p.hostReads));
    assert.deepEqual(
      p.refusals.map(said),
      [floorRefusal("no-new-privs", "0", "1")],
      show(p.refusals),
    );
  },
);

const unreadableAt = (p: Proven, file: string, what: string): void => {
  assert.deepEqual(
    p.refusals.map((r) => [r.code, (r.values as Record<string, unknown>)["path"]]),
    [["host-file-unreadable", "/proc/" + String(p.pid) + "/" + file]],
    what + ": " + show(p.refusals),
  );
  assert.equal(p.stateReads, 0, what + ": refused at the floor");
};

test(
  "6d.F11 B2, 1 child at a time: a child's status that cannot be read or does not parse is a refusal",
  UNGATED,
  async () => {
    unreadableAt(await proven({ status: eacces }), "status", "EACCES");
    unreadableAt(await proven({ status: () => undefined }), "status", "does not parse");
  },
);

test(
  "6d.F11 B2, 1 child at a time: a child's uid_map that cannot be read is a refusal, and one that does not parse counts the bits",
  UNGATED,
  async () => {
    const denied = await proven({ uidMap: eacces });
    assert.ok(denied.uidMapPids.includes(denied.pid), "the canary's uid_map was read");
    unreadableAt(denied, "uid_map", "EACCES");
    const added = (s: Status): Status => ({ ...s, capPrm: s.capPrm | BIT });
    const unparsed = await proven({ uidMap: () => undefined, child: added });
    assert.deepEqual(
      unparsed.refusals.map(said),
      [floorRefusal("cap-prm", "0000000000000400", "0000000000000000")],
      show(unparsed.refusals),
    );
    const below = await proven({
      uidMap: () => [{ inside: 0, outside: 1000, count: 1 }],
      child: added,
    });
    assert.ok(below.uidMapPids.includes(below.pid), "the canary's uid_map was read");
    passedFloor(below, "a namespace below with no outer 0");
  },
);

test(
  "6d.F11 B2, 1 child: a host reading that is a refusal rejects the proof with it",
  UNGATED,
  async () => {
    const refusal: Refusal = {
      code: "host-file-unreadable",
      values: { path: "/proc/self/status", reason: "malformed" },
    };
    const p = await proven({
      host: (n) => (n === 0 ? { own: ownPrivileges(), skips: [] } : refusal),
    });
    assert.deepEqual(p.refusals.map(said), [said(refusal)], show(p.refusals));
  },
);

const LOST = [{ code: "proof-canary-lost", values: { canary: "control", status: "gone" } }];

test(
  "6d.F12 B2, 1 child at a time: a canary that is gone at the floor's reads is proof-canary-lost",
  UNGATED,
  async () => {
    for (const code of ["ENOENT", "ESRCH"]) {
      const gone = (): never => {
        throw Object.assign(new Error(code), { code });
      };
      const atStatus = await proven({ status: gone });
      assert.ok(atStatus.statusPids.includes(atStatus.pid), "the canary's status was read");
      const atMap = await proven({ uidMap: gone });
      assert.ok(atMap.uidMapPids.includes(atMap.pid), "the canary's uid_map was read");
      for (const [what, p] of [
        ["status " + code, atStatus],
        ["uid_map " + code, atMap],
      ] as const) {
        assert.deepEqual(p.refusals.map(said), LOST, what + ": " + show(p.refusals));
        assert.equal(p.stateReads, 0, what + ": refused at the floor");
      }
    }
  },
);

test(
  "6d.F13 B2, 1 child at a time: a start time that changed between identify and the floor's reads is proof-canary-lost",
  UNGATED,
  async () => {
    for (const [what, firstStartTime] of [
      ["another process has the pid", (real: bigint) => real + 1n],
      ["no start time", () => undefined],
    ] as const) {
      const p = await proven({ firstStartTime });
      assert.equal(p.startTimePids[0], p.pid, what + ": the canary's start time was read");
      assert.deepEqual(p.refusals.map(said), LOST, what + ": " + show(p.refusals));
      assert.equal(p.stateReads, 0, what + ": refused at the floor");
    }
  },
);

// A grower is judged only after the control has grown past the memory limit, which no test here may do. So this check
// is coupled to the source, as 6a.R27 is: identify judges every canary it finds, with no condition on which one it is,
// and by judgeFloorChild, the one function that judges a child.
test("6d.F15 pure: every canary that is identified is judged by the floor, not only the control", () => {
  const source = readFileSync(new URL("../src/node/process/proof.ts", import.meta.url), "utf8");
  assert.match(
    source,
    /\n {6}if \(i\.reach === "floor"\) check\(judgeFloorChild\(f, l\.plan\.role, io\)\);\n/,
  );
  // No second copy of the judgement stays in the proof.
  assert.doesNotMatch(source, /judgeFloor\(/);
});

// ---- 6d.F16 to F23: the kernel's own answer -------------------------------------------------------------------------

// The seam of the one function that reads a child and judges it. Each member left out is the real one.
type ChildIo = {
  status(pid: number): Status | undefined;
  uidMap(pid: number): readonly IdRange[] | undefined;
  nsLink(pid: number): void;
  startTime(pid: number): bigint | undefined;
  readFloorHost(): FloorHost | Refusal;
};
type JudgeChild = (
  f: { pid: number; startTime: bigint },
  role: string,
  io?: Partial<ChildIo>,
) => Refusal | undefined;

async function childJudge(): Promise<JudgeChild> {
  const { judgeFloorChild } = (await loadOperator()) as unknown as { judgeFloorChild: JudgeChild };
  assert.equal(typeof judgeFloorChild, "function", "operator.ts exports judgeFloorChild");
  return judgeFloorChild;
}

// Above the kernel's highest pid_max (4194304), so the state read finds no process of the machine.
const CHILD = { pid: 4194305, startTime: 77n };
const NS_MNT = "/proc/4194305/ns/mnt";
const HOST_UID = [1000, 1000, 1000, 1000] as const;

const errno = (code: string) => (): never => {
  throw Object.assign(new Error(code), { code });
};

async function judged(
  o: {
    nsLink?: () => void;
    startTime?: () => bigint | undefined;
    status?: Partial<Status>;
    host?: Partial<Privileges>;
  } = {},
): Promise<{ refusal: Refusal | undefined; reads: string[] }> {
  const real = parseStatus(readFileSync("/proc/self/status", "utf8")) as Status;
  const reads: string[] = [];
  const note = <T>(what: string, pid: number, value: () => T): T => {
    reads.push(what + " " + String(pid));
    return value();
  };
  const refusal = (await childJudge())(CHILD, "control", {
    status: (pid) =>
      note("status", pid, () => ({
        ...real,
        uid: HOST_UID as unknown as Status["uid"],
        capPrm: 0n,
        noNewPrivs: 0 as const,
        ...o.status,
      })),
    uidMap: (pid) => note("uid_map", pid, () => FULL),
    nsLink: (pid) => note("ns/mnt", pid, o.nsLink ?? (() => {})),
    startTime: (pid) => note("start time", pid, o.startTime ?? (() => CHILD.startTime)),
    readFloorHost: () => ({ own: of(o.host), skips: [] }),
  });
  return { refusal, reads };
}

const unreadableLink = (r: Refusal | undefined, code: string, what: string): void => {
  const v = r?.values as Record<string, unknown> | undefined;
  assert.deepEqual(
    [r?.code, v?.["path"], v?.["errno"]],
    ["host-file-unreadable", NS_MNT, code],
    what + ": " + show(r),
  );
};
const lost = (r: Refusal | undefined, what: string): void =>
  assert.deepEqual(said(r), LOST[0], what + ": " + show(r));

test("6d.F16 pure: a link the host may read passes, and the start time is read last", async () => {
  const p = await judged();
  assert.equal(p.refusal, undefined, show(p.refusal));
  assert.deepEqual(p.reads.slice(0, -1).toSorted(), [
    "ns/mnt 4194305",
    "status 4194305",
    "uid_map 4194305",
  ]);
  assert.equal(p.reads.at(-1), "start time 4194305", show(p.reads));
});

test("6d.F17 pure: a link the kernel refuses the host, by EACCES or EPERM, is launcher-floor", async () => {
  for (const code of ["EACCES", "EPERM"]) {
    const p = await judged({ nsLink: errno(code) });
    assert.ok(p.reads.includes("ns/mnt 4194305"), "the link was read");
    assert.deepEqual(said(p.refusal), floorRefusal("host-read", code, "allowed"), show(p.refusal));
  }
});

test("6d.F18 pure: ENOENT or ESRCH with the child gone is proof-canary-lost", async () => {
  for (const code of ["ENOENT", "ESRCH"]) {
    for (const [what, startTime] of [
      ["no start time", () => undefined],
      ["the stat is gone", errno("ENOENT")],
    ] as const) {
      lost((await judged({ nsLink: errno(code), startTime })).refusal, code + ", " + what);
    }
  }
});

test("6d.F19 pure: any other failure of the link's read, ENOENT for a child still there included, is host-file-unreadable", async () => {
  for (const code of ["ENOENT", "ESRCH", "EIO"]) {
    unreadableLink((await judged({ nsLink: errno(code) })).refusal, code, code);
  }
});

test("6d.F20 pure: a changed start time is proof-canary-lost, whether the link was read or refused", async () => {
  const startTime = () => CHILD.startTime + 1n;
  lost((await judged({ startTime })).refusal, "the link was read");
  // Another process has the pid: its refusal to the host says nothing about the child.
  lost((await judged({ startTime, nsLink: errno("EACCES") })).refusal, "the link was refused");
});

test("6d.F21 pure: the three rules are judged first, and their Cause wins when both refuse", async () => {
  const nsLink = errno("EACCES");
  for (const [o, want] of [
    [
      { status: { uid: [0, 0, 0, 0] as unknown as Status["uid"] } },
      floorRefusal("uid", "0,0,0,0", "1000,1000,1000,1000"),
    ],
    [{ host: { noNewPrivs: 1 as const } }, floorRefusal("no-new-privs", "0", "1")],
    [{ status: { capPrm: BIT } }, floorRefusal("cap-prm", "0000000000000400", "0000000000000000")],
  ] as const) {
    assert.deepEqual(said((await judged({ ...o, nsLink })).refusal), want);
  }
});

test(
  "6d.F22 B2, no child: the real read is of the child's ns/mnt link, and its errno is the answer",
  UNGATED,
  async () => {
    const judge = await childJudge();
    const stat = readFileSync("/proc/self/stat", "utf8");
    const self = { pid: process.pid, startTime: parseStat(stat)?.startTime as bigint };
    const link = "/proc/" + String(process.pid) + "/ns/mnt";
    const real = fs.readlinkSync;
    let deny = false;
    let read = 0;
    fs.readlinkSync = ((path: fs.PathLike, o?: fs.EncodingOption) => {
      if (path !== link) return real(path, o);
      read++;
      return deny ? errno("EACCES")() : real(path, o);
    }) as typeof fs.readlinkSync;
    syncBuiltinESMExports();
    try {
      assert.equal(judge(self, "control"), undefined);
      assert.equal(read, 1, "the link's read was intercepted");
      deny = true;
      assert.deepEqual(
        said(judge(self, "control")),
        floorRefusal("host-read", "EACCES", "allowed"),
      );
      assert.equal(read, 2);
    } finally {
      fs.readlinkSync = real;
      syncBuiltinESMExports();
    }
  },
);

test(
  "6d.F23 B2, 1 child: the proof judges the canary's link, before step 4's reads",
  UNGATED,
  async () => {
    const pids: number[] = [];
    const p = await proven({
      nsLink: (pid) => {
        pids.push(pid);
        errno("EACCES")();
      },
    });
    assert.deepEqual(pids, [p.pid], "the canary's link was read");
    assert.deepEqual(
      p.refusals.map(said),
      [floorRefusal("host-read", "EACCES", "allowed")],
      show(p.refusals),
    );
    assert.equal(p.stateReads, 0, "refused at the floor");
  },
);

// ---- 6d.F26 to F28: a child that has exited -------------------------------------------------------------------------

// The stat of a process that has exited stays, with the same start time, until its parent reaps it. So the start time
// alone does not show that the child still runs.
test("6d.F26 pure: a child whose state is Z, X or x is proof-canary-lost, however the link's read went", async () => {
  const judge = await childJudge();
  const statPath = "/proc/" + String(CHILD.pid) + "/stat";
  const own = readFileSync("/proc/self/stat", "utf8");
  const fields = own.slice(own.lastIndexOf(")") + 2).split(" ");
  const statIn = (state: string): string => {
    const f = [...fields];
    f[0] = state;
    f[19] = String(CHILD.startTime);
    return String(CHILD.pid) + " (child) " + f.join(" ");
  };
  const status = {
    ...(parseStatus(readFileSync("/proc/self/status", "utf8")) as Status),
    uid: HOST_UID as unknown as Status["uid"],
    capPrm: 0n,
    noNewPrivs: 0 as const,
  };
  const real = fs.readFileSync;
  let state = "S";
  let read = 0;
  fs.readFileSync = ((path: fs.PathOrFileDescriptor, o?: BufferEncoding) => {
    if (path !== statPath) return real(path, o);
    read++;
    return statIn(state);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  // The start time is left to the real read.
  const run = (nsLink: () => void): Refusal | undefined =>
    judge(CHILD, "control", {
      status: () => status,
      uidMap: () => FULL,
      nsLink,
      readFloorHost: () => ({ own: of(), skips: [] }),
    });
  try {
    // A child that runs: the same reads pass, or refuse for the link alone.
    assert.equal(
      run(() => {}),
      undefined,
    );
    unreadableLink(run(errno("ENOENT")), "ENOENT", "a child that runs");
    assert.ok(read >= 2, "the stat's read was intercepted");
    for (state of ["Z", "X", "x"]) {
      for (const [what, nsLink] of [
        ["ENOENT", errno("ENOENT")],
        ["ESRCH", errno("ESRCH")],
        ["EACCES", errno("EACCES")],
        ["the link is read", () => {}],
      ] as const) {
        const before: number = read;
        lost(run(nsLink), "state " + state + ", " + what);
        assert.ok(read > before, "the stat was read");
      }
    }
  } finally {
    fs.readFileSync = real;
    syncBuiltinESMExports();
  }
});

test(
  "6d.F27 B2, 1 child: a child that has exited and is not reaped is proof-canary-lost by the real reads",
  UNGATED,
  async () => {
    const judge = await childJudge();
    const child = cp.spawn("/usr/bin/true", [], { stdio: "ignore" });
    const exited = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", resolve);
    });
    try {
      const pid = child.pid as number;
      const stat = () => parseStat(readFileSync("/proc/" + String(pid) + "/stat", "utf8"));
      // No await until the judgement is over: Node reaps a child only when its event loop turns.
      const pause = new Int32Array(new SharedArrayBuffer(4));
      for (let n = 0; stat()?.state !== "Z"; n++) {
        assert.ok(n < 500, "the child did not exit");
        Atomics.wait(pause, 0, 0, 10);
      }
      const startTime = stat()?.startTime as bigint;
      const refusal = judge({ pid, startTime }, "control");
      assert.equal(stat()?.state, "Z", "not reaped while it was judged");
      lost(refusal, "an exited child");
    } finally {
      await exited;
    }
  },
);

// The pins of 6a.R27 hold the other members of the real reads by their text.
test(
  "6d.F28 B2, no child: the real start time is the one in the process's stat text",
  UNGATED,
  async () => {
    const { REAL_FLOOR_CHILD_IO: real } = await loadOperator();
    const path = "/proc/" + String(process.pid) + "/stat";
    const text = readFileSync(path, "utf8");
    const own = parseStat(text)?.startTime as bigint;
    assert.equal(real.startTime(process.pid), own);
    const readReal = fs.readFileSync;
    let read = 0;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor, o?: BufferEncoding) => {
      if (p !== path) return readReal(p, o);
      read++;
      return text.replace(" " + String(own) + " ", " " + String(own + 1n) + " ");
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    try {
      assert.equal(real.startTime(process.pid), own + 1n);
      assert.equal(read, 1, "the stat's read was intercepted");
    } finally {
      fs.readFileSync = readReal;
      syncBuiltinESMExports();
    }
  },
);

// ---- 6d.F24: a real kernel ------------------------------------------------------------------------------------------

const UNSHARE = "/usr/bin/unshare";
// The whole chain the row needs, three namespaces deep, each with the id map written: AppArmor may allow a bare
// `unshare -U true` and still refuse the map. The middle one also reads the /proc entry of the shell above it, as the
// row's host does: `hidepid=2` on /proc hides that entry from a process in a namespace below.
const MAPPED = `${UNSHARE} -U --map-current-user`;
const CHAIN_PROBE = `${MAPPED} /bin/sh -c '${MAPPED} /usr/bin/true && /usr/bin/cat /proc/"$1"/stat /proc/"$1"/status /proc/"$1"/uid_map >/dev/null' probe "$$"; exit $?`;
const NO_USERNS: false | string =
  LINUX ||
  (cp.spawnSync(UNSHARE, ["-U", "--map-current-user", "/bin/sh", "-c", CHAIN_PROBE], {
    timeout: 10_000,
  }).status === 0
    ? false
    : "nested `unshare -U --map-current-user`, three deep, or a nested read of the /proc entry above, fails on this host");

// The host of 6d.F24, in a user namespace below the one of the shell whose pid it is given. It starts two idle
// children, one in its own namespace and one in a namespace below, judges all three and ends its own two.
const NESTED_HOST = `
import { spawn } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
const [operator, floor, procfs, above] = process.argv.slice(2);
const { judgeFloorChild, readFloorHost } = await import(operator);
const { judgeFloor, privilegesOf } = await import(floor);
const { parseIdMap, parseStat, parseStatus } = await import(procfs);
const read = (pid, f) => readFileSync("/proc/" + pid + "/" + f, "utf8");
const userNs = (pid) => readlinkSync("/proc/" + pid + "/ns/user");
const privileges = (pid) => privilegesOf(parseStatus(read(pid, "status")), parseIdMap(read(pid, "uid_map")));
const judge = (pid) =>
  judgeFloorChild({ pid: Number(pid), startTime: parseStat(read(pid, "stat")).startTime }, "control") ?? null;
const started = [];
const idle = (file, args) => {
  const c = spawn(file, args, { stdio: "ignore" });
  c.on("error", () => {});
  started.push(c);
  return c;
};
try {
  const own = idle("/usr/bin/sleep", ["30"]);
  const below = idle("/usr/bin/unshare", ["-U", "--map-current-user", "/usr/bin/sleep", "30"]);
  for (let n = 0; read(below.pid, "comm") !== "sleep\\n" || read(own.pid, "comm") !== "sleep\\n"; n++) {
    if (n === 500) throw new Error("the idle children did not start");
    await new Promise((r) => setTimeout(r, 10));
  }
  const host = readFloorHost().own;
  let aboveNs = "denied";
  try {
    aboveNs = userNs(above);
  } catch {}
  process.stdout.write(
    JSON.stringify(
      {
        host,
        above: privileges(above),
        threeRules: judgeFloor(privileges(above), host) ?? null,
        ns: { host: userNs("self"), own: userNs(own.pid), below: userNs(below.pid), above: aboveNs },
        judged: { above: judge(above), own: judge(own.pid), below: judge(below.pid) },
      },
      (k, v) => (typeof v === "bigint" ? String(v) : v),
    ),
  );
} finally {
  for (const c of started) {
    if (c.exitCode === null && c.signalCode === null && c.kill("SIGKILL")) {
      await new Promise((r) => c.once("exit", r));
    }
  }
}
`;

test("6d.F24 B2, 4 processes: a host in a nested user namespace refuses a child from the one above, and accepts its own and one below", {
  skip: NO_USERNS,
  timeout: 30_000,
}, async () => {
  const script = join(scratch, "nested-host.mjs");
  writeFileSync(script, NESTED_HOST);
  const module = (path: string): string => new URL("../src/" + path, import.meta.url).href;
  // The outer shell stays, as the process above; its `exit` keeps it from exec'ing the host in its own place.
  const run = cp.spawn(
    UNSHARE,
    [
      ...["-U", "--map-current-user", "/bin/sh", "-c"],
      `${UNSHARE} -U --map-current-user "$@" "$$"; exit $?`,
      "restact-nested",
      process.execPath,
      script,
      module("node/process/operator.ts"),
      module("process/floor.ts"),
      module("process/procfs.ts"),
    ],
    { stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  let out = "";
  let err = "";
  run.stdout.on("data", (b) => {
    out += String(b);
  });
  run.stderr.on("data", (b) => {
    err += String(b);
  });
  let done = false;
  try {
    const code = await new Promise((resolve, reject) => {
      run.on("error", reject);
      run.on("close", resolve);
      setTimeout(() => reject(new Error("the nested host did not end: " + err)), 20_000).unref();
    });
    done = true;
    assert.equal(code, 0, err);
  } finally {
    // The group is this test's own.
    if (!done && run.pid !== undefined) process.kill(-run.pid, "SIGKILL");
  }
  const got = JSON.parse(out);
  // What makes the row mean something: nothing but the namespace tells the child above from the host.
  assert.deepEqual(got.above, got.host, "equal uids, bits and map");
  assert.equal(got.threeRules, null, "the three rules pass");
  assert.equal(got.ns.above, "denied");
  assert.equal(got.ns.own, got.ns.host);
  assert.notEqual(got.ns.below, got.ns.host);
  assert.deepEqual(
    said(got.judged.above ?? undefined),
    floorRefusal("host-read", "EACCES", "allowed"),
  );
  assert.equal(got.judged.own, null, show(got.judged.own));
  assert.equal(got.judged.below, null, show(got.judged.below));
});

// ---- 6d.F25: a real denial on every host ----------------------------------------------------------------------------

// pid 1 belongs to root, so the kernel refuses its ns/mnt link to any other uid: no namespace is needed.
function noPidOne(): false | string {
  if (LINUX !== false) return LINUX;
  if (process.getuid?.() === 0) return "the test runs as uid 0, which may read pid 1's link";
  try {
    // In a non-root container pid 1 can be the test's own, and its link is then allowed.
    return parseStatus(readFileSync("/proc/1/status", "utf8"))?.uid[0] === process.getuid?.()
      ? "pid 1 runs as the test's own uid"
      : false;
  } catch {
    return "/proc/1/status cannot be read";
  }
}

test("6d.F25 B2, no child: the kernel's own EACCES for pid 1's link is launcher-floor, where the three rules pass", {
  skip: noPidOne(),
  timeout: 30_000,
}, async () => {
  const judge = await childJudge();
  const read = (file: string): string => readFileSync(`/proc/1/${file}`, "utf8");
  // The host is given pid 1's own privileges, so only the link can refuse.
  const own = privileges(read("status"), read("uid_map"));
  let hostReads = 0;
  const refusal = judge(
    { pid: 1, startTime: parseStat(read("stat"))?.startTime as bigint },
    "control",
    {
      readFloorHost: () => {
        hostReads++;
        return { own, skips: [] };
      },
    },
  );
  assert.equal(hostReads, 1, "the host's reading was intercepted");
  assert.deepEqual(said(refusal), floorRefusal("host-read", "EACCES", "allowed"), show(refusal));
});

test(
  "6d.F99 no process's command line holds the id of a child this file started",
  UNGATED,
  async () => {
    assert.ok(ids.size > 0, "the file started children");
    await sleep(100);
    for (const id of ids) assert.deepEqual(holders(id), [], id);
  },
);

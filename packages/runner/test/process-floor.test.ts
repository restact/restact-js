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
// is coupled to the source, as 6a.R27 is: identify judges every canary it finds, with no condition on which one it is.
test("6d.F15 pure: every canary that is identified is judged by the floor, not only the control", () => {
  const source = readFileSync(new URL("../src/node/process/proof.ts", import.meta.url), "utf8");
  assert.match(source, /\n {6}if \(i\.reach === "floor"\) check\(floorOf\(l, f\)\);\n/);
  const body = /\n {2}const floorOf = [\s\S]*?\n {2}};\n/.exec(source)?.[0] ?? "";
  assert.match(body, /return judgeFloor\(privilegesOf\(status, uidMap\), floorHost\(\)\.own\);/);
  // The role is only named in the refusal for a canary that left, and nothing returns early with a pass.
  assert.deepEqual(body.match(/l\.plan[\w.]*|control|return undefined/g), ["l.plan.role"]);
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

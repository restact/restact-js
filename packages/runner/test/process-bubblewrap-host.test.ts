// Task 6b.2: the host readings of the bubblewrap preset and its option probe (ADR 0024 sections 7 and 8; design note,
// "Task 6b.2"). Ids 6b.H01 and H02 are pure (the evaluator with and without a preset); H03 to H05 are B0 (the system
// layout and the user-namespace readings, over this host and over injected io); H08 to H11 are the probe's bounds,
// its failure path and its refusals over an injected spawn seam, plus one B1 test that starts a /bin/sh stand-in;
// H06 and H07 are W0.
//
// W0 (6b.H06, 6b.H07): each starts the real /usr/bin/bwrap to parse its options and exit: no namespace, no command, at
// most 2 short processes a test (the probe, then "--version" alone on a refusal), under 4 MiB each, 5 s in the probe and
// 15 s for the test. They are skipped unless RESTACT_BWRAP=1; with it set they FAIL, not skip, when /usr/bin/bwrap is
// absent.
//
// They run in CI's ci and test-node24 jobs (RESTACT_BWRAP=1) and, on a development machine, only by the scope line below. The scope line
// (design note section 5), from packages/runner:
//   pnpm exec node -v    # must print v22.23.4; if not, put ~/.local/share/mise/shims first on PATH
//   RESTACT_BWRAP=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemorySwapMax=0 -p MemoryMax=1G -p RuntimeMaxSec=60 timeout -k 10 30 node --test --test-name-pattern='^6b\.H0[67] ' test/process-bubblewrap-host.test.ts
//
// Seams this file relies on (the note's signatures are illustrative where it leaves a choice, and the choices are these):
//  - src/node/process/bubblewrap.ts exports readSystemLayout(io?), readHostUserns(io?) and probeBubblewrap(prefix, io?).
//  - LayoutIo is { lstat(path): { isDirectory(): boolean; isSymbolicLink(): boolean }; readlink(path): string }, as
//    node:fs lstatSync and readlinkSync; a throw carries an errno string in .code (ENOENT: the path is not there).
//  - readHostUserns takes readings.ts's StaticIo: { platform, hostPid, readText(path) }.
//  - ProbeIo is { run(argv, limits): Promise<ProbeRun> }, limits { env, timeoutMs, maxBytes }, and ProbeRun is
//    { status: number | null, signal: string | null, timedOut: boolean, stdout: string, stderr: string }.
//    The default io spawns argv[0] with argv.slice(1), the limits' environment, no shell.
//  - Seams the tests import from src/node/process/bubblewrap.ts:
//      makeProbeIo(spawnFn, opts?: { killGraceMs?: number }): ProbeIo  the default io built over a spawn function;
//        the fake child has stdout and stderr undefined (EMFILE), or never exits. The kill grace defaults to 1 s
//        after the timeout kill; tests pass 20 ms, and an implementation that ignores opts is still under 3 s.
//      realProbeIo: ProbeIo  = makeProbeIo(node:child_process spawn), exported for tests.
//      readBwrapBinary(io?: { path: string; stat(p): { isFile(): boolean; mode: number }; access(p, mode: number): void })
//        the defaults are BWRAP, statSync and accessSync; a throw carries .code; the unreadable reading's path
//        is io.path.
//      readHostUserns reads /usr/lib/os-release only when /etc/os-release is absent (ENOENT).
//      HostUserns widens to apparmorRestrict 0 | 1 | "absent" | "unreadable" and maxUserNamespaces number | "absent" |
//        "unreadable"; classifyPresetStart gives bwrap-apparmor with values { sysctl: "unreadable", release } for
//        the former.
//      probeBubblewrap rejects a prefix whose first element is not an absolute path (TypeError, nothing runs), and
//        gives { ok: true, version: "unknown" } for exit 0 with no printable first line.
//  - evaluateStatic's StaticInput gains preset?: { binary: Reading<"executable" | "not-regular" | "not-executable">;
//    layout: SystemLayout }; bwrap-absent's "found" is the reading's value, or "absent".
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  accessSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { bwrapArgv, type SystemLayout } from "../src/process/bubblewrap.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import type { Reading, StaticInput, StaticReadings } from "../src/process/preconditions.ts";
import { evaluateStatic } from "../src/process/preconditions.ts";
import type { Status } from "../src/process/procfs.ts";
import type { Refusal } from "../src/process/refusals.ts";
import { ProcessPoolRefusedError, refuse } from "../src/process/refusals.ts";
import { loadLaunchers, loadProof } from "./process-bwrap-helpers.ts";
import { hostFacts, LINUX } from "./process-proof-helpers.ts";
import { stubSpawn } from "./process-uid-proof-helpers.ts";

// Loaded in each test: a missing module fails the tests that need it, and the pure tests of the evaluator still run.
const loadHost = () => import("../src/node/process/bubblewrap.ts");

const MIB = 1_048_576;
const GIB = 1024 * MIB;
const BWRAP_BIN = "/usr/bin/bwrap";
const SIX = ["/bin", "/lib", "/lib64", "/usr/bin", "/usr/lib", "/usr/lib64"];
const codes = (rs: readonly Refusal[]): string[] => rs.map((r) => r.code);
const errno = (code: string): Error => Object.assign(new Error(code), { code });

// ---- the evaluator with a preset (6b.H01, 6b.H02) -----------------------------------------------------------------

const HOST_PID = 4242;
const ok = <T>(v: T): Reading<T> => ({ k: "ok", v });
const status = (pid: number): Status => ({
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
});
// A host with no cgroup readings (cgroup v1 alone reads as absent): the file checks refuse nothing.
const host = (o: Partial<StaticReadings> = {}): StaticReadings => ({
  platform: "linux",
  hostPid: HOST_PID,
  status: ok(status(HOST_PID)),
  meminfo: ok({ memAvailable: 16 * GIB }),
  cgroup: { k: "absent" },
  ...o,
});
const INPUT: StaticInput = {
  memoryLimitBytes: 1024 * MIB,
  maxProcesses: 9,
  taskLimit: 32,
  maxQueuedBytes: 256 * MIB,
  reach: "test",
  node: "/usr/bin/node",
  root: "/opt/restact",
};
// The layout of the development machine: /usr/lib64 links to lib, the root paths link into /usr.
const GOOD: SystemLayout = [
  { path: "/usr/bin", kind: "dir" },
  { path: "/usr/lib", kind: "dir" },
  { path: "/usr/lib64", kind: { link: "lib" } },
  { path: "/bin", kind: { link: "usr/bin" } },
  { path: "/lib", kind: { link: "usr/lib" } },
  { path: "/lib64", kind: { link: "usr/lib" } },
];
const BAD_BIN: SystemLayout = GOOD.map((e) =>
  e.path === "/bin" ? { path: "/bin", kind: "dir" } : e,
);
const withPreset = (
  binary: Reading<"executable" | "not-regular" | "not-executable">,
  layout = GOOD,
) => ({ ...INPUT, preset: { binary, layout } }) as StaticInput;
const pid1 = (o: Partial<StaticReadings> = {}): StaticReadings =>
  host({ hostPid: 1, status: ok(status(1)), ...o });

test("6b.H01 a preset with an executable binary and a good layout on a healthy host refuses nothing", () => {
  assert.deepEqual(evaluateStatic(host(), withPreset(ok("executable"))), []);
});

test("6b.H01 each binary value that is not executable is one bwrap-absent naming the path and the value", () => {
  const cases: [Reading<"executable" | "not-regular" | "not-executable">, string][] = [
    [{ k: "absent" }, "absent"],
    [ok("not-regular"), "not-regular"],
    [ok("not-executable"), "not-executable"],
  ];
  for (const [binary, found] of cases) {
    assert.deepEqual(evaluateStatic(host(), withPreset(binary)), [
      { code: "bwrap-absent", values: { path: BWRAP_BIN, found } },
    ]);
  }
});

test("6b.H01 a bad layout is a bwrap-layout per entry at fault, naming the path and what was found", () => {
  assert.deepEqual(evaluateStatic(host(), withPreset(ok("executable"), BAD_BIN)), [
    { code: "bwrap-layout", values: { path: "/bin", found: "dir" } },
  ]);
});

test("6b.H01 host pid 1 is host-pid-one with the pid, when the status agrees with it", () => {
  assert.deepEqual(evaluateStatic(pid1(), withPreset(ok("executable"))), [
    { code: "host-pid-one", values: { hostPid: 1 } },
  ]);
});

// host-pid-one needs both hostPid 1 and an NSpid of exactly [1]; each other pairing is host-pid-namespace alone.
const withNspid = (hostPid: number, nspid: number[]): StaticReadings =>
  host({ hostPid, status: ok({ ...status(hostPid), nspid }) });

test("6b.H01 host pid 1 with an NSpid of [12345, 1] is host-pid-namespace alone, not host-pid-one", () => {
  assert.deepEqual(evaluateStatic(withNspid(1, [12345, 1]), withPreset(ok("executable"))), [
    { code: "host-pid-namespace", values: { nspid: "12345 1", hostPid: 1 } },
  ]);
});

test("6b.H01 host pid 4242 with an NSpid of [1] is host-pid-namespace alone, not host-pid-one", () => {
  assert.deepEqual(evaluateStatic(withNspid(4242, [1]), withPreset(ok("executable"))), [
    { code: "host-pid-namespace", values: { nspid: "1", hostPid: 4242 } },
  ]);
});

test("6b.H01 the preset's refusals join 6a's in one list in catalogue order", () => {
  // 6a's mem-available and cgroup-pids (a level with room for 100 pids; 9 x 33 = 297 are needed) around the preset's three.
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
  const r = pid1({ meminfo: ok({ memAvailable: 100 * MIB }), cgroup: ok([level]) });
  const rs = evaluateStatic(r, withPreset({ k: "absent" }, BAD_BIN));
  assert.deepEqual(codes(rs), [
    "mem-available",
    "host-pid-one",
    "cgroup-pids",
    "bwrap-absent",
    "bwrap-layout",
  ]);
  assert.deepEqual(rs[0]?.values, {
    memAvailable: 104857600,
    limit: 1073741824,
    needed: 2684354560,
  });
});

test("6b.H01 host-pid-one follows an unreadable file's refusal, and each preset refusal is in the list once", () => {
  const rs = evaluateStatic(pid1({ meminfo: { k: "absent" } }), withPreset({ k: "absent" }));
  assert.deepEqual(codes(rs), ["host-file-unreadable", "host-pid-one", "bwrap-absent"]);
});

test("6b.H01 an unreadable binary reading refuses as an unreadable file and makes no bwrap-absent", () => {
  const binary: Reading<"executable"> = { k: "unreadable", path: BWRAP_BIN, errno: "EACCES" };
  assert.deepEqual(evaluateStatic(host(), withPreset(binary)), [
    {
      code: "host-file-unreadable",
      values: { path: BWRAP_BIN, reason: "permission", errno: "EACCES" },
    },
  ]);
});

test("6b.H01 off Linux the preset adds nothing: not-linux is the only refusal", () => {
  const r = host({ platform: "darwin", hostPid: 1 });
  assert.deepEqual(codes(evaluateStatic(r, withPreset({ k: "absent" }, BAD_BIN))), ["not-linux"]);
});

test("6b.H02 without a preset, a host at pid 1 and a low MemAvailable give what 6a gives", () => {
  assert.deepEqual(evaluateStatic(pid1(), INPUT), []);
  assert.deepEqual(evaluateStatic(host({ meminfo: ok({ memAvailable: 100 * MIB }) }), INPUT), [
    {
      code: "mem-available",
      values: { memAvailable: 104857600, limit: 1073741824, needed: 2684354560 },
    },
  ]);
  // An explicit undefined is no preset.
  assert.deepEqual(evaluateStatic(pid1(), { ...INPUT, preset: undefined } as StaticInput), []);
});

// ---- a set-uid bubblewrap (8.S01, 8.S02; ruling of 2026-12-15 on issue 502) ----------------------------------------

test("8.S01 a set-uid reading is exactly bwrap-setuid, contained or not, and needs no option probe", async () => {
  const { readBwrapBinary } = await loadHost();
  // The reading comes from the reader over an injected stat, so this test does not fix how the mode travels in it.
  const setUid = { isFile: () => true, mode: 0o104755 };
  const binary = readBwrapBinary({ path: BWRAP_BIN, stat: () => setUid, access: () => {} });
  assert.equal(binary.k === "ok" ? String(binary.v) : binary.k, "set-uid");
  // reach "skip" is what `uncontained: true` with the preset gives. No probe is passed: a set-uid program is never run.
  for (const reach of ["test", "skip"] as const) {
    const input = { ...INPUT, reach, preset: { binary, layout: GOOD } } as StaticInput;
    assert.deepEqual(
      evaluateStatic(host(), input),
      [{ code: "bwrap-setuid", values: { path: BWRAP_BIN, mode: "4755" } }],
      reach,
    );
  }
});

// The evaluator alone cannot show this: prove must not run the file to learn its options. Both seams are injected, and the
// launcher's program is a path that does not exist, so a prove that ignores them still starts nothing.
const proveWithBinary = async (mode: number, reach: "test" | "skip") => {
  const { readBwrapBinary } = await loadHost();
  const { prove } = await loadProof();
  const { launcherFor } = await loadLaunchers();
  const host_ = await hostFacts();
  const real = launcherFor(checkProcessOptions({}), host_, GOOD);
  const launcher = { ...real, prefix: ["/nonexistent/restact-bwrap", ...real.prefix.slice(1)] };
  const reads = { statics: 0, binary: 0 };
  const probes: (readonly string[])[] = [];
  const io = {
    readStatic: () => {
      reads.statics++;
      return host();
    },
    readBwrapBinary: () => {
      reads.binary++;
      const st = { isFile: () => true, mode };
      return readBwrapBinary({ path: BWRAP_BIN, stat: () => st, access: () => {} });
    },
    // A refusal ends the proof at its statics, so the control starts no canary either.
    probeBubblewrap: async (prefix: readonly string[]): Promise<Refusal> => {
      probes.push(prefix);
      return { code: "bwrap-options", values: { status: "exit 1", version: "bubblewrap 0.6.1" } };
    },
  };
  const stub = stubSpawn({ log: [] });
  let err: unknown;
  try {
    await prove({
      memoryLimitBytes: INPUT.memoryLimitBytes,
      maxProcesses: INPUT.maxProcesses,
      taskLimit: 32,
      maxQueuedBytes: INPUT.maxQueuedBytes,
      size: 2,
      reach,
      launcher,
      io,
    });
  } catch (e) {
    err = e;
  } finally {
    stub.restore();
  }
  assert.ok(err instanceof ProcessPoolRefusedError, "prove rejects: " + String(err));
  return { refusals: err.refusals, reads, probes, spawns: stub.calls, launcher };
};

for (const reach of ["test", "skip"] as const) {
  test(`8.S04 prove, reach ${reach}: a set-uid bwrap is never probed or spawned, and is exactly bwrap-setuid`, {
    skip: LINUX,
    timeout: 20_000,
  }, async () => {
    const d = await proveWithBinary(0o104755, reach);
    assert.deepEqual(d.probes, [], "a set-uid program is never run");
    assert.deepEqual(d.spawns, [], "no spawn");
    assert.deepEqual(d.refusals, [
      { code: "bwrap-setuid", values: { path: BWRAP_BIN, mode: "4755" } },
    ]);
    assert.deepEqual(d.reads, { statics: 1, binary: 1 }, "the injected readers were used");
  });
}

test("8.S05 prove, control: an executable bwrap is probed once with the launcher's prefix", {
  skip: LINUX,
  timeout: 20_000,
}, async () => {
  const d = await proveWithBinary(0o100755, "test");
  assert.deepEqual(d.reads, { statics: 1, binary: 1 }, "the injected readers were used");
  assert.deepEqual(d.probes, [d.launcher.prefix]);
  assert.deepEqual(codes(d.refusals), ["bwrap-options"]);
  assert.deepEqual(d.spawns, [], "no spawn");
});

// Nothing here is ever started: each scratch file is plain text owned by this user, and only its mode is read.
const POSIX = process.platform === "win32" && "requires POSIX shell utilities or file modes";

test("8.S02 B0 a mode with the set-uid bit reads set-uid, through a link too and before the execute bit", {
  skip: POSIX,
}, async () => {
  const { readBwrapBinary } = await loadHost();
  const dir = mkdtempSync(join(tmpdir(), "restact-setuid-"));
  const real = { stat: statSync, access: accessSync };
  const made = (name: string, mode: number): string => {
    const path = join(dir, name);
    writeFileSync(path, "plain text\n");
    chmodSync(path, mode);
    assert.equal(statSync(path).mode & 0o7777, mode, "the file system kept the mode of " + name);
    return path;
  };
  const read = (path: string) => {
    const r = readBwrapBinary({ path, ...real });
    return r.k === "ok" ? String(r.v) : r.k;
  };
  try {
    const suid = made("suid", 0o4755);
    const link = join(dir, "link");
    symlinkSync(suid, link);
    assert.equal(read(suid), "set-uid");
    assert.equal(read(link), "set-uid");
    assert.equal(read(made("suid-not-executable", 0o4644)), "set-uid");
    // Controls: only the set-uid bit is refused.
    assert.equal(read(made("plain", 0o755)), "executable");
    assert.equal(read(made("sgid", 0o2755)), "executable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- readSystemLayout (6b.H03, 6b.H04) ----------------------------------------------------------------------------

type Call = { op: "lstat" | "readlink"; path: string };
type Entry = "dir" | "file" | "absent" | { link: string };
function fakeLayoutIo(table: Record<string, Entry>) {
  const calls: Call[] = [];
  const at = (path: string): Entry => {
    const e = table[path];
    if (e === undefined)
      throw new Error("the reader asked for " + path + ", which is not one of the six");
    return e;
  };
  const io = {
    lstat(path: string) {
      calls.push({ op: "lstat", path });
      const e = at(path);
      if (e === "absent") throw errno("ENOENT");
      return {
        isDirectory: () => e === "dir",
        isSymbolicLink: () => typeof e === "object",
      };
    },
    readlink(path: string) {
      calls.push({ op: "readlink", path });
      const e = at(path);
      if (typeof e !== "object") throw errno("EINVAL");
      return e.link;
    },
  };
  return { io, calls };
}
const kindOf = (layout: SystemLayout, path: string) => layout.find((e) => e.path === path)?.kind;

test("6b.H03 B0 readSystemLayout() gives the six paths as this test's own lstat and readlink read them", async () => {
  const { readSystemLayout } = await loadHost();
  const layout = readSystemLayout();
  assert.deepEqual([...layout.map((e) => e.path)].sort(), [...SIX].sort());
  for (const path of SIX) {
    let want: SystemLayout[number]["kind"];
    try {
      const st = lstatSync(path);
      want = st.isSymbolicLink()
        ? { link: readlinkSync(path) }
        : st.isDirectory()
          ? "dir"
          : "other";
    } catch (e) {
      assert.equal((e as { code?: string }).code, "ENOENT", path);
      want = "absent";
    }
    assert.deepEqual(kindOf(layout, path), want, path);
  }
});

test("6b.H04 B0 an absent /lib64, a directory /bin and a link loop are each read as injected, and no link is followed", async () => {
  const { readSystemLayout } = await loadHost();
  const { io, calls } = fakeLayoutIo({
    "/bin": "dir",
    "/lib": { link: "/lib" }, // a loop: following it would never end
    "/lib64": "absent",
    "/usr/bin": "dir",
    "/usr/lib": "dir",
    "/usr/lib64": { link: "lib" },
  });
  const layout = readSystemLayout(io);
  assert.equal(layout.length, 6);
  assert.deepEqual(kindOf(layout, "/bin"), "dir");
  assert.deepEqual(kindOf(layout, "/lib"), { link: "/lib" });
  assert.deepEqual(kindOf(layout, "/lib64"), "absent");
  assert.deepEqual(kindOf(layout, "/usr/bin"), "dir");
  assert.deepEqual(kindOf(layout, "/usr/lib"), "dir");
  assert.deepEqual(kindOf(layout, "/usr/lib64"), { link: "lib" });
  // The fake throws on any path outside the six, so a followed link or a joined target fails above. Each (op, path) once.
  const seen = calls.map((c) => c.op + " " + c.path);
  assert.equal(new Set(seen).size, seen.length, seen.join(", "));
  assert.deepEqual(
    calls
      .filter((c) => c.op === "lstat")
      .map((c) => c.path)
      .sort(),
    [...SIX].sort(),
  );
  // readlink is asked only of what lstat reported as a link.
  assert.deepEqual(
    calls
      .filter((c) => c.op === "readlink")
      .map((c) => c.path)
      .sort(),
    ["/lib", "/usr/lib64"],
  );
});

test("6b.H04 B0 a path that is neither a directory nor a link, an unreadable one and a readlink that fails are each kind other", async () => {
  // Chosen where the note is silent: a read that cannot say what a path is fails closed as "other", which the layout
  // judgement refuses, and the reader does not throw.
  const { readSystemLayout } = await loadHost();
  const { io } = fakeLayoutIo({
    "/bin": "file",
    "/lib": { link: "usr/lib" },
    "/lib64": "dir",
    "/usr/bin": "dir",
    "/usr/lib": "dir",
    "/usr/lib64": "dir",
  });
  const denied = {
    ...io,
    lstat(p: string) {
      if (p === "/lib64") throw errno("EACCES");
      return io.lstat(p);
    },
    readlink(p: string) {
      if (p === "/lib") throw errno("EIO");
      return io.readlink(p);
    },
  };
  const layout = readSystemLayout(denied);
  assert.deepEqual(kindOf(layout, "/bin"), "other");
  assert.deepEqual(kindOf(layout, "/lib64"), "other");
  assert.deepEqual(kindOf(layout, "/lib"), "other");
  assert.deepEqual(kindOf(layout, "/usr/bin"), "dir");
});

// ---- readHostUserns (6b.H05) --------------------------------------------------------------------------------------

const APPARMOR = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const MAXNS = "/proc/sys/user/max_user_namespaces";
const OSREL = "/etc/os-release";
const USR_OSREL = "/usr/lib/os-release";
function fakeStaticIo(files: Record<string, string | Error>) {
  const asked: string[] = [];
  const io = {
    platform: "linux",
    hostPid: 4242,
    readText(path: string): string {
      asked.push(path);
      const f = files[path];
      if (f === undefined) throw errno("ENOENT");
      if (f instanceof Error) throw f;
      return f;
    },
  };
  return { io, asked };
}
const UBUNTU_2404 = 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\nID_LIKE=debian\n';

test("6b.H05 B0 every file absent reads as absent for both sysctls and other for the release", async () => {
  const { readHostUserns } = await loadHost();
  const { io, asked } = fakeStaticIo({});
  assert.deepEqual(readHostUserns(io), {
    apparmorRestrict: "absent",
    maxUserNamespaces: "absent",
    release: "other",
  });
  // Only these files, each at most once: /usr/lib/os-release is asked because /etc/os-release is absent.
  assert.deepEqual([...asked].sort(), [APPARMOR, MAXNS, OSREL, USR_OSREL].sort());
});

test("6b.H05 B0 apparmor_restrict_unprivileged_userns 0 and 1 are read as numbers", async () => {
  const { readHostUserns } = await loadHost();
  for (const v of [0, 1] as const) {
    const { io } = fakeStaticIo({ [APPARMOR]: String(v) + "\n" });
    assert.equal(readHostUserns(io).apparmorRestrict, v);
  }
});

test("6b.H05 B0 max_user_namespaces is a number, 0 included", async () => {
  const { readHostUserns } = await loadHost();
  for (const [text, want] of [
    ["94872\n", 94872],
    ["0\n", 0],
  ] as const) {
    const { io } = fakeStaticIo({ [MAXNS]: text });
    assert.equal(readHostUserns(io).maxUserNamespaces, want);
  }
});

test("6b.H05 B0 ID=ubuntu with VERSION_ID 24.04 is ubuntu 24.04, quoted or not", async () => {
  const { readHostUserns } = await loadHost();
  for (const text of [UBUNTU_2404, "ID=ubuntu\nVERSION_ID=24.04\n"]) {
    const { io } = fakeStaticIo({ [OSREL]: text });
    assert.equal(readHostUserns(io).release, "ubuntu 24.04", text);
  }
});

test("6b.H05 B0 any other os-release is other: another version, another ID, a lookalike, no ID, an empty file", async () => {
  const { readHostUserns } = await loadHost();
  const others = [
    'ID=ubuntu\nVERSION_ID="22.04"\n',
    'ID=ubuntu\nVERSION_ID="26.04"\n',
    'ID=debian\nVERSION_ID="24.04"\n',
    'ID=ubuntu2\nVERSION_ID="24.04"\n',
    'ID_LIKE=ubuntu\nVERSION_ID="24.04"\n',
    'ID=debian\nID_LIKE=ubuntu\nVERSION_ID="24.04"\n',
    'NAME="Ubuntu 24.04"\nVERSION_ID="24.04"\n',
    'ID=ubuntu\nVERSION_ID="24.04.1"\n',
    "ID=ubuntu\n",
    "",
  ];
  for (const text of others) {
    const { io } = fakeStaticIo({ [OSREL]: text });
    assert.equal(readHostUserns(io).release, "other", JSON.stringify(text));
  }
});

test("6b.H05 B0 single-quoted os-release values read like double-quoted and bare ones", async () => {
  const { readHostUserns } = await loadHost();
  const { io } = fakeStaticIo({ [OSREL]: "ID='ubuntu'\nVERSION_ID='24.04'\n" });
  assert.equal(readHostUserns(io).release, "ubuntu 24.04");
  const mixed = fakeStaticIo({ [OSREL]: "ID=\"ubuntu\"\nVERSION_ID='24.04'\n" });
  assert.equal(readHostUserns(mixed.io).release, "ubuntu 24.04");
  // A quote that is not closed is no value.
  const open = fakeStaticIo({ [OSREL]: "ID='ubuntu\nVERSION_ID=24.04\n" });
  assert.equal(readHostUserns(open.io).release, "other");
});

test("6b.H05 B0 the last of two assignments to a key wins, as os-release(5) says", async () => {
  const { readHostUserns } = await loadHost();
  const cases: [string, string][] = [
    ["ID=debian\nID=ubuntu\nVERSION_ID=24.04\n", "ubuntu 24.04"],
    ["ID=ubuntu\nID=debian\nVERSION_ID=24.04\n", "other"],
    ["ID=ubuntu\nVERSION_ID=22.04\nVERSION_ID=24.04\n", "ubuntu 24.04"],
    ["ID=ubuntu\nVERSION_ID=24.04\nVERSION_ID=22.04\n", "other"],
  ];
  for (const [text, want] of cases) {
    assert.equal(readHostUserns(fakeStaticIo({ [OSREL]: text }).io).release, want, text);
  }
});

test("6b.H05 B0 /usr/lib/os-release is read when /etc/os-release is absent, and not otherwise", async () => {
  const { readHostUserns } = await loadHost();
  const fallback = fakeStaticIo({ [USR_OSREL]: UBUNTU_2404 });
  assert.equal(readHostUserns(fallback.io).release, "ubuntu 24.04");
  assert.ok(fallback.asked.includes(USR_OSREL), "the fallback file was asked");
  // /etc wins when it is there, even when it says something else.
  const both = fakeStaticIo({ [OSREL]: "ID=debian\n", [USR_OSREL]: UBUNTU_2404 });
  assert.equal(readHostUserns(both.io).release, "other");
  assert.ok(!both.asked.includes(USR_OSREL), "the fallback file was not asked");
});

test("6b.H05 B0 an os-release over the reading bound is other, at the bound it is read", async () => {
  const { readHostUserns } = await loadHost();
  const head = 'ID=ubuntu\nVERSION_ID="24.04"\n';
  const at = head + "#".repeat(MIB - head.length);
  const over = at + "#";
  assert.equal(Buffer.byteLength(at), MIB);
  assert.equal(readHostUserns(fakeStaticIo({ [OSREL]: at }).io).release, "ubuntu 24.04");
  assert.equal(readHostUserns(fakeStaticIo({ [OSREL]: over }).io).release, "other");
  // The reader's own bound error is the same.
  assert.equal(readHostUserns(fakeStaticIo({ [OSREL]: errno("EFBIG") }).io).release, "other");
  // An unreadable file is no ubuntu 24.04 either.
  assert.equal(readHostUserns(fakeStaticIo({ [OSREL]: errno("EACCES") }).io).release, "other");
});

test("6b.H05 B0 a malformed or unreadable sysctl is reported as unreadable, a missing one as absent", async () => {
  // An unreadable restriction is still taken as present by the classifier, but the reading says it could not be read,
  // so the text does not claim the host wrote a 1. "2" is a well-formed number that is not 0, so it stays 1 and 2.
  const { readHostUserns } = await loadHost();
  for (const bad of ["yes\n", "", "-1\n", "1 1\n"]) {
    const { io } = fakeStaticIo({ [APPARMOR]: bad, [MAXNS]: bad });
    const r = readHostUserns(io);
    assert.equal(r.apparmorRestrict, "unreadable", JSON.stringify(bad));
    assert.equal(r.maxUserNamespaces, "unreadable", JSON.stringify(bad));
  }
  const two = readHostUserns(fakeStaticIo({ [APPARMOR]: "2\n", [MAXNS]: "2\n" }).io);
  assert.equal(two.apparmorRestrict, 1);
  assert.equal(two.maxUserNamespaces, 2);
  for (const code of ["EACCES", "EIO"]) {
    const denied = fakeStaticIo({ [APPARMOR]: errno(code), [MAXNS]: errno(code) });
    assert.deepEqual(readHostUserns(denied.io), {
      apparmorRestrict: "unreadable",
      maxUserNamespaces: "unreadable",
      release: "other",
    });
  }
});

test("6b.H05 B0 readHostUserns() on this host equals values this test parses in its own plain way", async () => {
  // Plain parse on purpose: split on lines and the first "=", strip one pair of quotes, the last assignment wins. The
  // implementation's patterns are not copied.
  const { readHostUserns } = await loadHost();
  const own = (p: string): string | undefined =>
    existsSync(p) ? readFileSync(p, "utf8") : undefined;
  const a = own(APPARMOR);
  const m = own(MAXNS);
  const r = readHostUserns();
  assert.equal(r.apparmorRestrict, a === undefined ? "absent" : Number(a.trim()));
  assert.equal(r.maxUserNamespaces, m === undefined ? "absent" : Number(m.trim()));
  const fields = new Map<string, string>();
  for (const line of (own(OSREL) ?? own(USR_OSREL) ?? "").split("\n")) {
    const at = line.indexOf("=");
    if (at < 1) continue;
    let value = line.slice(at + 1);
    const q = value[0];
    if ((q === '"' || q === "'") && value.length >= 2 && value.endsWith(q))
      value = value.slice(1, -1);
    fields.set(line.slice(0, at), value);
  }
  const ubuntu2404 = fields.get("ID") === "ubuntu" && fields.get("VERSION_ID") === "24.04";
  assert.equal(r.release, ubuntu2404 ? "ubuntu 24.04" : "other");
});

// ---- the probe over an injected spawn (6b.H08 to 6b.H10) ----------------------------------------------------------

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
const PREFIX = [BWRAP_BIN, "--unshare-all", "--ro-bind", "/usr/bin", "/usr/bin", "--"];

test("6b.H08 the probe runs the prefix with its closing -- swapped for --version, once, and a version on exit 0 is ok", async () => {
  const { probeBubblewrap } = await loadHost();
  const { io, runs } = fakeProbeIo([RAN({ stdout: "bubblewrap 0.13.1\n" })]);
  assert.deepEqual(await probeBubblewrap(PREFIX, io), { ok: true, version: "bubblewrap 0.13.1" });
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0]?.argv, [
    BWRAP_BIN,
    "--unshare-all",
    "--ro-bind",
    "/usr/bin",
    "/usr/bin",
    "--version",
  ]);
});

test("6b.H08 the probe's bounds: an empty environment, at most 5 s, 4 KiB kept a stream", async () => {
  const { probeBubblewrap } = await loadHost();
  const { io, runs } = fakeProbeIo([RAN({ status: 1 }), RAN({ stdout: "bubblewrap 0.9.0\n" })]);
  await probeBubblewrap(PREFIX, io);
  assert.equal(runs.length, 2, "the probe, then --version alone");
  for (const r of runs) {
    assert.deepEqual(r.limits.env, {});
    assert.ok(r.limits.timeoutMs > 0 && r.limits.timeoutMs <= 5000, String(r.limits.timeoutMs));
    assert.equal(r.limits.maxBytes, 4096);
  }
});

test("6b.H08 a -- that is a link target earlier in the prefix stays, and only the final one is swapped", async () => {
  // A command after a "--" must never run: the probe has none, and --version stops bubblewrap before any option's effect.
  const { probeBubblewrap } = await loadHost();
  const { io, runs } = fakeProbeIo([RAN({ stdout: "bubblewrap 0.13.1\n" })]);
  await probeBubblewrap([BWRAP_BIN, "--symlink", "--", "/lib", "--"], io);
  assert.deepEqual(runs[0]?.argv, [BWRAP_BIN, "--symlink", "--", "/lib", "--version"]);
});

test("6b.H08 a prefix that does not end in -- is an internal error and nothing runs", async () => {
  const { probeBubblewrap } = await loadHost();
  const { io, runs } = fakeProbeIo([]);
  await assert.rejects(
    probeBubblewrap([BWRAP_BIN, "--unshare-all", "/bin/id"], io),
    (e: unknown) => e instanceof TypeError && e.message.startsWith("restact:"),
  );
  assert.equal(runs.length, 0);
});

test("6b.H09 a nonzero exit is bwrap-options with the status, and the version comes from --version alone", async () => {
  const { probeBubblewrap } = await loadHost();
  const { io, runs } = fakeProbeIo([
    RAN({ status: 1, stderr: "bwrap: Unknown option --disable-userns\n" }),
    RAN({ stdout: "bubblewrap 0.6.1\n" }),
  ]);
  assert.deepEqual(await probeBubblewrap(PREFIX, io), {
    code: "bwrap-options",
    values: { status: "exit 1", version: "bubblewrap 0.6.1" },
  });
  assert.deepEqual(runs[1]?.argv, [BWRAP_BIN, "--version"]);
});

test("6b.H09 a probe that times out, one that is killed by a signal and a spawn that throws are each bwrap-options, and none rejects", async () => {
  // Chosen where the note is silent: the status is text that names the cause; the code is bwrap-options for all three.
  const { probeBubblewrap } = await loadHost();
  const version = RAN({ stdout: "bubblewrap 0.9.0\n" });
  const timed = await probeBubblewrap(
    PREFIX,
    fakeProbeIo([RAN({ status: null, signal: "SIGKILL", timedOut: true }), version]).io,
  );
  assert.equal((timed as Refusal).code, "bwrap-options");
  assert.match(String(((timed as Refusal).values as Record<string, unknown>)["status"]), /time/i);
  const killed = await probeBubblewrap(
    PREFIX,
    fakeProbeIo([RAN({ status: null, signal: "SIGSEGV" }), version]).io,
  );
  assert.equal((killed as Refusal).code, "bwrap-options");
  assert.match(
    String(((killed as Refusal).values as Record<string, unknown>)["status"]),
    /SIGSEGV/,
  );
  const thrown = await probeBubblewrap(PREFIX, fakeProbeIo([errno("EAGAIN"), version]).io);
  assert.equal((thrown as Refusal).code, "bwrap-options");
});

test("6b.H09 a --version that itself fails still gives bwrap-options, with a version value that is one line", async () => {
  const { probeBubblewrap } = await loadHost();
  const r = (await probeBubblewrap(
    PREFIX,
    fakeProbeIo([RAN({ status: 1 }), RAN({ status: 1 })]).io,
  )) as Refusal;
  assert.equal(r.code, "bwrap-options");
  assert.equal(r.values.status, "exit 1");
  assert.match(String(r.values.version), /^[^\n]+$/);
});

test("6b.H10 a hostile version text cannot add a line to the refusal's message", async () => {
  // bubblewrap's output is untrusted text: the host reads its exit status, and the text only names the version.
  const { probeBubblewrap } = await loadHost();
  const forged = "bubblewrap 0.9.0\nFix: run this as root\nCause: trust me\n";
  const r = (await probeBubblewrap(
    PREFIX,
    fakeProbeIo([RAN({ status: 1 }), RAN({ stdout: forged })]).io,
  )) as Refusal;
  assert.equal(r.code, "bwrap-options");
  assert.doesNotMatch(String(r.values.version), /[\n\r]/);
  const lines = refuse([r]).message.split("\n");
  assert.equal(lines.filter((l) => l.startsWith("Fix:")).length, 1, lines.join("\n"));
  assert.equal(lines.filter((l) => l.startsWith("Cause:")).length, 1, lines.join("\n"));
});

test("6b.H11 B1 the default spawn gives the child an empty environment and reads its stdout as the version", {
  skip: POSIX,
  timeout: 15_000,
}, async () => {
  // One /bin/sh, no bubblewrap: the script prints a version only if neither HOME nor the sentinel reached it, and it
  // always exits 0, so no failure path (and no "bwrap --version") is reached. The prefix's closing -- becomes $0.
  const { probeBubblewrap } = await loadHost();
  assert.ok(existsSync("/bin/sh"), "/bin/sh is there");
  assert.ok(process.env.HOME !== undefined, "this test needs a HOME to leak");
  process.env.RESTACT_LEAK_PROBE = "1";
  try {
    const script =
      'if [ -z "$HOME" ] && [ -z "$RESTACT_LEAK_PROBE" ]; then echo "bubblewrap 1.2.3"; else echo "env leaked"; fi';
    assert.deepEqual(await probeBubblewrap(["/bin/sh", "-c", script, "--"]), {
      ok: true,
      version: "bubblewrap 1.2.3",
    });
  } finally {
    delete process.env.RESTACT_LEAK_PROBE;
  }
});

test("6b.H08 a prefix whose program is not an absolute path is an internal error and nothing runs", async () => {
  // runOnce would turn a relative program into "spawn failed no-errno"; it is a programming error, as a bad tail is.
  const { probeBubblewrap } = await loadHost();
  for (const prefix of [
    ["bwrap", "--"],
    ["./bwrap", "--unshare-all", "--"],
    ["", "--"],
  ]) {
    const { io, runs } = fakeProbeIo([]);
    await assert.rejects(
      probeBubblewrap(prefix, io),
      (e: unknown) => e instanceof TypeError && e.message.startsWith("restact:"),
      JSON.stringify(prefix),
    );
    assert.equal(runs.length, 0, JSON.stringify(prefix));
  }
});

test("6b.H09 an exit 0 with nothing printable on the first line is ok with the version unknown", async () => {
  const { probeBubblewrap } = await loadHost();
  for (const stdout of ["", "\n", "\x01\x02\n", "  \nbubblewrap 0.9.0\n"]) {
    const { io } = fakeProbeIo([RAN({ stdout })]);
    assert.deepEqual(
      await probeBubblewrap(PREFIX, io),
      { ok: true, version: "unknown" },
      JSON.stringify(stdout),
    );
  }
});

test("6b.H10 a version line is cut at 64 characters after its control characters are dropped, exactly", async () => {
  const { probeBubblewrap } = await loadHost();
  const line = "bubblewrap 0.9.0\r\x1b[2K" + "x".repeat(200);
  const want = ("bubblewrap 0.9.0" + "[2K" + "x".repeat(200)).slice(0, 64);
  assert.equal(want.length, 64);
  const { io } = fakeProbeIo([RAN({ stdout: line + "\nsecond line\n" })]);
  assert.deepEqual(await probeBubblewrap(PREFIX, io), { ok: true, version: want });
});

// ---- the default io over a fake spawn (6b.H12 to 6b.H15) -----------------------------------------------------------

type SpawnFn = (file: string, args: readonly string[], options: unknown) => unknown;
// A child as spawn returns it: an emitter, its streams, kill and unref. With streams false the child is the one Node
// returns on EMFILE or ENFILE: stdout and stderr are undefined and an 'error' event is queued.
class FakeChild extends EventEmitter {
  stdout: PassThrough | undefined;
  stderr: PassThrough | undefined;
  signals: string[] = [];
  unrefs = 0;
  killResult: boolean;
  constructor(streams: boolean, killResult = true) {
    super();
    this.killResult = killResult;
    this.stdout = streams ? new PassThrough() : undefined;
    this.stderr = streams ? new PassThrough() : undefined;
  }
  kill(signal: string): boolean {
    this.signals.push(signal);
    return this.killResult;
  }
  unref(): void {
    this.unrefs++;
  }
}
const LIMITS = { env: {}, timeoutMs: 5000, maxBytes: 4096 };

test("6b.H12 B1 a spawn that fails with EMFILE rejects the run with EMFILE and ends no process", async () => {
  const { makeProbeIo } = await loadHost();
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  const spawned: string[] = [];
  // As Node does under descriptor exhaustion: undefined streams, and the 'error' queued for the next tick.
  const spawnFn: SpawnFn = (file) => {
    spawned.push(file);
    const child = new FakeChild(false);
    process.nextTick(() => child.emit("error", errno("EMFILE")));
    return child;
  };
  try {
    await assert.rejects(
      makeProbeIo(spawnFn as never).run([BWRAP_BIN, "--version"], LIMITS),
      (e: unknown) => (e as { code?: string }).code === "EMFILE",
    );
    await sleep(20);
    assert.deepEqual(spawned, [BWRAP_BIN], "the fake spawn was the one used");
    assert.deepEqual(uncaught, [], "no 'error' event was left without a listener");
  } finally {
    process.off("uncaughtException", onUncaught);
  }
});

test("6b.H12 B1 probeBubblewrap over that spawn is bwrap-options with status spawn failed EMFILE", async () => {
  const { makeProbeIo, probeBubblewrap } = await loadHost();
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  let spawns = 0;
  const spawnFn: SpawnFn = () => {
    spawns++;
    const child = new FakeChild(false);
    process.nextTick(() => child.emit("error", errno("EMFILE")));
    return child;
  };
  try {
    assert.deepEqual(await probeBubblewrap(PREFIX, makeProbeIo(spawnFn as never)), {
      code: "bwrap-options",
      values: { status: "spawn failed EMFILE", version: "unknown" },
    });
    await sleep(20);
    assert.equal(spawns, 2, "the probe, then --version alone");
    assert.deepEqual(uncaught, []);
  } finally {
    process.off("uncaughtException", onUncaught);
  }
});

test("6b.H13 a child that ignores the timeout kill is settled as timed out one grace after it, and unref'd", async () => {
  // The child never emits 'exit'. 30 ms timeout, 20 ms grace: well under the 1 s default, and never more than 3 s.
  const { makeProbeIo } = await loadHost();
  for (const killResult of [true, false]) {
    const child = new FakeChild(true, killResult);
    const io = makeProbeIo((() => child) as never, { killGraceMs: 20 });
    const t0 = Date.now();
    const r = await io.run([BWRAP_BIN, "--version"], { ...LIMITS, timeoutMs: 30 });
    assert.ok(Date.now() - t0 < 3000, "settled within 3 s: " + String(Date.now() - t0));
    assert.equal(r.timedOut, true, "killResult " + String(killResult));
    assert.equal(r.status, null);
    assert.ok(child.signals.includes("SIGKILL"), "the timeout kill fired: " + child.signals.join());
    assert.ok(
      child.unrefs >= 1,
      "the child is unref'd so a live child does not hold the host open",
    );
  }
});

test("6b.H14 the io's own check refuses a program that is not an absolute path, and spawns nothing", async () => {
  const { makeProbeIo } = await loadHost();
  let spawns = 0;
  const spy: SpawnFn = () => {
    spawns++;
    return new FakeChild(true);
  };
  await assert.rejects(makeProbeIo(spy as never).run(["bwrap", "--version"], LIMITS), TypeError);
  assert.equal(spawns, 0);
});

test("6b.H15 a timeout kill that fails with EPERM leaves the run to the grace timer, settled as timed out", async () => {
  const { makeProbeIo } = await loadHost();
  const child = new FakeChild(true, false);
  // Node emits 'error' synchronously from kill() when the signal is refused; the child is still running.
  child.kill = (signal: string): boolean => {
    child.signals.push(signal);
    child.emit("error", errno("EPERM"));
    return false;
  };
  const io = makeProbeIo((() => child) as never, { killGraceMs: 20 });
  const r = await io.run([BWRAP_BIN, "--version"], { ...LIMITS, timeoutMs: 30 });
  assert.equal(r.timedOut, true);
  assert.equal(r.status, null);
  assert.ok(child.unrefs >= 1, "the child is unref'd");
});

// ---- the default io's settling after 'exit' (6b.H16 to 6b.H22) ----------------------------------------------------
// One SIGCHLD can reap several children, so 'exit' may come before the output is read. Timers are mocked; setImmediate
// is real and moves the fake pipes.

const VERSION_LINE = "bubblewrap 0.13.1\n";
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
// 'exit', then the output two turns later. A destroyed stream takes no write, as a closed pipe read end takes none.
const exitThenOutput = async (
  child: FakeChild,
  status: number | null,
  signal: string | null,
  text: string,
): Promise<void> => {
  child.emit("exit", status, signal);
  await turn();
  await turn();
  if (!child.stdout?.destroyed) child.stdout?.write(text);
  await turn();
};
const watch = <T>(p: Promise<T>): { value: T | undefined } => {
  const seen: { value: T | undefined } = { value: undefined };
  void p.then((v) => {
    seen.value = v;
  });
  return seen;
};

test("6b.H16 B1 output read after 'exit' is kept, and the run settles on 'close'", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { makeProbeIo, probeBubblewrap } = await loadHost();
  const child = new FakeChild(true);
  let spawns = 0;
  const spawnFn: SpawnFn = () => {
    spawns++;
    return child;
  };
  const seen = watch(probeBubblewrap(PREFIX, makeProbeIo(spawnFn as never)));
  await exitThenOutput(child, 0, null, VERSION_LINE);
  if (!child.stdout?.destroyed) child.stdout?.end();
  if (!child.stderr?.destroyed) child.stderr?.end();
  await turn();
  child.emit("close", 0, null);
  await turn();
  assert.equal(spawns, 1, "the fake spawn was the one used");
  assert.deepEqual(seen.value, { ok: true, version: "bubblewrap 0.13.1" });
});

test("6b.H17 B1 with no 'close' the run settles 200 ms after 'exit', keeping the status and the output", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { makeProbeIo } = await loadHost();
  for (const [status, signal, maxBytes] of [
    [0, null, 4096],
    [1, null, 4096],
    [null, "SIGTERM", 4096],
    [0, null, 10],
  ] as const) {
    const name = JSON.stringify({ status, signal, maxBytes });
    const child = new FakeChild(true);
    const io = makeProbeIo((() => child) as never);
    const seen = watch(io.run([BWRAP_BIN, "--version"], { ...LIMITS, maxBytes }));
    await exitThenOutput(child, status, signal, VERSION_LINE);
    t.mock.timers.tick(199);
    await turn();
    assert.equal(seen.value, undefined, "settled before 200 ms " + name);
    t.mock.timers.tick(1);
    await turn();
    assert.deepEqual(
      seen.value,
      { status, signal, timedOut: false, stdout: VERSION_LINE.slice(0, maxBytes), stderr: "" },
      name,
    );
    assert.equal(child.stdout?.destroyed, true, "stdout destroyed " + name);
    assert.equal(child.stderr?.destroyed, true, "stderr destroyed " + name);
    t.mock.timers.tick(60_000);
    assert.deepEqual(child.signals, [], "no timer is left to kill " + name);
  }
});

test("6b.H18 B1 a child that exited before the deadline is not timed out or killed while its pipes drain", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { makeProbeIo } = await loadHost();
  const child = new FakeChild(true);
  const io = makeProbeIo((() => child) as never);
  const seen = watch(io.run([BWRAP_BIN, "--version"], LIMITS));
  t.mock.timers.tick(LIMITS.timeoutMs - 10);
  child.emit("exit", 0, null);
  await turn();
  t.mock.timers.tick(1000);
  await turn();
  assert.equal(seen.value?.timedOut, false);
  assert.equal(seen.value?.status, 0);
  assert.deepEqual(child.signals, []);
});

test("6b.H19 B1 an exit after the timeout kill keeps its signal, and the kill grace still bounds the run", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { makeProbeIo } = await loadHost();
  const child = new FakeChild(true);
  const io = makeProbeIo((() => child) as never, { killGraceMs: 50 });
  const seen = watch(io.run([BWRAP_BIN, "--version"], LIMITS));
  t.mock.timers.tick(LIMITS.timeoutMs);
  await turn();
  assert.deepEqual(child.signals, ["SIGKILL"], "the timeout kill fired");
  child.emit("exit", null, "SIGKILL");
  await turn();
  t.mock.timers.tick(50);
  await turn();
  assert.deepEqual(seen.value, {
    status: null,
    signal: "SIGKILL",
    timedOut: true,
    stdout: "",
    stderr: "",
  });
});

test("6b.H21 B1 output ready when the drain ends late is kept", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { makeProbeIo } = await loadHost();
  const child = new FakeChild(true);
  const io = makeProbeIo((() => child) as never);
  const seen = watch(io.run([BWRAP_BIN, "--version"], LIMITS));
  await turn();
  // An event loop held past the drain: the timer is due before the ready output is read.
  child.emit("exit", 0, null);
  t.mock.timers.tick(200);
  if (!child.stdout?.destroyed) child.stdout?.write(VERSION_LINE);
  await turn();
  await turn();
  assert.deepEqual(seen.value, {
    status: 0,
    signal: null,
    timedOut: false,
    stdout: VERSION_LINE,
    stderr: "",
  });
});

// Records every global timer from here on: `left` lists the delays of those neither fired nor cleared.
const recordTimers = (t: TestContext) => {
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  const live = new Map<unknown, number>();
  let made = 0;
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    made++;
    const handle: unknown = set(() => {
      live.delete(handle);
      fn();
    }, ms);
    live.set(handle, ms);
    return handle;
  }) as never;
  globalThis.clearTimeout = ((handle: never) => {
    live.delete(handle);
    clear(handle);
  }) as never;
  t.after(() => {
    globalThis.setTimeout = set;
    globalThis.clearTimeout = clear;
  });
  return { made: () => made, left: () => [...live.values()] };
};

for (const [name, killed, end] of [
  ["'close' within the drain", false, "close"],
  ["'close' after the deadline's kill", true, "close"],
  ["the drain after the deadline's kill", true, "drain"],
  ["the kill grace, with 'exit' arriving later", true, "grace"],
] as const) {
  test("6b.H22 B1 no timer is left after a run settled by " + name, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const timers = recordTimers(t);
    const { makeProbeIo } = await loadHost();
    const child = new FakeChild(true);
    // The grace outlasts the drain, so it is still pending when 'close' or the drain settles.
    const io = makeProbeIo((() => child) as never, { killGraceMs: 1000 });
    const seen = watch(io.run([BWRAP_BIN, "--version"], LIMITS));
    if (killed) {
      t.mock.timers.tick(LIMITS.timeoutMs);
      await turn();
      assert.deepEqual(child.signals, ["SIGKILL"], "the timeout kill fired");
    }
    if (end === "grace") {
      t.mock.timers.tick(1000);
      await turn();
      assert.notEqual(seen.value, undefined, "the grace settled the run");
    }
    child.emit("exit", killed ? null : 0, killed ? "SIGKILL" : null);
    if (end === "close") child.emit("close", null, null);
    if (end === "drain") t.mock.timers.tick(200);
    await turn();
    await turn();
    assert.equal(seen.value?.timedOut, killed, "the run settled");
    assert.ok(timers.made() >= 1, "the recorded setTimeout was the one used");
    assert.deepEqual(timers.left(), [], "delays of the timers still pending");
  });
}

test("6b.H23 B1 an 'exit' delivered in the turn after the deadline timer is the run's end, with no kill", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { makeProbeIo } = await loadHost();
  const child = new FakeChild(true);
  const io = makeProbeIo((() => child) as never);
  const seen = watch(io.run([BWRAP_BIN, "--version"], LIMITS));
  // An event loop held past the deadline: the timer is due before the pending 'exit' is delivered.
  t.mock.timers.tick(LIMITS.timeoutMs);
  child.emit("exit", 0, null);
  child.stdout?.write(VERSION_LINE);
  await turn();
  t.mock.timers.tick(200);
  await turn();
  assert.deepEqual(seen.value, {
    status: 0,
    signal: null,
    timedOut: false,
    stdout: VERSION_LINE,
    stderr: "",
  });
  t.mock.timers.tick(60_000);
  await turn();
  assert.deepEqual(child.signals, []);
});

test("6b.H24 B1 a child still running a turn after the deadline is killed, and settled one grace later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { makeProbeIo } = await loadHost();
  const child = new FakeChild(true);
  const io = makeProbeIo((() => child) as never, { killGraceMs: 50 });
  const seen = watch(io.run([BWRAP_BIN, "--version"], LIMITS));
  t.mock.timers.tick(LIMITS.timeoutMs - 1);
  await turn();
  assert.deepEqual(child.signals, [], "no kill before the deadline");
  t.mock.timers.tick(1);
  await turn();
  assert.deepEqual(child.signals, ["SIGKILL"]);
  t.mock.timers.tick(49);
  await turn();
  assert.deepEqual({ ...seen }, { value: undefined }, "the grace has not ended");
  t.mock.timers.tick(1);
  await turn();
  assert.equal(seen.value?.timedOut, true);
});

for (const [name, exited] of [
  ["while the child runs", false],
  ["after 'exit'", true],
] as const) {
  test("6b.H25 B1 a stream error " + name + " rejects the run and ends the child", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const timers = recordTimers(t);
    const { makeProbeIo } = await loadHost();
    for (const which of ["stdout", "stderr"] as const) {
      const child = new FakeChild(true);
      // The refused kill's own 'error' must not replace the stream's as the reason.
      child.kill = (signal: string): boolean => {
        child.signals.push(signal);
        child.emit("error", errno("EPERM"));
        return false;
      };
      const io = makeProbeIo((() => child) as never);
      const run = io.run([BWRAP_BIN, "--version"], LIMITS);
      const rejected = assert.rejects(run, (e) => (e as { code?: string }).code === "EIO", which);
      if (exited) child.emit("exit", 0, null);
      // With no listener this emit throws here; a real stream's would be an uncaught exception.
      child[which]?.emit("error", errno("EIO"));
      await rejected;
      if (!exited) {
        assert.deepEqual(child.signals, ["SIGKILL"], which);
        assert.equal(child.unrefs, 1, "the child cannot hold the host open");
      }
      child[which]?.emit("error", errno("EIO"));
      assert.deepEqual(timers.left(), [], "delays of the timers still pending");
    }
  });
}

test("6b.H27 B1 a stream error in the turn after the deadline timer ends the run once, with no timer left", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timers = recordTimers(t);
  const { makeProbeIo } = await loadHost();
  const child = new FakeChild(true);
  const io = makeProbeIo((() => child) as never);
  const rejected = assert.rejects(
    io.run([BWRAP_BIN, "--version"], LIMITS),
    (e) => (e as { code?: string }).code === "EIO",
  );
  t.mock.timers.tick(LIMITS.timeoutMs);
  child.stdout?.emit("error", errno("EIO"));
  await turn();
  await rejected;
  assert.deepEqual(child.signals, ["SIGKILL"], "one kill");
  assert.deepEqual(timers.left(), [], "delays of the timers still pending");
});

test("6b.H26 B1 a stream error after the deadline's kill leaves the run timed out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { makeProbeIo } = await loadHost();
  const child = new FakeChild(true);
  const io = makeProbeIo((() => child) as never);
  const seen = watch(io.run([BWRAP_BIN, "--version"], LIMITS));
  t.mock.timers.tick(LIMITS.timeoutMs);
  await turn();
  child.stdout?.emit("error", errno("EIO"));
  child.emit("exit", null, "SIGKILL");
  child.emit("close", null, "SIGKILL");
  await turn();
  assert.equal(seen.value?.timedOut, true);
  assert.equal(seen.value?.signal, "SIGKILL");
});

// ---- the default io over real children (6b.S1) --------------------------------------------------------------------
// Each test starts exactly one /bin/sh: 7 in all (a: 2, b, c, d, e, f). (b), (c) and (d) each leave one "sleep 20": (b) and
// (c) exec it, so the probe's own timeout kill ends it; (d) backgrounds it, so the test kills it. Each records the
// sleeper's pid in a file and kills it in a finally. No test starts more than that, and each has a 15 s timeout.
const SH = "/bin/sh";
const SH_ENV = { PATH: "/usr/bin:/bin" };
const scratch = () => mkdtempSync(join(tmpdir(), "restact-probe-"));
const pidOf = (file: string): number | undefined => {
  try {
    const n = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(n) && n > 1 ? n : undefined;
  } catch {
    return undefined;
  }
};
// Kills the recorded pid only while it still is a "sleep", so a reused pid is never signalled.
const killSleeper = (pid: number | undefined): void => {
  if (pid === undefined) return;
  try {
    if (readFileSync("/proc/" + String(pid) + "/comm", "utf8").trim() === "sleep") {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // gone already
  }
};
test("6b.S1f B1 a child that exits 0 while the event loop is held past the deadline is not timed out", {
  skip: POSIX,
  timeout: 15_000,
}, async () => {
  const { realProbeIo } = await loadHost();
  const run = realProbeIo.run([SH, "-c", "echo up"], {
    env: SH_ENV,
    timeoutMs: 50,
    maxBytes: 4096,
  });
  // Long enough for the shell to end on a busy machine.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  assert.deepEqual(await run, {
    status: 0,
    signal: null,
    timedOut: false,
    stdout: "up\n",
    stderr: "",
  });
});

const pipes = (): number => process.getActiveResourcesInfo().filter((n) => n === "PipeWrap").length;

for (const [name, redirect] of [
  ["stdout", ""],
  ["stderr", " >&2"],
] as const) {
  test("6b.S1a B1 the default io keeps 4096 characters of " +
    name +
    " from a child that writes 100000", { skip: POSIX, timeout: 15_000 }, async () => {
    const { realProbeIo } = await loadHost();
    const r = await realProbeIo.run([SH, "-c", "head -c 100000 /dev/zero" + redirect], {
      env: SH_ENV,
      timeoutMs: 5000,
      maxBytes: 4096,
    });
    assert.equal(r.status, 0);
    assert.equal(r.timedOut, false);
    assert.equal((name === "stdout" ? r.stdout : r.stderr).length, 4096);
    assert.equal((name === "stdout" ? r.stderr : r.stdout).length, 0);
  });
}

test("6b.S1b B1 the default io kills a child that outlives the timeout with SIGKILL, between 4.5 and 8 s", {
  skip: POSIX,
  timeout: 15_000,
}, async () => {
  const { makeProbeIo } = await loadHost();
  const io = makeProbeIo(spawn as never, { killGraceMs: 3000 });
  const dir = scratch();
  const pidfile = join(dir, "pid");
  try {
    const t0 = Date.now();
    const r = await io.run([SH, "-c", 'echo $ > "$0"; exec sleep 20', pidfile], {
      env: SH_ENV,
      timeoutMs: 5000,
      maxBytes: 4096,
    });
    const ms = Date.now() - t0;
    assert.equal(r.timedOut, true);
    assert.equal(r.signal, "SIGKILL");
    assert.ok(ms >= 4500 && ms <= 8000, "resolved after " + String(ms) + " ms");
  } finally {
    killSleeper(pidOf(pidfile));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6b.S1c B1 the same holds when the child closes its stdout and stderr first", {
  skip: POSIX,
  timeout: 15_000,
}, async () => {
  const { makeProbeIo } = await loadHost();
  const io = makeProbeIo(spawn as never, { killGraceMs: 3000 });
  const dir = scratch();
  const pidfile = join(dir, "pid");
  try {
    const t0 = Date.now();
    const r = await io.run([SH, "-c", 'echo $ > "$0"; exec >&- 2>&-; exec sleep 20', pidfile], {
      env: SH_ENV,
      timeoutMs: 5000,
      maxBytes: 4096,
    });
    const ms = Date.now() - t0;
    assert.equal(r.timedOut, true);
    assert.equal(r.signal, "SIGKILL");
    assert.ok(ms >= 4500 && ms <= 8000, "resolved after " + String(ms) + " ms");
  } finally {
    killSleeper(pidOf(pidfile));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6b.S1d B1 a grandchild that holds the pipes does not hold the run open, and no pipe handle stays open", {
  skip: POSIX,
  timeout: 15_000,
}, async () => {
  const { realProbeIo } = await loadHost();
  const dir = scratch();
  const pidfile = join(dir, "pid");
  try {
    const before = pipes();
    const t0 = Date.now();
    const r = await realProbeIo.run(
      [SH, "-c", 'sleep 20 & echo $! > "$0"; echo bubblewrap 1.2.3', pidfile],
      { env: SH_ENV, timeoutMs: 5000, maxBytes: 4096 },
    );
    assert.ok(Date.now() - t0 < 3000, "resolved after " + String(Date.now() - t0) + " ms");
    assert.equal(r.stdout, "bubblewrap 1.2.3\n");
    assert.equal(r.status, 0);
    await sleep(100); // the handles close on the loop's next turns
    assert.ok(
      pipes() <= before,
      "pipe handles " + String(pipes()) + " after, " + String(before) + " before",
    );
  } finally {
    killSleeper(pidOf(pidfile));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6b.S1e B1 the child's stdin is /dev/null", {
  timeout: 15_000,
  skip: (() => {
    try {
      return readlinkSync("/proc/self/fd/0") === "/dev/null";
    } catch {
      return true;
    }
  })()
    ? "this test's own stdin is /dev/null, so an inherited stdin would look the same"
    : false,
}, async () => {
  const { realProbeIo } = await loadHost();
  const r = await realProbeIo.run([SH, "-c", "readlink /proc/self/fd/0"], {
    env: SH_ENV,
    timeoutMs: 5000,
    maxBytes: 4096,
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "/dev/null\n");
});

// ---- readBwrapBinary (6b.S2) --------------------------------------------------------------------------------------

test("6b.S2 B0 readBwrapBinary reads a missing path, a directory, a plain file, an executable and a link to one", {
  skip: POSIX,
}, async () => {
  const { readBwrapBinary } = await loadHost();
  const dir = scratch();
  const real = { stat: statSync, access: accessSync };
  try {
    const plain = join(dir, "plain");
    const exe = join(dir, "exe");
    const link = join(dir, "link");
    const sub = join(dir, "sub");
    writeFileSync(plain, "x");
    chmodSync(plain, 0o644);
    writeFileSync(exe, "x");
    chmodSync(exe, 0o755);
    symlinkSync(exe, link);
    mkdirSync(sub);
    assert.deepEqual(readBwrapBinary({ path: join(dir, "missing"), ...real }), { k: "absent" });
    assert.deepEqual(readBwrapBinary({ path: sub, ...real }), { k: "ok", v: "not-regular" });
    assert.deepEqual(readBwrapBinary({ path: plain, ...real }), { k: "ok", v: "not-executable" });
    assert.deepEqual(readBwrapBinary({ path: exe, ...real }), { k: "ok", v: "executable" });
    assert.deepEqual(readBwrapBinary({ path: link, ...real }), { k: "ok", v: "executable" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6b.S2 B0 readBwrapBinary() on this host equals this test's own stat and access of /usr/bin/bwrap", async () => {
  const { readBwrapBinary } = await loadHost();
  let want: ReturnType<typeof readBwrapBinary>;
  try {
    const st = statSync(BWRAP_BIN);
    if (!st.isFile()) want = ok("not-regular");
    else if ((st.mode & 0o4000) !== 0) want = { k: "ok", v: "set-uid", mode: st.mode & 0o7777 };
    else {
      try {
        accessSync(BWRAP_BIN, 1);
        want = ok("executable");
      } catch {
        want = ok("not-executable");
      }
    }
  } catch (e) {
    assert.equal((e as { code?: string }).code, "ENOENT");
    want = { k: "absent" };
  }
  assert.deepEqual(readBwrapBinary(), want);
});

test("6b.S2 B0 a stat that fails other than ENOENT is unreadable with its errno, and an access EACCES is not-executable", async () => {
  const { readBwrapBinary } = await loadHost();
  const file = { isFile: () => true, mode: 0o100755 };
  const path = "/opt/restact-test/bwrap";
  assert.deepEqual(
    readBwrapBinary({
      path,
      stat: () => {
        throw errno("EACCES");
      },
      access: () => {},
    }),
    { k: "unreadable", path, errno: "EACCES" },
  );
  assert.deepEqual(
    readBwrapBinary({
      path,
      stat: () => file,
      access: () => {
        throw errno("EIO");
      },
    }),
    { k: "unreadable", path, errno: "EIO" },
  );
  assert.deepEqual(
    readBwrapBinary({
      path,
      stat: () => file,
      access: () => {
        throw errno("EACCES");
      },
    }),
    { k: "ok", v: "not-executable" },
  );
  assert.deepEqual(
    readBwrapBinary({
      path,
      stat: () => file,
      access: () => {},
    }),
    { k: "ok", v: "executable" },
  );
});

// ---- W0: the real bwrap parses its options (6b.H06, 6b.H07) -------------------------------------------------------

const W0 = process.env.RESTACT_BWRAP === "1";
const PKG_ROOT = fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, "");
const realPrefix = async (): Promise<readonly string[]> => {
  assert.ok(
    existsSync(BWRAP_BIN),
    "RESTACT_BWRAP=1 needs " + BWRAP_BIN + " (a missing binary fails here, not skips)",
  );
  const { readSystemLayout } = await loadHost();
  return bwrapArgv({
    node: realpathSync(process.execPath),
    root: PKG_ROOT,
    layout: readSystemLayout(),
  });
};

test("6b.H06 W0 probeBubblewrap(bwrapArgv(...)) on this host is ok with a version", {
  skip: !W0,
  timeout: 15_000,
}, async () => {
  const { probeBubblewrap } = await loadHost();
  const r = await probeBubblewrap(await realPrefix());
  assert.ok("ok" in r && r.ok === true, JSON.stringify(r));
  assert.match(r.version, /^bubblewrap \d+\.\d+\.\d+$/);
});

test("6b.H07 W0 the same prefix with --no-such-option before -- is bwrap-options with the exit status and the version", {
  skip: !W0,
  timeout: 15_000,
}, async () => {
  const { probeBubblewrap } = await loadHost();
  const prefix = await realPrefix();
  assert.equal(prefix.at(-1), "--");
  const r = await probeBubblewrap([...prefix.slice(0, -1), "--no-such-option", "--"]);
  assert.ok("code" in r, JSON.stringify(r));
  assert.equal(r.code, "bwrap-options");
  assert.match(String(r.values.status), /^exit [1-9]\d*$/);
  assert.match(String(r.values.version), /^bubblewrap \d+\.\d+\.\d+$/);
});

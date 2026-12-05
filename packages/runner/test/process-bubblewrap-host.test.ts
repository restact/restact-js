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
// Who may run them: only the maintainer's approved command line, run by the orchestrator, never by a test-engineer or
// an implementer agent. The scope line (design note section 5), from packages/runner:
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
//  - evaluateStatic's StaticInput gains preset?: { binary: Reading<"executable" | "not-regular" | "not-executable">;
//    layout: SystemLayout }; bwrap-absent's "found" is the reading's value, or "absent".
import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bwrapArgv, type SystemLayout } from "../src/process/bubblewrap.ts";
import type { Reading, StaticInput, StaticReadings } from "../src/process/preconditions.ts";
import { evaluateStatic } from "../src/process/preconditions.ts";
import type { Status } from "../src/process/procfs.ts";
import type { Refusal } from "../src/process/refusals.ts";
import { refuse } from "../src/process/refusals.ts";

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
  capPrm: 0n,
  capEff: 0n,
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
  // Only these three files, each at most once.
  assert.deepEqual([...asked].sort(), [APPARMOR, MAXNS, OSREL].sort());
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

test("6b.H05 B0 a malformed or unreadable sysctl fails closed: apparmor reads 1, max_user_namespaces has no invented number", async () => {
  // Chosen where the note is silent. A restriction that cannot be read is taken as present, so the first start that fails is
  // told as bwrap-apparmor; a count that cannot be read is "absent" rather than a number the host never wrote.
  const { readHostUserns } = await loadHost();
  for (const bad of ["2\n", "yes\n", "", "-1\n", "1 1\n"]) {
    const { io } = fakeStaticIo({ [APPARMOR]: bad, [MAXNS]: bad });
    const r = readHostUserns(io);
    assert.equal(r.apparmorRestrict, 1, JSON.stringify(bad));
    assert.equal(
      r.maxUserNamespaces,
      bad === "" || bad === "yes\n" || bad === "-1\n" || bad === "1 1\n" ? "absent" : 2,
      JSON.stringify(bad),
    );
  }
  const denied = fakeStaticIo({ [APPARMOR]: errno("EACCES"), [MAXNS]: errno("EACCES") });
  assert.deepEqual(readHostUserns(denied.io), {
    apparmorRestrict: 1,
    maxUserNamespaces: "absent",
    release: "other",
  });
});

test("6b.H05 B0 readHostUserns() on this host equals this test's own reads of the three files", async () => {
  const { readHostUserns } = await loadHost();
  const own = (p: string): string | undefined =>
    existsSync(p) ? readFileSync(p, "utf8") : undefined;
  const a = own(APPARMOR);
  const m = own(MAXNS);
  const r = readHostUserns();
  assert.equal(r.apparmorRestrict, a === undefined ? "absent" : Number(a.trim()));
  assert.equal(r.maxUserNamespaces, m === undefined ? "absent" : Number(m.trim()));
  const o = own(OSREL) ?? "";
  const ubuntu2404 = /^ID=("?)ubuntu\1$/m.test(o) && /^VERSION_ID=("?)24\.04\1$/m.test(o);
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

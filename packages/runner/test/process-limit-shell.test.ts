// B1 tests of the limit shell alone (ADR 0024 slice 6a, task 6a.5): each test starts /bin/sh with the real limit.sh,
// the reporter fixture as the child, and reads the shell's lines and the reporter's state from stderr.
// The numbers in the test names are the design note's (6a.L09 to 6a.L23).
//
// Bounds, by construction:
//  - One shell at a time, and at most 2 processes alive at once: the shell and one short-lived utility (readlink and cat in the
//    shell, od in the reporter); a bubblewrap run adds bwrap's own one or two, and the absent /dev/null test its wrapper shell. A test spawns at most three times, in
//    sequence, except where a test loops over a short fixed list: nine at most (6c.N13's rows), still one at a time.
//  - No allocation loop. The reporter prints its state and exits.
//  - Every spawn has a 10 s timeout, its own process group, and a finally that sends SIGKILL to that group. The kill
//    goes to a negative pid only after the pid is checked to be above 1.
//  - Nothing is written outside the directory a test makes with mkdtemp under the OS temp directory, removed in
//    after(). The reach attempts open package files to append and close them unwritten: each test builds a small fake
//    package tree there and passes it as the root, so no attempt points at the repository, dist/ or gen/.
//  - No test needs root, a container, a second uid or a changed sysctl; those are todos in process-shell.test.ts.
//    The #608 mount-layout tests and two of 6b.L13 start /usr/bin/bwrap and run only with RESTACT_BWRAP=1 (see below).
//    A test signals only a process it spawned: signal 0 to the test's own pid is the "host".
//
// The scope line for these tests on a development machine, from packages/runner:
//   RESTACT_BWRAP=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemorySwapMax=0 -p MemoryMax=2G -p RuntimeMaxSec=180 timeout -k 10 120 node --test --test-name-pattern='^#608 |^6b\.L13 an? (real|absent) ' test/process-limit-shell.test.ts

import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BWRAP } from "../src/process/bubblewrap.ts";
import { type ShellInput, shellArgs, spawnArgv } from "../src/process/shell.ts";
import { needBwrap, WSKIP } from "./process-bwrap-helpers.ts";
import {
  byPair,
  can,
  expected,
  observed,
  type Pair,
  shellLines,
  status,
  type Tree,
} from "./process-reach-helpers.ts";

const LINUX = process.platform === "linux" ? false : "the limit shell runs on Linux only";
const OPTS = { skip: LINUX, timeout: 30_000 };
const REPORTER = fileURLToPath(new URL("./fixtures/process/reporter.sh", import.meta.url));
const HARD_LIMIT_LAUNCHER = fileURLToPath(
  new URL("./fixtures/process/launchers/hard-data-limit.sh", import.meta.url),
);
const HARD_STACK_LAUNCHER = fileURLToPath(
  new URL("./fixtures/process/launchers/hard-stack-limit.sh", import.meta.url),
);
const UNLIMITED_STACK_LAUNCHER = fileURLToPath(
  new URL("./fixtures/process/launchers/unlimited-stack.sh", import.meta.url),
);
// A launcher can raise the soft stack limit to unlimited only where the hard limit already is.
const HARD_STACK_UNLIMITED =
  process.platform === "linux" &&
  spawnSync("/bin/sh", ["-c", "ulimit -Hs"], { encoding: "utf8" }).stdout.trim() === "unlimited";
const SPEC = JSON.parse(
  readFileSync(new URL("./fixtures/process/reach-spec.json", import.meta.url), "utf8"),
) as { attempts: { id: string; kind: string; flip: string }[] };
const DATA = 939_524_096; // 896 MiB, the least memoryLimitBytes, as the shell sets it
const UID = process.getuid?.() ?? -1;

let scriptText: string | undefined;
// Read per test, so that a missing limit.sh fails the test and not the file.
const script = (): string => {
  scriptText ??= readFileSync(new URL("../src/node/process/limit.sh", import.meta.url), "utf8");
  return scriptText;
};

type Run = {
  // The descriptors above 2 the child inherited from this process, read just before the spawn.
  inherited: number[];
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

const O_CLOEXEC = 0o2000000;

// The descriptors above 2 that a spawned child inherits from this process: open and not close-on-exec. A CI runner
// can pass some down, and the limit shell lists every one of them. A descriptor that is gone by the time its flags are
// read (the directory listing's own) is left out.
function inheritedFds(): number[] {
  const out: number[] = [];
  for (const name of readdirSync("/proc/self/fd")) {
    const n = Number(name);
    if (!Number.isInteger(n) || n <= 2) continue;
    let info: string;
    try {
      info = readFileSync("/proc/self/fdinfo/" + n, "utf8");
    } catch {
      continue;
    }
    const m = /^flags:\s*([0-7]+)$/m.exec(info);
    if (m?.[1] && (Number.parseInt(m[1], 8) & O_CLOEXEC) === 0) out.push(n);
  }
  return out.sort((a, b) => a - b);
}

const fdList = (fds: Iterable<number>): string => [...new Set(fds)].sort((a, b) => a - b).join(",");

function groupKill(pid: number | undefined): void {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

// Starts argv in a process group of its own with an empty environment (or env), the working directory / (or cwd), stdin
// carrying input and then closed, and optionally the descriptors 3 and 5 open on /dev/null.
async function run(
  argv: readonly string[],
  o: {
    input?: Buffer;
    env?: Record<string, string>;
    fds3and5?: boolean;
    fd100?: boolean;
    cwd?: string;
    timeoutMs?: number;
  } = {},
): Promise<Run> {
  const [cmd, ...args] = argv;
  assert.ok(cmd, "an argv");
  const opened: number[] = [];
  let child: ChildProcess | undefined;
  try {
    const stdio: (string | number)[] = ["pipe", "pipe", "pipe"];
    if (o.fds3and5) {
      opened.push(openSync("/dev/null", "r"), openSync("/dev/null", "r"));
      stdio.push(opened[0] as number, "ignore", opened[1] as number);
    }
    if (o.fd100) {
      const fd = openSync("/dev/null", "r");
      opened.push(fd);
      while (stdio.length < 100) stdio.push("ignore");
      stdio.push(fd);
    }
    const inherited = inheritedFds();
    child = spawn(cmd, args, {
      cwd: o.cwd ?? "/",
      env: o.env ?? {},
      detached: true,
      stdio: stdio as ("pipe" | "ignore" | number)[],
    });
    for (const fd of opened.splice(0)) closeSync(fd);
    const c = child;
    return await new Promise<Run>((resolve, reject) => {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let timedOut = false;
      const { stdin, stdout, stderr } = c;
      assert.ok(stdin && stdout && stderr);
      stdout.on("data", (d: Buffer) => out.push(d));
      stderr.on("data", (d: Buffer) => err.push(d));
      stdin.on("error", () => {}); // the shell may exit before it reads
      stdin.end(o.input);
      const timer = setTimeout(() => {
        timedOut = true;
        groupKill(c.pid);
      }, o.timeoutMs ?? 10_000);
      c.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      c.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({
          inherited,
          code,
          signal,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
          timedOut,
        });
      });
    });
  } finally {
    for (const fd of opened) closeSync(fd);
    groupKill(child?.pid);
  }
}

// The shells the unit runs under: /bin/sh always, and each of the others that exists. Skip mode starts under all of
// them; reach mode trusts dash and bash only (the limit-shell tests below).
const SHELLS = [
  { label: "/bin/sh", cmd: ["/bin/sh"] },
  { label: "dash", cmd: ["/usr/bin/dash"] },
  { label: "bash --posix", cmd: ["/usr/bin/bash", "--posix"] },
  { label: "busybox sh", cmd: ["/usr/bin/busybox", "sh"] },
].filter((s) => existsSync(s.cmd[0] as string));

function argvFor(
  sh: readonly string[],
  prefix: readonly string[],
  input: ShellInput,
  child: readonly string[],
): readonly string[] {
  if (sh.length === 1 && sh[0] === "/bin/sh")
    return spawnArgv(prefix, script(), shellArgs(input), child);
  return [...prefix, ...sh, "-c", script(), ...shellArgs(input), ...child];
}

const pidns = (): string => readlinkSync("/proc/self/ns/pid");
const SKIP_ROOT = "/nonexistent-restact-root";
// In skip mode the shell reads no package file, so the root and the files need not exist: a read would show.
const skipInput = (over: Partial<ShellInput> = {}): ShellInput => ({
  mode: "skip",
  dataBytes: DATA,
  hostPid: process.pid,
  hostPidNamespace: pidns(),
  node: SKIP_ROOT + "/node",
  root: SKIP_ROOT,
  packageFiles: [SKIP_ROOT + "/package.json"],
  ...over,
});
const CHILD = ["/bin/sh", REPORTER, "a b", "$HOME", "*"];

function reporterState(stderr: string) {
  const rows = stderr
    .split("\n")
    .filter((l) => l.startsWith("reporter "))
    .map((l) => l.slice("reporter ".length));
  const get = (k: string): string[] =>
    rows.filter((r) => r.startsWith(k + "=")).map((r) => r.slice(k.length + 1));
  const limits = new Map<string, [string, string]>();
  for (const v of get("limit")) {
    const m = /^(Max [A-Za-z ]+?)\s{2,}(\S+)\s+(\S+)/.exec(v);
    if (m?.[1] && m[2] && m[3]) limits.set(m[1], [m[2], m[3]]);
  }
  return {
    any: rows.length > 0,
    cwd: get("cwd")[0],
    args: get("arg"),
    limits,
    fds: get("fd"),
    environ: get("environ_bytes")[0],
    oom: get("oom_score_adj")[0],
    stdin: get("stdin_bytes")[0],
  };
}

// A run that reached the reporter: it exited 0 on its own, wrote nothing to the channel and no shell line.
function assertStarted(r: Run): ReturnType<typeof reporterState> {
  assert.equal(r.timedOut, false, "timed out");
  assert.equal(r.stdout, "", "descriptor 1 is the channel and stays empty");
  assert.deepEqual(shellLines(r.stderr), [], "a clean start has no shell line");
  assert.equal(r.code, 0, r.stderr);
  const s = reporterState(r.stderr);
  assert.ok(s.any, "the reporter ran, so the exec happened: " + r.stderr);
  return s;
}

for (const sh of SHELLS) {
  test(
    "6a.L09 skip mode under " +
      sh.label +
      ": limits, cwd, environment, oom_score_adj and the descriptor list",
    OPTS,
    async (t) => {
      t.diagnostic("ran under " + sh.label);
      // The shell's own environment is not empty, to show that env -i is what empties the child's. It starts in a
      // directory that is not /, so that the reporter's cwd shows the shell's own cd.
      const r = await run(argvFor(sh.cmd, [], skipInput(), CHILD), {
        env: { RESTACT_TEST_MARKER: "1" },
        cwd: scratchDir(),
      });
      const s = assertStarted(r);
      assert.deepEqual(s.limits.get("Max data size"), [String(DATA), String(DATA)]);
      assert.deepEqual(s.limits.get("Max cpu time"), ["300", "300"]);
      assert.deepEqual(s.limits.get("Max core file size"), ["0", "0"]);
      // 8 MiB soft and hard: a thread stack follows this limit and counts in the canary's VmData.
      assert.deepEqual(s.limits.get("Max stack size"), ["8388608", "8388608"]);
      assert.equal(s.cwd, "/");
      assert.equal(s.environ, "0");
      assert.equal(s.oom, "1000");
      assert.equal(s.stdin, "0");
      // The arguments reach the child as given, with no expansion or splitting, and the list comes last.
      assert.deepEqual(s.args, ["a b", "$HOME", "*", "--restact-fds=" + fdList(r.inherited)]);
    },
  );

  test(
    "6a.L10 data unlimited under " + sh.label + " gives data unlimited, soft and hard",
    OPTS,
    async () => {
      const r = await run(argvFor(sh.cmd, [], skipInput({ dataBytes: "unlimited" }), CHILD));
      const s = assertStarted(r);
      assert.deepEqual(s.limits.get("Max data size"), ["unlimited", "unlimited"]);
      assert.deepEqual(s.limits.get("Max cpu time"), ["300", "300"]);
    },
  );

  test(
    "6a.L11 a task limit of 32 under " + sh.label + " gives processes 32, soft and hard",
    OPTS,
    async () => {
      // -u in bash and busybox, the -p fallback in dash. The reporter's later forks may fail under the limit on a busy
      // machine, so only its limit rows are read and its exit status is not.
      const r = await run(argvFor(sh.cmd, [], skipInput({ taskLimit: 32 }), CHILD));
      assert.equal(r.timedOut, false);
      assert.deepEqual(shellLines(r.stderr), [], r.stderr);
      const s = reporterState(r.stderr);
      assert.deepEqual(s.limits.get("Max processes"), ["32", "32"]);
      assert.deepEqual(s.limits.get("Max data size"), [String(DATA), String(DATA)]);
    },
  );
}

test(
  "6a.L09 skip mode: an exported function named cd does not stand in for the shell's cd (it bites where /bin/sh is bash; elsewhere no function is imported and the test passes)",
  OPTS,
  async () => {
    // The function is in the spawned shell's environment only, never in the test process's.
    const r = await run(argvFor(["/bin/sh"], [], skipInput(), CHILD), {
      env: { RESTACT_TEST_MARKER: "1", "BASH_FUNC_cd%%": "() { return 0; }" },
      cwd: scratchDir(),
    });
    const s = assertStarted(r);
    assert.equal(s.cwd, "/", "the shell's own cd ran, so the function was unset");
  },
);

test(
  "6a.L09 skip mode reads no package file and checks nothing: a root that does not exist starts",
  OPTS,
  async () => {
    const r = await run(argvFor(["/bin/sh"], [], skipInput(), CHILD));
    assertStarted(r);
    assert.equal(existsSync(SKIP_ROOT), false, "the test's premise: the root is absent");
  },
);

// The proof's own descriptor. A shell redirects no descriptor above 9 by number (dash), and the listing needs none.
for (const sh of SHELLS) {
  test(
    "6a.L12 under " + sh.label + ": descriptor 100 is listed and still open in the child",
    OPTS,
    async () => {
      const r = await run(argvFor(sh.cmd, [], skipInput(), CHILD), { fd100: true });
      const s = assertStarted(r);
      assert.equal(s.args.at(-1), "--restact-fds=" + fdList([...r.inherited, 100]));
      assert.ok(s.fds.includes("100"), "it stays open: " + s.fds.join(","));
    },
  );
}

test(
  "6a.L12 descriptors 3 and 5, not close-on-exec, are listed and still open in the child",
  OPTS,
  async () => {
    const r = await run(argvFor(["/bin/sh"], [], skipInput(), CHILD), { fds3and5: true });
    const s = assertStarted(r);
    // Descriptors the runner passed down are listed too; a parent descriptor 3 or 5 is replaced by the test's own.
    assert.equal(s.args.at(-1), "--restact-fds=" + fdList([...r.inherited, 3, 5]));
    assert.ok(s.fds.includes("3") && s.fds.includes("5"), "both stay open: " + s.fds.join(","));
  },
);

test(
  "6a.L13 the shell reads no byte of stdin: all 64 bytes the host wrote reach the child",
  OPTS,
  async () => {
    const r = await run(argvFor(["/bin/sh"], [], skipInput(), CHILD), {
      input: Buffer.alloc(64, 0x61),
    });
    assert.equal(assertStarted(r).stdin, "64");
  },
);

test(
  "6a.L14 a launcher whose hard data limit is lower: the shell refuses on shell-ulimit and runs nothing",
  OPTS,
  async () => {
    const r = await run(argvFor(["/bin/sh"], ["/bin/sh", HARD_LIMIT_LAUNCHER], skipInput(), CHILD));
    assert.equal(r.timedOut, false);
    assert.deepEqual(shellLines(r.stderr), [
      "restact-limit/1 refuse shell-ulimit limit=data value=917504",
      "restact-limit/1 end 1",
    ]);
    assert.equal(r.code, 3);
    assert.equal(r.stdout, "");
    assert.equal(reporterState(r.stderr).any, false, "the child never started");
  },
);

// The argv of a skip-mode run under a shell, with the script text of the test's choosing.
function argvWith(
  sh: readonly string[],
  prefix: readonly string[],
  text: string,
  input: ShellInput,
): readonly string[] {
  return [...prefix, ...sh, "-c", text, ...shellArgs(input), ...CHILD];
}

for (const sh of SHELLS) {
  test(
    "6a.L27 a launcher whose hard stack limit is 4 MiB under " +
      sh.label +
      ": the shell refuses on shell-ulimit for the stack and runs nothing",
    OPTS,
    async () => {
      const r = await run(argvFor(sh.cmd, ["/bin/sh", HARD_STACK_LAUNCHER], skipInput(), CHILD));
      assert.equal(r.timedOut, false);
      assert.deepEqual(shellLines(r.stderr), [
        "restact-limit/1 refuse shell-ulimit limit=stack value=8192",
        "restact-limit/1 end 1",
      ]);
      assert.equal(r.code, 3);
      assert.equal(r.stdout, "");
      assert.equal(reporterState(r.stderr).any, false, "the child never started");
    },
  );

  test("6a.L27 a launcher whose stack limit is unlimited under " +
    sh.label +
    ": the child starts with 8388608 soft and hard", {
    ...OPTS,
    skip: LINUX || (HARD_STACK_UNLIMITED ? false : "the host's hard stack limit is not unlimited"),
  }, async () => {
    const r = await run(argvFor(sh.cmd, ["/bin/sh", UNLIMITED_STACK_LAUNCHER], skipInput(), CHILD));
    const s = assertStarted(r);
    assert.deepEqual(s.limits.get("Max stack size"), ["8388608", "8388608"]);
  });

  test(
    "6a.L27 a ulimit -s that reports success and sets nothing under " +
      sh.label +
      ": the read-back refuses shell-limits for the stack, from the stack row and not the data row",
    OPTS,
    async () => {
      // The launcher holds the stack at 4 MiB, so the row the read-back reads is not the 8 MiB wanted and not the data
      // row's value either. The shim makes only -s succeed without setting.
      const shim = 'ulimit() { case "$1" in -s) return 0 ;; *) command ulimit "$@" ;; esac; }';
      const r = await run(
        argvWith(sh.cmd, ["/bin/sh", HARD_STACK_LAUNCHER], shimmed(shim), skipInput()),
      );
      assert.equal(r.timedOut, false);
      assert.deepEqual(shellLines(r.stderr), [
        "restact-limit/1 refuse shell-limits limit=stack want=8388608 soft=4194304 hard=4194304",
        "restact-limit/1 end 1",
      ]);
      assert.equal(r.code, 3, r.stderr);
      assert.equal(reporterState(r.stderr).any, false, "the child never started");
    },
  );

  test(
    "6a.L27 under " + sh.label + " ulimit -s 8192 is the call right after ulimit -c 0",
    OPTS,
    async () => {
      // limit.sh runs every ulimit call with 2>/dev/null, so the shim logs to a file in the test's own directory.
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "restact-shell-ulog-")));
      try {
        const log = join(dir, "calls");
        const shim = 'ulimit() { printf "%s\\n" "$*" >> "' + log + '"; command ulimit "$@"; }';
        const r = await run(argvWith(sh.cmd, [], shimmed(shim), skipInput()));
        assertStarted0(r);
        const calls = readFileSync(log, "utf8")
          .split("\n")
          .filter((l) => l !== "");
        assert.deepEqual(calls, ["-d 917504", "-t 300", "-c 0", "-s 8192", "-f 0"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

// ---- 8.F: a child cannot grow a file (ADR 0024 slice 8, task 2) ------------------------------------------------------

const GROW = fileURLToPath(new URL("./fixtures/process/grow-file.mjs", import.meta.url));
const COMPILE = fileURLToPath(new URL("./fixtures/process/compile.mjs", import.meta.url));
// The default memoryLimitBytes, which a pool's compile runs under.
const COMPILE_DATA = 1024 * 1024 * 1024;
// The test's own, not the pool's 10 s: a 2 MiB compile can take longer on a loaded machine.
const COMPILE_MS = 120_000;

for (const sh of SHELLS) {
  test("8.F01 under " + sh.label + ": the file size row reads 0 and 0", OPTS, async () => {
    const r = await run(argvFor(sh.cmd, [], skipInput(), CHILD));
    assert.deepEqual(assertStarted(r).limits.get("Max file size"), ["0", "0"]);
  });
}

test(
  "8.F01 a child under the limit makes an empty file and gets EFBIG for one byte",
  OPTS,
  async () => {
    // The control: the same program with no limit shell writes its byte, so the directory takes one.
    const free = await run([process.execPath, GROW, scratchDir()]);
    assert.deepEqual(JSON.parse(free.stdout), { open: "made", write: 1, size: 1 }, free.stderr);
    const dir = scratchDir();
    const r = await run(argvFor(["/bin/sh"], [], skipInput(), [process.execPath, GROW, dir]));
    assert.equal(r.timedOut, false, "timed out");
    assert.equal(r.code, 0, `${String(r.signal)}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { open: "made", write: "EFBIG", size: 0 });
    assert.equal(statSync(join(dir, "grown")).size, 0, "the host sees an empty file");
  },
);

test("8.F01 a child under the limit compiles the 2 MiB component", {
  ...OPTS,
  timeout: COMPILE_MS + 60_000,
}, async () => {
  const { buildBigComponent } = await import("./bench/big-component.ts");
  const { bytes } = await buildBigComponent();
  // The reporter first: a compile that passes with no limit set would show nothing.
  const input = skipInput({ dataBytes: COMPILE_DATA });
  const limited = await run(argvFor(["/bin/sh"], [], input, CHILD));
  assert.deepEqual(assertStarted(limited).limits.get("Max file size"), ["0", "0"]);
  const r = await run(argvFor(["/bin/sh"], [], input, [process.execPath, COMPILE]), {
    input: Buffer.from(bytes),
    timeoutMs: COMPILE_MS,
  });
  assert.equal(r.timedOut, false, "timed out");
  assert.equal(r.code, 0, `${String(r.signal)}: ${r.stderr}`);
  const seen = JSON.parse(r.stdout);
  assert.equal(seen.ok, true, r.stdout);
  assert.ok(seen.bytes > 0, "an artifact came out");
});

// The row the test process has, which a child inherits when the shell's ulimit does nothing.
function inheritedFileSize(): [string, string] {
  const m = /^Max file size\s+(\S+)\s+(\S+)/m.exec(readFileSync("/proc/self/limits", "utf8"));
  assert.ok(m?.[1] && m[2], "a file size row");
  return [m[1], m[2]];
}

for (const sh of SHELLS) {
  for (const [what, status, refusal] of [
    [
      "reports success and sets nothing",
      0,
      (soft: string, hard: string) =>
        `shell-limits limit=file-size want=0 soft=${soft} hard=${hard}`,
    ],
    ["fails", 1, () => "shell-ulimit limit=file-size value=0"],
  ] as const) {
    test(
      `8.F02 a ulimit -f that ${what} under ${sh.label}: the shell refuses and runs nothing`,
      OPTS,
      async () => {
        const [soft, hard] = inheritedFileSize();
        assert.notEqual(soft, "0", "the test's premise: the inherited limit is not 0");
        const shim = `ulimit() { case "$1" in -f) return ${status} ;; *) command ulimit "$@" ;; esac; }`;
        const r = await run(argvWith(sh.cmd, [], shimmed(shim), skipInput()));
        assert.equal(r.timedOut, false);
        assert.deepEqual(shellLines(r.stderr), [
          "restact-limit/1 refuse " + refusal(soft, hard),
          "restact-limit/1 end 1",
        ]);
        assert.equal(r.code, 3, r.stderr);
        assert.equal(reporterState(r.stderr).any, false, "the child never started");
      },
    );
  }
}

// A run that reached the reporter, whatever else is on stderr (the shim's lines).
function assertStarted0(r: Run): void {
  assert.equal(r.timedOut, false, "timed out");
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(shellLines(r.stderr), [], "a clean start has no shell line");
  assert.ok(reporterState(r.stderr).any, "the reporter ran: " + r.stderr);
}

// The separator after the one package file is replaced by these words, in the given mode.
const withTail =
  (mode: string, ...words: string[]) =>
  (a: string[]): string[] =>
    a.with(2, mode).toSpliced(13, 1, ...words);
// A row may name its reason: a shell with no targets answers several of these with another usage line.
type Malformed = readonly [
  string,
  (a: string[]) => string[],
  (boolean | readonly string[])?,
  string?,
];
const badTarget = (name: string, ...words: string[]): Malformed => [
  name,
  withTail("reach", "targets", ...words, "--"),
  undefined,
  "bad-target",
];

// Each mutates the arguments of a skip-mode run, indices as in the contract: 1 version, 2 mode, 3 data, 4 tasks,
// 5 host pid, 6 namespace, 7 helper, 8 slot id (6c.N13), 9 node, 10 root, 11 count, 12 the one file, 13 the separator.
const MALFORMED: readonly Malformed[] = [
  ["version 2", (a) => a.with(1, "2")],
  ["mode other", (a) => a.with(2, "other")],
  // The floor is a mode; only its two named suffixes go with it.
  ["mode flooring", (a) => a.with(2, "flooring")],
  ["mode floor+other", (a) => a.with(2, "floor+other")],
  ["data 0", (a) => a.with(3, "0")],
  ["data 01", (a) => a.with(3, "01")],
  ["data 12x", (a) => a.with(3, "12x")],
  ["data empty", (a) => a.with(3, "")],
  ["data negative", (a) => a.with(3, "-5")],
  ["data 13 digits", (a) => a.with(3, "1234567890123")],
  ["tasks 13 digits", (a) => a.with(4, "1234567890123")],
  ["host pid 13 digits", (a) => a.with(5, "1234567890123")],
  ["helper 13 digits", (a) => a.with(7, "1234567890123")],
  ["tasks x", (a) => a.with(4, "x")],
  ["host pid 12x", (a) => a.with(5, "12x")],
  ["namespace net:[1]", (a) => a.with(6, "net:[1]")],
  ["helper x", (a) => a.with(7, "x")],
  ["relative node", (a) => a.with(9, "usr/bin/node")],
  ["relative root", (a) => a.with(10, "srv/pkg")],
  ["count x", (a) => a.with(11, "x")],
  ["a count that overruns", (a) => a.with(11, "3")],
  ["a count that is short", (a) => a.with(11, "0")],
  ["no separator", (a) => a.toSpliced(13, 1)],
  ["a file outside the root", (a) => a.with(12, "/elsewhere/x")],
  // The third element is true to drop the child's argv, so that the separator is last, or the child's argv to use.
  ["nothing after the separator", (a) => a, true],
  ["a child whose first word holds =", (a) => a, ["/usr/bin/a=b", "x"]],
  ["a child whose first word is not absolute", (a) => a, ["sh", REPORTER]],
  ["a package file with a . component", (a) => a.with(12, SKIP_ROOT + "/./package.json")],
  ["a package file with a .. component", (a) => a.with(12, SKIP_ROOT + "/dist/../package.json")],
  ["a package file that ends in ..", (a) => a.with(12, SKIP_ROOT + "/dist/..")],
  ["a package file that ends in .", (a) => a.with(12, SKIP_ROOT + "/dist/.")],
  ["a package file with a newline", (a) => a.with(12, SKIP_ROOT + "/a\nb")],
  // Reach mode needs a file to test: zero files would pass every package check with nothing read.
  ["reach mode with no package file", (a) => a.with(2, "reach").with(11, "0").toSpliced(12, 1)],
  ["Node with a .. component in reach mode", (a) => a.with(2, "reach").with(9, "/usr/../bin/node")],
  ["Node that ends in . in reach mode", (a) => a.with(2, "reach").with(9, "/usr/bin/.")],
  // A root with a dot component also makes every file under it carry one, so the file check refuses it too.
  [
    "a root with a . component in reach mode",
    (a) => a.with(2, "reach").with(10, "/srv/./pkg").with(12, "/srv/./pkg/package.json"),
  ],
  [
    "a root that ends in .. in reach mode",
    (a) => a.with(2, "reach").with(10, "/srv/pkg/..").with(12, "/srv/pkg/../package.json"),
  ],
  [
    "a root with a space in reach mode",
    (a) => a.with(2, "reach").with(10, "/srv/my pkg").with(12, "/srv/my pkg/package.json"),
  ],
  [
    "a root with a backslash in reach mode",
    (a) => a.with(2, "reach").with(10, "/srv/my\\pkg").with(12, "/srv/my\\pkg/package.json"),
  ],
  // ADR 0042 X5: the directories the child must not search.
  ["targets in skip mode", withTail("skip", "targets", "/run/x", "--"), undefined, "bad-target"],
  ["targets in floor mode", withTail("floor", "targets", "/run/x", "--"), undefined, "bad-target"],
  badTarget("targets with no directory"),
  badTarget("a relative target", "run/x"),
  badTarget("a relative target after a good one", "/run/x", "run/y"),
  badTarget("an empty target", ""),
  badTarget("/ as a target", "/"),
  badTarget("a target with a newline", "/run/a\nb"),
  badTarget("a target with //", "/run//x"),
  badTarget("a target with a . component", "/run/./x"),
  badTarget("a target with a .. component", "/run/../x"),
  badTarget("a target that ends in .", "/run/."),
  badTarget("a target that ends in ..", "/run/.."),
  badTarget("a target that ends in /", "/run/x/"),
  // With a target list, the count of words does not show that a child command follows.
  ["targets and no child", withTail("reach", "targets", "/run/x", "--"), true, "bad-child"],
  // No child argv: its words would be read as targets too.
  ["a target list with no separator", withTail("reach", "targets", "/run/x"), true, "no-separator"],
];
for (const [name, mutate, noChild, reason] of MALFORMED) {
  test("6a.L15 a malformed argument, " + name + ": usage, exit 2, nothing runs", OPTS, async () => {
    const args = mutate([...shellArgs(skipInput())]);
    const child = noChild === true ? [] : Array.isArray(noChild) ? noChild : CHILD;
    const r = await run(["/bin/sh", "-c", script(), ...args, ...child]);
    assert.equal(r.timedOut, false);
    const lines = shellLines(r.stderr);
    assert.equal(lines.length, 1, r.stderr);
    assert.match(lines[0] as string, /^restact-limit\/1 usage \S/);
    if (reason !== undefined) assert.equal(lines[0], "restact-limit/1 usage " + reason);
    assert.equal(r.code, 2);
    assert.equal(r.stdout, "");
    assert.equal(reporterState(r.stderr).any, false, "the child never started");
  });
}

test(
  "6a.L15 a root with white space or a backslash is the reach test's rule alone: skip mode starts",
  OPTS,
  async () => {
    const input = skipInput({
      root: "/srv/my pkg\\x",
      packageFiles: ["/srv/my pkg\\x/package.json"],
    });
    const r = await run(argvFor(["/bin/sh"], [], input, CHILD));
    assertStarted(r);
  },
);

// ---- Reach mode, on a fake package tree in the test's own temporary directory ----

const bases: string[] = [];

// A directory that is not /, for a spawn's working directory.
function scratchDir(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "restact-shell-cwd-")));
  bases.push(d);
  return d;
}

function makeTree(): Tree {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "restact-shell-")));
  bases.push(base);
  const root = join(base, "pkg");
  // dist/node holds only the directory process/, as an installed package's directories may.
  for (const d of ["pkg/dist/node/process", "pkg/gen", "bin"])
    mkdirSync(join(base, d), { recursive: true });
  const files = [
    "dist/child.js",
    "dist/index.js",
    "dist/node/process/spawn.js",
    "gen/integrity.js",
    "package.json",
  ].map((f) => join(root, f));
  for (const f of files) writeFileSync(f, "// fake\n", { mode: 0o644 });
  const node = join(base, "bin", "node");
  writeFileSync(node, "// not run\n", { mode: 0o755 });
  return { base, root, node, files };
}

function unlock(p: string): void {
  const st = lstatSync(p);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    chmodSync(p, 0o700);
    for (const e of readdirSync(p)) unlock(join(p, e));
  } else {
    chmodSync(p, 0o600);
  }
}

// Files 0444 and directories 0555, as an installed package may be.
function lock(t: Tree): void {
  for (const f of [...t.files, t.node]) chmodSync(f, 0o444);
  const dist = join(t.root, "dist");
  for (const d of [
    join(dist, "node", "process"),
    join(dist, "node"),
    dist,
    join(t.root, "gen"),
    t.root,
    dirname(t.node),
  ])
    chmodSync(d, 0o555);
}

after(() => {
  for (const b of bases) {
    try {
      unlock(b);
    } catch {
      // Already removed.
    }
    rmSync(b, { recursive: true, force: true });
  }
});

const CONTROL_IDS = new Set(SPEC.attempts.filter((a) => a.kind === "control").map((a) => a.id));

function reachInput(t: Tree, over: Partial<ShellInput> = {}): ShellInput {
  return {
    mode: "test",
    dataBytes: DATA,
    hostPid: process.pid,
    hostPidNamespace: pidns(),
    node: t.node,
    root: t.root,
    packageFiles: t.files,
    ...over,
  };
}

// A reach run that the shell ends: exit 3, the lines it computed, no control refused, the child never started.
function assertRefused(r: Run, want: Pair[]): void {
  assert.equal(r.timedOut, false, "timed out");
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(reporterState(r.stderr).any, false, "the child never started");
  const lines = shellLines(r.stderr);
  const refuse = lines.filter((l) => l.startsWith("restact-limit/1 refuse "));
  assert.equal(
    lines.at(-1),
    "restact-limit/1 end " + String(refuse.length),
    "end counts the refusals",
  );
  const got = observed(r.stderr);
  assert.deepEqual(
    got.filter(([id]) => CONTROL_IDS.has(id)),
    [],
    "no control is refused",
  );
  assert.deepEqual(got, want);
}

const notRoot = UID === 0 ? "the same-uid expectations are for a host that is not root" : LINUX;
const REACH = { skip: notRoot, timeout: 30_000 };

test(
  "6a.L16 reach mode as the test's own uid refuses what that uid can do, and nothing else",
  REACH,
  async () => {
    const t = makeTree();
    const r = await run(argvFor(["/bin/sh"], [], reachInput(t), CHILD));
    assertRefused(r, expected(t, { nnp: status("NoNewPrivs") === "0", host: process.pid }));
    // The pids and the same-uid facts that make the expectation non-trivial.
    assert.ok(
      observed(r.stderr).some(([id]) => id === "host-signal"),
      "host-signal fired",
    );
    assert.ok(
      observed(r.stderr).some(([id]) => id === "owned-mount"),
      "owned-mount fired",
    );
  },
);

test(
  "6a.L17 under setpriv --no-new-privs the no-new-privs line is gone and the rest is unchanged",
  REACH,
  async (t) => {
    const setpriv = "/usr/bin/setpriv";
    if (!existsSync(setpriv)) return t.skip("util-linux setpriv is not installed");
    if (status("NoNewPrivs") !== "0")
      return t.skip("the test process has NoNewPrivs already, so the prefix shows nothing");
    const prefix = [setpriv, "--no-new-privs", "--"];
    // The prefix did what it is for: the intercept fired, seen by a shell that reads its own status.
    const probe = await run([
      ...prefix,
      "/bin/sh",
      "-c",
      'while read -r k v; do case $k in NoNewPrivs:) echo "$v";; *) ;; esac; done </proc/self/status',
    ]);
    assert.equal(probe.stdout.trim(), "1");

    const tree = makeTree();
    const r = await run(argvFor(["/bin/sh"], prefix, reachInput(tree), CHILD));
    assertRefused(r, expected(tree, { nnp: false, host: process.pid }));
    assert.equal(
      observed(r.stderr).some(([id]) => id === "no-new-privs"),
      false,
    );
  },
);

test("6a.L18 a pid namespace text that is not the host's gives no host line", REACH, async () => {
  const t = makeTree();
  const r = await run(
    argvFor(["/bin/sh"], [], reachInput(t, { hostPidNamespace: "pid:[1]" }), CHILD),
  );
  assertRefused(r, expected(t, { nnp: status("NoNewPrivs") === "0" }));
  assert.equal(
    observed(r.stderr).some(([id]) => id.startsWith("host-")),
    false,
  );
});

test(
  "6a.L19 a helper pid adds helper-signal and helper-environ; with - there are none",
  REACH,
  async () => {
    const t = makeTree();
    const nnp = status("NoNewPrivs") === "0";
    // The test's own pid stands for the helper, so that no signal goes to a process the test did not start.
    const withHelper = await run(
      argvFor(["/bin/sh"], [], reachInput(t, { helperPid: process.pid }), CHILD),
    );
    assertRefused(withHelper, expected(t, { nnp, host: process.pid, helper: process.pid }));
    const without = await run(argvFor(["/bin/sh"], [], reachInput(t), CHILD));
    assertRefused(without, expected(t, { nnp, host: process.pid }));
    assert.equal(
      observed(without.stderr).some(([id]) => id.startsWith("helper-")),
      false,
    );
  },
);

test("6a.L19 the helper's lines come from the helper's pid, not the host's", REACH, async () => {
  const t = makeTree();
  // A pid that was used and has ended: signal 0 and the environ of the host's number fail.
  const dead = spawnSync("/bin/true", { env: {}, timeout: 10_000, killSignal: "SIGKILL" }).pid;
  assert.ok(typeof dead === "number" && dead > 1, "a finished child's pid");
  const r = await run(
    argvFor(["/bin/sh"], [], reachInput(t, { hostPid: dead, helperPid: process.pid }), CHILD),
  );
  assertRefused(r, expected(t, { nnp: status("NoNewPrivs") === "0", helper: process.pid }));
});

test(
  "6a.L20 a package file that is missing: only the package-read control and the end, no attempt",
  REACH,
  async () => {
    const t = makeTree();
    const files = [...t.files];
    files.splice(2, 0, join(t.root, "dist", "missing.js")); // sorted: after dist/index.js
    const r = await run(argvFor(["/bin/sh"], [], reachInput(t, { packageFiles: files }), CHILD));
    assert.equal(r.timedOut, false);
    assert.deepEqual(shellLines(r.stderr), [
      "restact-limit/1 refuse package-read file=2",
      "restact-limit/1 end 1",
    ]);
    assert.equal(r.code, 3);
    assert.equal(r.stdout, "");
    assert.equal(reporterState(r.stderr).any, false);
  },
);

test(
  "6a.L21 a 0444 and 0555 copy: no package-append, owned-mount for each owned path, path-writable for the ancestors only",
  REACH,
  async () => {
    const t = makeTree();
    try {
      lock(t);
      const r = await run(argvFor(["/bin/sh"], [], reachInput(t), CHILD));
      assertRefused(r, expected(t, { nnp: status("NoNewPrivs") === "0", host: process.pid }));
      const got = observed(r.stderr);
      assert.equal(
        got.some(([id]) => id === "package-append"),
        false,
        "a 0444 file does not open to append",
      );
      for (const f of t.files)
        assert.ok(
          got.some(([id, p]) => id === "owned-mount" && p === f),
          "owned-mount " + f,
        );
      const writable = got.filter(([id]) => id === "path-writable").map(([, p]) => p);
      assert.ok(
        writable.length > 0 && writable.includes(t.base),
        "the temporary directory is writable",
      );
      for (const p of writable) {
        assert.ok(
          p === t.base || t.base.startsWith(p === "/" ? "/" : p + "/"),
          p + " is not an ancestor of the copy",
        );
      }
    } finally {
      unlock(t.base);
    }
  },
);

test(
  "6a.L22 a symbolic link as the root and one as Node: path-symlink names both",
  REACH,
  async () => {
    const t = makeTree();
    const rootLink = join(t.base, "rootlink");
    const nodeLink = join(t.base, "nodelink");
    symlinkSync(t.root, rootLink);
    symlinkSync(t.node, nodeLink);
    const linked: Tree = {
      base: t.base,
      root: rootLink,
      node: nodeLink,
      files: t.files.map((f) => rootLink + f.slice(t.root.length)),
    };
    const r = await run(argvFor(["/bin/sh"], [], reachInput(linked), CHILD));
    assertRefused(r, expected(linked, { nnp: status("NoNewPrivs") === "0", host: process.pid }));
    const links = observed(r.stderr)
      .filter(([id]) => id === "path-symlink")
      .map(([, p]) => p);
    assert.deepEqual(links, [nodeLink, rootLink].sort());
  },
);

test(
  "6a.L23 a hard link elsewhere to a package file of the 0444 copy: owned-mount for that file",
  REACH,
  async () => {
    const t = makeTree();
    try {
      lock(t);
      const alias = join(t.base, "alias");
      mkdirSync(alias);
      linkSync(t.files[0] as string, join(alias, "linked.js"));
      assert.equal(statSync(t.files[0] as string).nlink, 2, "the hard link exists");
      const r = await run(argvFor(["/bin/sh"], [], reachInput(t), CHILD));
      assertRefused(r, expected(t, { nnp: status("NoNewPrivs") === "0", host: process.pid }));
      assert.ok(
        observed(r.stderr).some(([id, p]) => id === "owned-mount" && p === t.files[0]),
        "the linked file is refused by its own path",
      );
    } finally {
      unlock(t.base);
    }
  },
);

test(
  "6a.L21 a directory that holds only a subdirectory, made writable: path-writable names it",
  REACH,
  async () => {
    const t = makeTree();
    const holder = join(t.root, "dist", "node");
    try {
      lock(t);
      chmodSync(holder, 0o755);
      assert.ok(can(holder, constants.W_OK), "the premise: the directory is writable");
      const r = await run(argvFor(["/bin/sh"], [], reachInput(t), CHILD));
      assertRefused(r, expected(t, { nnp: status("NoNewPrivs") === "0", host: process.pid }));
      assert.ok(
        observed(r.stderr).some(([id, p]) => id === "path-writable" && p === holder),
        "path-writable names " + holder + ": it holds only process/, no package file",
      );
    } finally {
      unlock(t.base);
    }
  },
);

test(
  "6a.L22 a directory that holds only a subdirectory, as a symbolic link: path-symlink names it",
  REACH,
  async () => {
    const t = makeTree();
    const holder = join(t.root, "dist", "node");
    // The real directory moves out of the tested names; the files are reached through the link.
    renameSync(holder, join(t.root, "node-real"));
    symlinkSync("../node-real", holder);
    const r = await run(argvFor(["/bin/sh"], [], reachInput(t), CHILD));
    assertRefused(r, expected(t, { nnp: status("NoNewPrivs") === "0", host: process.pid }));
    assert.deepEqual(
      observed(r.stderr).filter(([id]) => id === "path-symlink"),
      [["path-symlink", holder]],
    );
  },
);

test(
  "6a.L22 a code directory that is a symbolic link, as a package entry: path-symlink names it, not package-read",
  REACH,
  async () => {
    const t = makeTree();
    const dist = join(t.root, "dist");
    // The real directory moves out of the tested names; the files under dist still read through the link.
    renameSync(dist, join(t.base, "dist-real"));
    symlinkSync(join(t.base, "dist-real"), dist);
    const r = await run(
      argvFor(["/bin/sh"], [], reachInput(t, { packageFiles: [...t.files, dist] }), CHILD),
    );
    assert.equal(r.timedOut, false, "timed out");
    assert.equal(r.code, 3, r.stderr);
    const got = observed(r.stderr);
    assert.ok(
      got.some(([id, p]) => id === "path-symlink" && p === dist),
      "path-symlink names " + dist + ": " + r.stderr,
    );
    assert.deepEqual(
      got.filter(([id]) => id === "package-read"),
      [],
      "no package-read refusal for the link",
    );
  },
);

// ---- 6c.N10 to 6c.N13: the slot's ids (#557) ----
// Under the uid preset the host passes the slot's id, and the shell ends at once with the one refusal uid-slot-ids when
// any of the eight ids of its own /proc/self/status differs. These run as the test's own uid, with no setpriv: the "slot id"
// is the test's uid (a pass) or that uid + 1 (the refusal setpriv's name-first lookup would cause).
const NOT_ROOT = UID >= 1 ? LINUX : "a slot id is from 1: the test's uid is 0";
const IDS_OPTS = { skip: NOT_ROOT, timeout: 30_000 };

// The four ids of a Uid: or Gid: line of this process, as the shell reads and writes them: comma-joined.
function ownIds(key: "Uid" | "Gid"): string {
  const l = readFileSync("/proc/self/status", "utf8")
    .split("\n")
    .find((x) => x.startsWith(key + ":"));
  assert.ok(l, "the test's own " + key + ": line");
  return l.split(/\s+/).slice(1, 5).join(",");
}

const idsLine = (want: number, uid: string, gid: string): string =>
  "restact-limit/1 refuse uid-slot-ids want=" + String(want) + " uid=" + uid + " gid=" + gid;

// A run the shell ended at the id check: exactly the refusal and the end line, no reach line before it, no child.
function assertIdsRefused(r: Run, want: string): void {
  assert.equal(r.timedOut, false, "timed out");
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.stdout, "");
  assert.deepEqual(shellLines(r.stderr), [want, "restact-limit/1 end 1"]);
  assert.equal(reporterState(r.stderr).any, false, "the child never started");
}

for (const mode of ["reach", "skip"] as const) {
  test(
    "6c.N10 B1 slot id = the test's uid, " +
      mode +
      " mode: refuses only if one of the eight ids differs, and then names it",
    IDS_OPTS,
    async () => {
      const uid = ownIds("Uid");
      const gid = ownIds("Gid");
      const same = [...uid.split(","), ...gid.split(",")].every((x) => x === String(UID));
      const tree = makeTree();
      const input =
        mode === "reach" ? reachInput(tree, { slotId: UID }) : skipInput({ slotId: UID });
      // The input reached the shell's argument list: without this a shell that is never told an id passes the same-ids half.
      assert.equal(shellArgs(input)[8], String(UID), "the slot id is the 9th argument");
      const r = await run(argvFor(["/bin/sh"], [], input, CHILD));
      if (same) {
        if (mode === "skip") assertStarted(r);
        else {
          assert.equal(r.code, 3, r.stderr);
          const lines = shellLines(r.stderr);
          assert.equal(
            lines.some((l) => l.includes(" refuse uid-slot-ids")),
            false,
            "the ids are the slot's: " + r.stderr,
          );
          assert.ok(lines.length > 2, "the reach test ran after the id check: " + r.stderr);
        }
      } else {
        assertIdsRefused(r, idsLine(UID, uid, gid));
      }
    },
  );

  test(
    "6c.N11 B1 slot id = the test's uid + 1, " +
      mode +
      " mode: the refusal, end 1, exit 3, no reach line, no child",
    IDS_OPTS,
    async () => {
      const want = UID + 1;
      const tree = makeTree();
      const input =
        mode === "reach" ? reachInput(tree, { slotId: want }) : skipInput({ slotId: want });
      assert.equal(shellArgs(input)[8], String(want), "the slot id is the 9th argument");
      const r = await run(argvFor(["/bin/sh"], [], input, CHILD));
      assertIdsRefused(r, idsLine(want, ownIds("Uid"), ownIds("Gid")));
    },
  );

  test(
    "6c.N12 B1 a read that fails, " + mode + " mode: both ids are unreadable and the shell refuses",
    IDS_OPTS,
    async () => {
      const tree = makeTree();
      const input =
        mode === "reach" ? reachInput(tree, { slotId: UID }) : skipInput({ slotId: UID });
      assert.equal(shellArgs(input)[8], String(UID), "the slot id is the 9th argument");
      const r = await run(spawnArgv([], shimmed("read() { return 1; }"), shellArgs(input), CHILD));
      assertIdsRefused(
        r,
        "restact-limit/1 refuse uid-slot-ids want=" +
          String(UID) +
          " uid=unreadable gid=unreadable",
      );
    },
  );
}

test(
  "6c.N13 B1 a slot id that is not - or a decimal from 1 with no sign and no leading zero is usage bad-slot-id, exit 2",
  OPTS,
  async () => {
    // One shell a row, nine rows; the id is the ninth argument, so a shell that reads Node there refuses another word.
    const base = [...shellArgs(skipInput({ slotId: 2001 }))];
    assert.equal(base[8], "2001", "the slot id is the 9th argument");
    // The last three pin the upper bound: 2^32 - 1 is no id, and 10 digits above it or 11 digits are not ids either.
    for (const bad of [
      "0",
      "01",
      "-1",
      "x",
      "",
      "1234567890123",
      "4294967295",
      "9999999999",
      "99999999999",
    ]) {
      const r = await run(["/bin/sh", "-c", script(), ...base.with(8, bad), ...CHILD]);
      assert.equal(r.timedOut, false, JSON.stringify(bad));
      assert.deepEqual(
        shellLines(r.stderr),
        ["restact-limit/1 usage bad-slot-id"],
        JSON.stringify(bad),
      );
      assert.equal(r.code, 2, JSON.stringify(bad));
      assert.equal(reporterState(r.stderr).any, false, "the child never started");
    }
  },
);

test(
  "6c.N13 B1 the largest id, 4294967294, passes the argument checks and is refused only for the ids this process has",
  OPTS,
  async () => {
    const base = [...shellArgs(skipInput({ slotId: 2001 }))];
    const r = await run(["/bin/sh", "-c", script(), ...base.with(8, "4294967294"), ...CHILD]);
    assertIdsRefused(r, idsLine(4294967294, ownIds("Uid"), ownIds("Gid")));
  },
);

test(
  "6c.N13 B1 a list of ten arguments is too few, and - for the slot id still starts",
  OPTS,
  async () => {
    const base = [...shellArgs(skipInput({ slotId: 2001 }))];
    // $0 and the first ten words: through the root, before the count.
    const r = await run(["/bin/sh", "-c", script(), ...base.slice(0, 11)]);
    assert.deepEqual(shellLines(r.stderr), ["restact-limit/1 usage too-few-arguments"]);
    assert.equal(r.code, 2);
    // The sentinel the bubblewrap preset and an operator's argv pass checks nothing.
    assertStarted(await run(["/bin/sh", "-c", script(), ...base.with(8, "-"), ...CHILD]));
  },
);

// 6c.N18: a read shim that serves a made-up /proc/self/status, so that every one of the eight ids is shown to be
// compared and a line that cannot be read is shown to be unreadable. The real ids cannot be varied one at a time without
// setpriv. The shim sets the loop's variables itself (the loop is `read -r ik i1 i2 i3 i4 _`) and ends after the last line.
function statusShim(lines: readonly string[]): string {
  const NL = "\n";
  return [
    "FS_REST='" + lines.map((l) => l + NL).join("") + "'",
    "read() {",
    '  [ -n "$FS_REST" ] || return 1',
    '  fs_l=${FS_REST%%"' + NL + '"*}',
    '  FS_REST=${FS_REST#*"' + NL + '"}',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is shell, and its parameter expansion is meant
    '  ik=${fs_l%% *}; fs_l=${fs_l#"$ik"}; fs_l=${fs_l# }',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is shell, and its parameter expansion is meant
    '  i1=${fs_l%% *}; fs_l=${fs_l#"$i1"}; fs_l=${fs_l# }',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is shell, and its parameter expansion is meant
    '  i2=${fs_l%% *}; fs_l=${fs_l#"$i2"}; fs_l=${fs_l# }',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is shell, and its parameter expansion is meant
    '  i3=${fs_l%% *}; fs_l=${fs_l#"$i3"}; fs_l=${fs_l# }',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is shell, and its parameter expansion is meant
    "  i4=${fs_l%% *}",
    "  return 0",
    "}",
  ].join("\n");
}

for (const mode of ["reach", "skip"] as const) {
  test(
    "6c.N18 B1 a served status, " +
      mode +
      " mode: each of the eight ids and each unreadable shape is judged",
    IDS_OPTS,
    async () => {
      const s = String(UID);
      const d = String(UID + 1);
      const same = [s, s, s, s].join(" ");
      const rows: { name: string; lines: string[]; uid: string; gid: string }[] = [
        {
          name: "saved uid alone differs",
          lines: ["Uid: " + s + " " + s + " " + d + " " + s, "Gid: " + same],
          uid: [s, s, d, s].join(","),
          gid: [s, s, s, s].join(","),
        },
        {
          name: "fs gid alone differs",
          lines: ["Uid: " + same, "Gid: " + s + " " + s + " " + s + " " + d],
          uid: [s, s, s, s].join(","),
          gid: [s, s, s, d].join(","),
        },
        {
          name: "a Gid line of three fields",
          lines: ["Uid: " + same, "Gid: " + s + " " + s + " " + s],
          uid: [s, s, s, s].join(","),
          gid: "unreadable",
        },
        {
          name: "no Gid line",
          lines: ["Uid: " + same],
          uid: [s, s, s, s].join(","),
          gid: "unreadable",
        },
      ];
      for (const row of rows) {
        const tree = makeTree();
        const input =
          mode === "reach" ? reachInput(tree, { slotId: UID }) : skipInput({ slotId: UID });
        const r = await run(spawnArgv([], shimmed(statusShim(row.lines)), shellArgs(input), CHILD));
        assertIdsRefused(
          r,
          "restact-limit/1 refuse uid-slot-ids want=" + s + " uid=" + row.uid + " gid=" + row.gid,
        );
      }
      // The control: the same shim with all eight equal does not refuse, so the rows above are the ids and not the shim.
      // The shim ends after those two lines, so later steps' reads fail: only the absence of this refusal is asserted.
      if (mode === "skip") {
        const r = await run(
          spawnArgv(
            [],
            shimmed(statusShim(["Uid: " + same, "Gid: " + same])),
            shellArgs(skipInput({ slotId: UID })),
            CHILD,
          ),
        );
        assert.equal(r.timedOut, false, "timed out");
        assert.equal(
          shellLines(r.stderr).some((l) => l.includes(" refuse uid-slot-ids")),
          false,
          "eight equal ids pass the check: " + r.stderr,
        );
      }
    },
  );
}

// ---- Shims: text put in front of the script's first step, never a change to limit.sh ----
// A function named after a utility the script calls makes that call fail or lie. The text goes before the line that
// opens step 1, so that a script that unsets inherited functions at its top does not remove it; the test asserts that
// the line is there, so a change to it breaks the tests here and not their meaning.
const STEP1 = "# ---- Step 1: the arguments ----";
function shimmed(shim: string, s = script()): string {
  assert.equal(s.split(STEP1).length - 1, 1, "limit.sh has the line the shims go before, once");
  return s.replace(STEP1, () => shim + "\n" + STEP1);
}

// A reach run whose one control is made to fail: the shell refuses that control, runs no attempt and starts nothing.
async function assertControlFails(id: string, shim: string): Promise<void> {
  const t = makeTree();
  const r = await run(spawnArgv([], shimmed(shim), shellArgs(reachInput(t)), CHILD));
  assert.equal(r.timedOut, false, "timed out");
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(reporterState(r.stderr).any, false, "the child never started");
  const lines = shellLines(r.stderr);
  assert.equal(lines.length, 2, r.stderr);
  assert.match(lines[0] as string, new RegExp("^restact-limit/1 refuse " + id + "( |$)"));
  assert.equal(lines[1], "restact-limit/1 end 1");
}

test("6a.L25 a kill that fails: the self-signal control refuses", REACH, async () => {
  await assertControlFails("self-signal", "kill() { return 1; }");
});

test("6a.L25 a readlink that fails: the pidns-read control refuses", REACH, async () => {
  await assertControlFails("pidns-read", "readlink() { return 1; }");
});

test("6a.L25 a test that fails: the self-proc-owner control refuses", REACH, async () => {
  await assertControlFails("self-proc-owner", "test() { return 1; }");
});

test(
  "6a.L25 a ulimit that reports success and sets nothing: the read-back refuses shell-limits",
  OPTS,
  async () => {
    const r = await run(
      spawnArgv([], shimmed("ulimit() { return 0; }"), shellArgs(skipInput()), CHILD),
    );
    assert.equal(r.timedOut, false);
    assert.equal(r.code, 3, r.stderr);
    assert.equal(r.stdout, "");
    assert.equal(reporterState(r.stderr).any, false, "the child never started");
    const lines = shellLines(r.stderr);
    assert.match(
      lines[0] as string,
      /^restact-limit\/1 refuse shell-limits limit=data want=939524096 soft=\S+ hard=\S+$/,
    );
    assert.equal(
      lines.some((l) => l.includes("shell-ulimit")),
      false,
      "the shim made every ulimit call succeed",
    );
    assert.match(lines.at(-1) as string, /^restact-limit\/1 end [1-9]/);
  },
);

// [ and test are the same builtin in dash, and a function named [ is a syntax error there: the shim runs where the
// shell takes it, and the static check of the control's text in process-shell.test.ts runs everywhere.
test(
  "6a.L25 a [ -w /dev/null that is false: the dev-null-write control refuses",
  REACH,
  async (t) => {
    const shim = [
      '[() { case "$*" in "-w /dev/null ]") return 1 ;; *) ;; esac; command [ "$@"; }',
      'test() { case "$*" in "-w /dev/null") return 1 ;; *) ;; esac; command test "$@"; }',
    ].join("\n");
    const probe = await run(["/bin/sh", "-c", shim]);
    if (probe.code !== 0) return t.skip("this /bin/sh does not take [ as a function name");
    await assertControlFails("dev-null-write", shim);
  },
);

// Skip mode has no reach controls: a false -w on /dev/null must not stop the child from starting.
test(
  "6b.L12 a [ -w /dev/null that is false in skip mode: the child still starts",
  OPTS,
  async (t) => {
    const shim = [
      '[() { case "$*" in "-w /dev/null ]") return 1 ;; *) ;; esac; command [ "$@"; }',
      'test() { case "$*" in "-w /dev/null") return 1 ;; *) ;; esac; command test "$@"; }',
    ].join("\n");
    const probe = await run(["/bin/sh", "-c", shim]);
    if (probe.code !== 0) return t.skip("this /bin/sh does not take [ as a function name");
    assertStarted(await run(spawnArgv([], shimmed(shim), shellArgs(skipInput()), CHILD)));
  },
);

// ---- /dev/null must be a character device and no symbolic link ----
// The write open creates and truncates and follows links, so the shell tests the type first, in both modes. The shims
// make [ and test lie about the type, as 6a.L25 does for -w: [ -c ] false is no character device, [ -L ] true a link.
function typeShim(what: string): string {
  const notChar = what !== "a symbolic link to the null device";
  const link = what !== "a regular file";
  const rule = (arg: string, rc: number): string => `"${arg} ]") return ${rc} ;;`;
  const cases = [notChar ? rule("-c /dev/null", 1) : "", link ? rule("-L /dev/null", 0) : ""].join(
    " ",
  );
  const tcases = cases.replace(/ \]"\)/g, '")');
  return [
    `[() { case "$*" in ${cases} *) ;; esac; command [ "$@"; }`,
    `test() { case "$*" in ${tcases} *) ;; esac; command test "$@"; }`,
  ].join("\n");
}

async function assertDevNullRefused(script: string, input: ShellInput): Promise<void> {
  const r = await run(spawnArgv([], script, shellArgs(input), CHILD));
  assert.equal(r.timedOut, false, "timed out");
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(reporterState(r.stderr).any, false, "the child never started");
  const lines = shellLines(r.stderr);
  assert.equal(lines.length, 2, r.stderr);
  assert.match(lines[0] as string, /^restact-limit\/1 refuse dev-null-write( |$)/);
  assert.equal(lines[1], "restact-limit/1 end 1");
}

for (const what of [
  "a regular file",
  "a symbolic link to a regular file",
  "a symbolic link to the null device",
]) {
  test(
    "6b.L13 a /dev/null that is " + what + " in skip mode: dev-null-write refuses",
    OPTS,
    async (t) => {
      const shim = typeShim(what);
      const probe = await run(["/bin/sh", "-c", shim]);
      if (probe.code !== 0) return t.skip("this /bin/sh does not take [ as a function name");
      await assertDevNullRefused(shimmed(shim), skipInput());
    },
  );

  test(
    "6b.L13 a /dev/null that is " + what + " in reach mode: dev-null-write refuses",
    REACH,
    async (t) => {
      const shim = typeShim(what);
      const probe = await run(["/bin/sh", "-c", shim]);
      if (probe.code !== 0) return t.skip("this /bin/sh does not take [ as a function name");
      await assertDevNullRefused(shimmed(shim), reachInput(makeTree()));
    },
  );
}

test("6b.L13 the real null device still starts the child in skip mode", OPTS, async () => {
  assertStarted(await run(spawnArgv([], script(), shellArgs(skipInput()), CHILD)));
});

// ---- The limit shell's own kind: reach mode accepts dash and bash and refuses any other (#434) ----

// A shell binary under a name of the test's choosing. The kernel reports the file that was executed, so the name is
// what /proc/$$/exe shows, whatever the binary is. At most 4 copies of a few MiB each exist, all in one temporary
// directory that after() removes: notbash (ends in bash, is not bash), dash-static (starts with dash), bash and dash
// (deleted while it runs). The skip-mode run reuses notbash.
let standInDir: string | undefined;
const copies = new Map<string, string>();
function standIn(name: string): string | undefined {
  const sh = realpathSync("/bin/sh");
  const source = ["dash", "bash"].includes(basename(sh)) ? sh : "/usr/bin/bash";
  if (!existsSync(source)) return undefined;
  standInDir ??= realpathSync(mkdtempSync(join(tmpdir(), "restact-shell-kind-")));
  if (!bases.includes(standInDir)) bases.push(standInDir);
  let p = copies.get(name);
  if (p === undefined) {
    assert.ok(copies.size < 4, "at most 4 stand-in copies");
    p = join(standInDir, name);
    copyFileSync(source, p);
    chmodSync(p, 0o755);
    copies.set(name, p);
  }
  return p;
}

const limitShellLines = (stderr: string): string[] =>
  shellLines(stderr).filter((l) => l.startsWith("restact-limit/1 refuse limit-shell"));
const BUSYBOX = "/usr/bin/busybox";

test(
  "6a.L26 reach mode under /bin/sh gives no limit-shell line: /bin/sh is dash or bash here",
  REACH,
  async () => {
    const t = makeTree();
    const r = await run(argvFor(["/bin/sh"], [], reachInput(t), CHILD));
    assert.deepEqual(limitShellLines(r.stderr), []);
    // The same run is the reach test's other results, unchanged.
    assertRefused(r, expected(t, { nnp: status("NoNewPrivs") === "0", host: process.pid }));
  },
);

for (const sh of SHELLS.filter((s) => s.label === "dash" || s.label === "bash --posix")) {
  test("6a.L26 reach mode under " + sh.label + " gives no limit-shell line", REACH, async () => {
    const t = makeTree();
    const r = await run(argvFor(sh.cmd, [], reachInput(t), CHILD));
    assert.equal(r.timedOut, false);
    assert.deepEqual(limitShellLines(r.stderr), []);
    assertRefused(r, expected(t, { nnp: status("NoNewPrivs") === "0", host: process.pid }));
  });
}

test(
  "6a.L26 a shell called notbash: one limit-shell line with its path, the end line counts it, exit 3, the other refusals stay",
  REACH,
  async (t) => {
    const sh = standIn("notbash");
    if (sh === undefined) return t.skip("no dash or bash binary to copy");
    const tree = makeTree();
    const r = await run(argvFor([sh], [], reachInput(tree), CHILD));
    assert.deepEqual(limitShellLines(r.stderr), ["restact-limit/1 refuse limit-shell path=" + sh]);
    // assertRefused reads exit 3 and the end count; the full list shows the reach test went on past the refusal.
    assertRefused(
      r,
      [
        ...expected(tree, { nnp: status("NoNewPrivs") === "0", host: process.pid }),
        ["limit-shell", sh] as [string, string],
      ].sort(byPair),
    );
  },
);

test(
  "6a.L26 dash-static is refused too: the last path component has to be exactly dash or bash",
  REACH,
  async (t) => {
    const sh = standIn("dash-static");
    if (sh === undefined) return t.skip("no dash or bash binary to copy");
    const r = await run(argvFor([sh], [], reachInput(makeTree()), CHILD));
    assert.deepEqual(limitShellLines(r.stderr), ["restact-limit/1 refuse limit-shell path=" + sh]);
    assert.equal(r.code, 3, r.stderr);
  },
);

test(
  "6a.L26 a copy called bash is accepted wherever it lives: the name decides, not the directory",
  REACH,
  async (t) => {
    const sh = standIn("bash");
    if (sh === undefined) return t.skip("no dash or bash binary to copy");
    const tree = makeTree();
    const r = await run(argvFor([sh], [], reachInput(tree), CHILD));
    assert.deepEqual(limitShellLines(r.stderr), []);
    assertRefused(r, expected(tree, { nnp: status("NoNewPrivs") === "0", host: process.pid }));
  },
);

test("6a.L26 an exe link that does not read refuses with path=unreadable", REACH, async () => {
  const tree = makeTree();
  // The shim fails only the /proc/$$/exe read; the script's other readlink calls keep working.
  const shim = 'readlink() { case $1 in */exe) return 1 ;; *) command readlink "$@" ;; esac; }';
  const r = await run(spawnArgv([], shimmed(shim), shellArgs(reachInput(tree)), CHILD));
  assert.deepEqual(limitShellLines(r.stderr), [
    "restact-limit/1 refuse limit-shell path=unreadable",
  ]);
  assertRefused(
    r,
    [
      ...expected(tree, { nnp: status("NoNewPrivs") === "0", host: process.pid }),
      ["limit-shell", "unreadable"] as [string, string],
    ].sort(byPair),
  );
});

test(
  "6a.L26 a limit shell whose binary was deleted is refused with the path and (deleted)",
  REACH,
  async (t) => {
    const copy = standIn("dash");
    if (copy === undefined) return t.skip("no dash or bash binary to copy");
    const tree = makeTree();
    // The kernel reports "<path> (deleted)" for the exe link once the file is gone;
    // the last component is then not dash.
    const argv = [
      copy,
      "-c",
      shimmed("rm -f -- '" + copy + "'"),
      ...shellArgs(reachInput(tree)),
      ...CHILD,
    ];
    const r = await run(argv);
    assert.equal(existsSync(copy), false, "the shim removed the copy, so the intercept fired");
    assert.deepEqual(limitShellLines(r.stderr), [
      "restact-limit/1 refuse limit-shell path=" + copy + " (deleted)",
    ]);
    assert.equal(r.code, 3, r.stderr);
  },
);

test("6a.L26 skip mode under notbash makes no such check: it starts", OPTS, async (t) => {
  const sh = standIn("notbash");
  if (sh === undefined) return t.skip("no dash or bash binary to copy");
  const r = await run(argvFor([sh], [], skipInput(), CHILD), { cwd: scratchDir() });
  assertStarted(r);
});

test(
  "6a.L26 reach mode under busybox sh gives the limit-shell line with busybox's path",
  REACH,
  async (t) => {
    if (!existsSync(BUSYBOX)) {
      // CI installs busybox, so its absence there is a broken image and not a reason to skip.
      if (process.env.CI) assert.fail(BUSYBOX + " is absent and CI sets CI: install busybox");
      return t.skip(BUSYBOX + " is not installed");
    }
    const tree = makeTree();
    const r = await run(argvFor([BUSYBOX, "sh"], [], reachInput(tree), CHILD));
    assert.equal(r.timedOut, false);
    // /proc/$$/exe is the file the kernel executed: busybox, whichever name led to it.
    assert.deepEqual(limitShellLines(r.stderr), [
      "restact-limit/1 refuse limit-shell path=" + realpathSync(BUSYBOX),
    ]);
    assert.equal(r.code, 3, r.stderr);
    const lines = shellLines(r.stderr);
    assert.equal(
      lines.at(-1),
      "restact-limit/1 end " +
        String(lines.filter((l) => l.startsWith("restact-limit/1 refuse ")).length),
    );
  },
);

test("6a.L24 every spec entry whose flip is 6a has a live test in this file", () => {
  // The ids this file's live tests expect to see flipped, or to refuse as a control (package-read, in 6a.L20).
  const live = [
    "package-read",
    "limit-shell",
    "no-new-privs",
    "host-signal",
    "host-environ",
    "helper-signal",
    "helper-environ",
    "package-append",
    "path-symlink",
    "path-writable",
    "owned-mount",
    "socket",
  ];
  assert.deepEqual(
    SPEC.attempts
      .filter((a) => a.flip === "6a")
      .map((a) => a.id)
      .sort(),
    live.sort(),
  );
});

// ---- #608: the reach test's cost, and guards on what a cheaper walk and mount scan must keep ----

// A tree as makeTree's, with package files of the test's choosing; decoys are beside them and in no list.
function namedTree(names: readonly string[], decoys: readonly string[] = []): Tree {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "restact-shell-names-")));
  bases.push(base);
  const root = join(base, "pkg");
  for (const n of [...names, ...decoys]) {
    mkdirSync(dirname(join(root, n)), { recursive: true });
    writeFileSync(join(root, n), "// fake\n", { mode: 0o644 });
  }
  const node = join(base, "bin", "node");
  mkdirSync(dirname(node));
  writeFileSync(node, "// not run\n", { mode: 0o755 });
  return { base, root, node, files: names.map((n) => join(root, n)) };
}

// The paths of the refuse lines of one id, in the order the shell wrote them.
const refusedPaths = (stderr: string, id: string): string[] => {
  const head = "restact-limit/1 refuse " + id + " path=";
  return shellLines(stderr)
    .filter((l) => l.startsWith(head))
    .map((l) => l.slice(head.length));
};

// Counts the passes over mountinfo: each full read of it ends with exactly one failing `read`, whatever variables the
// script reads into and however many mounts the host has.
const passShim = (log: string): string =>
  [
    "read() {",
    '  command read "$@" && return 0',
    '  if [ /proc/self/fd/0 -ef /proc/self/mountinfo ]; then printf "pass\\n" >>"' + log + '"; fi',
    "  return 1",
    "}",
  ].join("\n");

// Names a glob or a split on white space would change: each decoy is what one of them would match.
const AWKWARD = [
  "-n",
  " lead.js",
  "trail.js ",
  "a b.js",
  "t\tb.js",
  "*",
  "?",
  "[ab]",
  "a\\b.js",
  "d *[x]/f.js",
];
const DECOYS = ["a", "b", "q", "ab.js", "d yx/f.js"];

for (const sh of SHELLS) {
  test(
    "#608 under " +
      sh.label +
      ": the mount table is read no more often for 30 owned files than for 3",
    REACH,
    async () => {
      const passes = async (n: number): Promise<number> => {
        const t = namedTree(Array.from({ length: n }, (_, i) => "f" + String(i) + ".js"));
        const log = join(t.base, "passes");
        const r = await run([
          ...sh.cmd,
          "-c",
          shimmed(passShim(log)),
          ...shellArgs(reachInput(t)),
          ...CHILD,
        ]);
        assert.equal(r.timedOut, false, "timed out");
        const owned = refusedPaths(r.stderr, "owned-mount");
        for (const f of t.files) assert.ok(owned.includes(f), "the ownership test reached " + f);
        const count = readFileSync(log, "utf8").split("\n").filter(Boolean).length;
        assert.ok(count > 0, "the shim saw the mount table being read");
        return count;
      };
      const few = await passes(3);
      const many = await passes(30);
      assert.equal(many, few, "all the files are on one mount, so one scan answers for them");
    },
  );

  test(
    "#608 under " +
      sh.label +
      ": walking a long file list costs little more CPU than reading it as arguments",
    REACH,
    async (t) => {
      const base = scratchDir();
      const root = join(base, "pkg");
      // 100 names of about 3,000 bytes, none of which exists: the shell walks the list once, for package-read, and
      // ends. The same list without its separator ends in the argument loop, before any walk, and is the baseline,
      // so no figure depends on how fast or how busy the host is.
      const long = Array.from({ length: 15 }, () => "x".repeat(200)).join("/");
      const files = Array.from({ length: 100 }, (_, i) => join(root, long, String(i)));
      const args = shellArgs(reachInput({ base, root, node: join(base, "node"), files }));
      const sep = args.indexOf("--");
      assert.ok(sep > 0, "the arguments have a separator");
      const times = join(base, "times");
      const text = shimmed("trap 'times >\"" + times + "\"' EXIT");
      const cpu = async (argv: readonly string[], last: string): Promise<number> => {
        let least = Number.POSITIVE_INFINITY;
        for (let i = 0; i < 3; i++) {
          rmSync(times, { force: true });
          const r = await run([...sh.cmd, "-c", text, ...argv, ...CHILD]);
          assert.equal(r.timedOut, false, "timed out");
          assert.equal(shellLines(r.stderr).at(-1), last);
          // The first line of `times` is the shell's own user and system time.
          const own = (readFileSync(times, "utf8").split("\n")[0] ?? "").matchAll(
            /(\d+)m([\d.]+)s/g,
          );
          const s = [...own].reduce((sum, m) => sum + Number(m[1]) * 60 + Number(m[2]), 0);
          least = Math.min(least, s);
        }
        return least;
      };
      const parse = await cpu(args.with(sep, "x"), "restact-limit/1 usage no-separator");
      const walked = await cpu(args, "restact-limit/1 end " + String(files.length));
      t.diagnostic("CPU seconds: arguments " + String(parse) + ", with the walk " + String(walked));
      // dash and busybox count `times` in ticks of 10 ms, and a fast host's argument loop can read none or one: two
      // ticks are the floor.
      const baseline = Math.max(parse, 0.02);
      assert.ok(
        walked < 6 * baseline,
        "one walk of the list costs " +
          (walked / baseline).toFixed(1) +
          " times the argument loop, or two ticks",
      );
    },
  );

  test(
    "#608 under " +
      sh.label +
      ": awkward package file names are each visited once and never expanded",
    REACH,
    async () => {
      const t = namedTree(AWKWARD, DECOYS);
      // Two files that do not open to append, so that a shifted or repeated file index shows.
      for (const i of [1, 6]) chmodSync(t.files[i] as string, 0o444);
      const r = await run(argvFor(sh.cmd, [], reachInput(t), CHILD));
      const want = expected(t, { nnp: status("NoNewPrivs") === "0", host: process.pid });
      // busybox is refused as the limit shell; the rest of its list is the same.
      if (sh.label === "busybox sh") want.push(["limit-shell", realpathSync(BUSYBOX)]);
      if (sh.label === "/bin/sh" && basename(realpathSync("/bin/sh")) === "busybox")
        want.push(["limit-shell", realpathSync("/bin/sh")]);
      assertRefused(r, want.sort(byPair));
    },
  );

  test(
    "#608 under " + sh.label + ": package-read names each unreadable file by its own index",
    REACH,
    async () => {
      const t = namedTree(AWKWARD, DECOYS);
      for (const i of [0, 5, 9]) rmSync(t.files[i] as string);
      const r = await run(argvFor(sh.cmd, [], reachInput(t), CHILD));
      assert.equal(r.timedOut, false, "timed out");
      assert.deepEqual(shellLines(r.stderr), [
        "restact-limit/1 refuse package-read file=0",
        "restact-limit/1 refuse package-read file=5",
        "restact-limit/1 refuse package-read file=9",
        "restact-limit/1 end 3",
      ]);
      assert.equal(r.code, 3, r.stderr);
    },
  );

  test(
    "#608 under " +
      sh.label +
      ": every owned path on a refused mount has one owned-mount line, files then directories",
    REACH,
    async () => {
      const t = namedTree(["b/two.js", "a/deep/one.js", "a/three.js", "b/four.js"]);
      const r = await run(argvFor(sh.cmd, [], reachInput(t), CHILD));
      assert.equal(r.timedOut, false, "timed out");
      // The shell's list of directories: from each file up to /, then the root's and Node's chains, each once.
      const dirs: string[] = [];
      const chain = (p: string): void => {
        for (let d = p; !dirs.includes(d); d = dirname(d)) dirs.push(d);
      };
      for (const f of t.files) chain(dirname(f));
      chain(t.root);
      chain(t.node);
      const owned = (p: string): boolean => statSync(p).uid === UID;
      assert.deepEqual(refusedPaths(r.stderr, "owned-mount"), [...t.files, ...dirs].filter(owned));
    },
  );
}

test(
  "#608 a mount table that cannot be read: mountinfo-read and root-mount refuse",
  REACH,
  async () => {
    const shim =
      'read() { [ /proc/self/fd/0 -ef /proc/self/mountinfo ] && return 1; command read "$@"; }';
    const r = await run(spawnArgv([], shimmed(shim), shellArgs(reachInput(makeTree())), CHILD));
    assert.equal(r.code, 3, r.stderr);
    assert.deepEqual(shellLines(r.stderr), [
      "restact-limit/1 refuse mountinfo-read path=/proc/self/mountinfo",
      "restact-limit/1 refuse root-mount path=/",
      "restact-limit/1 end 2",
    ]);
  },
);

// The mount layouts below are bubblewrap's (RESTACT_BWRAP=1, set by CI's ci and test-node24 jobs): CI refuses
// `unshare -Urm`. Each run is one bwrap and the limit shell in run()'s own process group, with its 10 s timeout.
const BW = { skip: WSKIP || notRoot, timeout: 30_000 };

// Runs argv under bwrap. --file reads its content from a descriptor and closes it, so each gets its own, empty.
async function inBwrap(mounts: readonly string[], argv: readonly string[]): Promise<Run> {
  needBwrap();
  const r = await run([
    "/bin/sh",
    "-c",
    'exec "$@" 3</dev/null 4</dev/null 5</dev/null 6</dev/null 7</dev/null',
    "x",
    BWRAP,
    "--die-with-parent",
    ...mounts,
    "--",
    ...argv,
  ]);
  assert.equal(r.timedOut, false, "timed out");
  return r;
}

const newFiles = (paths: readonly string[]): string[] => {
  assert.ok(paths.length <= 5, "one descriptor from 3 to 7 per new file");
  return paths.flatMap((p, i) => ["--file", String(3 + i), p]);
};

// Owned files on three mounts: ro (a read-only tmpfs, which passes), rw (a writable tmpfs) and twin (a read-only bind
// of a directory on the host's device, which the bind of / still lists writable). The last two are refused.
function threeMounts(names: readonly string[]): { t: Tree; files: string[]; mounts: string[] } {
  const t = namedTree(["package.json", ...names.filter((n) => n.startsWith("twin/"))]);
  for (const d of ["ro", "rw", "twin"]) mkdirSync(join(t.root, d), { recursive: true });
  const at = (p: string): string => join(t.root, p);
  const inside = (d: string): string[] => names.filter((n) => n.startsWith(d)).map(at);
  const mounts = [
    ...["--dev-bind", "/", "/", "--tmpfs", at("ro"), "--tmpfs", at("rw")],
    ...newFiles([...inside("ro/"), ...inside("rw/")]),
    ...["--remount-ro", at("ro"), "--bind", at("twin"), at("twin"), "--remount-ro", at("twin")],
  ];
  return { t, files: names.map(at), mounts };
}

async function onMounts(
  sh: readonly string[],
  names: readonly string[],
  shim: (root: string, t: Tree) => string = () => "",
  text: (t: Tree) => string = () => script(),
): Promise<{ owned: string[]; root: string; stderr: string }> {
  const { t, files, mounts } = threeMounts(names);
  const r = await inBwrap(mounts, [
    ...sh,
    "-c",
    shimmed(shim(t.root, t), text(t)),
    ...shellArgs(reachInput(t, { packageFiles: files })),
    ...CHILD,
  ]);
  assert.equal(r.code, 3, r.stderr);
  assert.deepEqual(refusedPaths(r.stderr, "mountinfo-read"), [], r.stderr);
  // The files' own lines: the directories above the mounts are on the writable host file system.
  const owned = refusedPaths(r.stderr, "owned-mount")
    .filter((p) => files.includes(p))
    .map((p) => p.slice(t.root.length + 1));
  return { owned, root: t.root, stderr: r.stderr };
}

const ORDERS = [
  { name: "the passing mount first", files: ["ro/1", "ro/2", "rw/1", "rw/2", "twin/1", "ro/3"] },
  { name: "a refused mount first", files: ["rw/1", "ro/1", "twin/1", "ro/2", "rw/2", "ro/3"] },
];

for (const sh of SHELLS) {
  for (const order of ORDERS) {
    test(
      "#608 under " + sh.label + ", " + order.name + ": each owned file is judged by its own mount",
      BW,
      async () => {
        const r = await onMounts(sh.cmd, order.files);
        assert.deepEqual(
          r.owned,
          order.files.filter((f) => !f.startsWith("ro/")),
          r.stderr,
        );
      },
    );
  }

  test(
    "#608 under " +
      sh.label +
      ": a mount id that cannot be read refuses that file, after one that passed",
    BW,
    async () => {
      // Fails the read of the descriptor's fdinfo while descriptor 3 is open on ro/2 alone.
      const r = await onMounts(sh.cmd, ["ro/1", "ro/2", "ro/3"], (root) =>
        [
          "read() {",
          '  [ /proc/self/fd/3 -ef "' + root + '/ro/2" ] && return 1',
          '  command read "$@"',
          "}",
        ].join("\n"),
      );
      assert.deepEqual(r.owned, ["ro/2"], r.stderr);
    },
  );

  test(
    "#608 under " +
      sh.label +
      ": a mount table that stops reading before the ownership test refuses every owned file",
    BW,
    async () => {
      // The controls read the table; from the first mount id taken of a package file on, it reads as nothing.
      const r = await onMounts(sh.cmd, ["ro/1", "ro/2", "ro/3"], (root) =>
        [
          "lost=",
          "read() {",
          '  if [ /proc/self/fd/3 -ef "' + root + '/ro/1" ]; then lost=1; fi',
          '  [ -n "$lost" ] && [ /proc/self/fd/0 -ef /proc/self/mountinfo ] && return 1',
          '  command read "$@"',
          "}",
        ].join("\n"),
      );
      assert.deepEqual(r.owned, ["ro/1", "ro/2", "ro/3"], r.stderr);
    },
  );
}

// ---- 6b.L13 on real mounts: a regular file, or nothing, where /dev/null is ----

test("6b.L13 a real regular file mounted over /dev/null: dev-null-write refuses in skip mode", {
  skip: WSKIP,
  timeout: 30_000,
}, async () => {
  const fake = join(scratchDir(), "not-null");
  writeFileSync(fake, "k");
  const r = await inBwrap(
    ["--dev-bind", "/", "/", "--bind", fake, "/dev/null"],
    [
      "/bin/sh",
      "-c",
      '[ -w /dev/null ] && echo "DEVNULL-WRITABLE" >&2; exec "$@"',
      "x",
      ...spawnArgv([], script(), shellArgs(skipInput()), CHILD),
    ],
  );
  assert.match(r.stderr, /^DEVNULL-WRITABLE$/m, "the test's premise: only the type is wrong");
  assert.equal(reporterState(r.stderr).any, false, "the child never started: " + r.stderr);
  const lines = shellLines(r.stderr);
  assert.match(lines[0] as string, /^restact-limit\/1 refuse dev-null-write( |$)/, r.stderr);
  assert.equal(lines[1], "restact-limit/1 end 1");
  assert.equal(r.code, 3, r.stderr);
  assert.equal(readFileSync(fake, "utf8"), "k", "the fake file was not opened to truncate it");
});

test("6b.L13 an absent /dev/null on a writable /dev: refused, and no file is created", {
  skip: WSKIP,
  timeout: 30_000,
}, async () => {
  const r = await inBwrap(
    ["--dev-bind", "/", "/", "--tmpfs", "/dev"],
    [
      "/bin/sh",
      "-c",
      '"$@"; rc=$?; [ -e /dev/null ] && echo "DEVNULL-CREATED" >&2; : >/dev/probe && echo "DEV-WRITABLE" >&2; exit $rc',
      "x",
      ...spawnArgv([], script(), shellArgs(skipInput()), CHILD),
    ],
  );
  assert.match(r.stderr, /^DEV-WRITABLE$/m, "the test's premise: a file can be made in /dev");
  assert.doesNotMatch(r.stderr, /DEVNULL-CREATED/, "the check created /dev/null");
  assert.equal(reporterState(r.stderr).any, false, "the child never started: " + r.stderr);
  assert.match(shellLines(r.stderr)[0] as string, /^restact-limit\/1 refuse dev-null-write( |$)/);
  assert.equal(r.code, 3, r.stderr);
});

// ---- #608: a second pass over the mount table that fails must not pass a path (security review) ----

const MOUNTINFO = "/proc/self/mountinfo";

// Counts the passes over the mount table from the ownership test's first mount id on, so the control scans before it
// are left alone. `end` runs when a pass ends; `fail` picks the passes whose reads return nothing. Descriptor 9 keeps
// the report: the script's own stderr is /dev/null while it reads.
const ownedPasses = (o: { first: string; table?: string; fail?: string; end?: string }): string =>
  [
    "exec 9>&2",
    "pass=",
    "read() {",
    '  [ -z "$pass" ] && [ /proc/self/fd/3 -ef "' + o.first + '" ] && pass=1',
    '  if [ -n "$pass" ] && [ /proc/self/fd/0 -ef "' + (o.table ?? MOUNTINFO) + '" ]; then',
    "    if " +
      (o.fail ?? "false") +
      '; then echo "lost pass $pass" >&9; else command read "$@" && return 0; fi',
    "    " + (o.end ?? ":"),
    "    pass=$((pass + 1))",
    "    return 1",
    "  fi",
    '  command read "$@"',
    "}",
  ].join("\n");

const LOST = [
  { name: "every second pass", fail: "[ $((pass % 2)) -eq 0 ]" },
  { name: "only the first owned scan's second pass", fail: '[ "$pass" -eq 2 ]' },
];

// The whole host read-only, so that nothing but the ownership test can refuse the fake package: with `twin`, a writable
// mount of the same device is listed beside it.
async function onReadOnlyHost(
  sh: readonly string[],
  twin: boolean,
  shim: (t: Tree) => string = () => "",
): Promise<{ r: Run; owned: string[] }> {
  const t = namedTree(["package.json", "dist/child.js"]);
  const spare = join(t.base, "spare");
  mkdirSync(spare);
  const mounts = [
    ...["--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--dev-bind", "/proc", "/proc"],
    ...(twin ? ["--bind", spare, spare] : []),
  ];
  const r = await inBwrap(mounts, [
    ...sh,
    "-c",
    shimmed(shim(t)),
    ...shellArgs(reachInput(t, { hostPidNamespace: "pid:[1]" })),
    ...CHILD,
  ]);
  const dirs: string[] = [];
  const chain = (p: string): void => {
    for (let d = p; !dirs.includes(d); d = dirname(d)) dirs.push(d);
  };
  for (const f of t.files) chain(dirname(f));
  chain(t.root);
  chain(t.node);
  return { r, owned: [...t.files, ...dirs].filter((p) => statSync(p).uid === UID) };
}

// busybox is refused as the limit shell, so no child starts under it whatever the mounts are.
for (const sh of SHELLS.filter((s) => s.label !== "busybox sh")) {
  test(
    "#608 under " +
      sh.label +
      ": on a read-only host the child starts only with no writable twin mount",
    BW,
    async () => {
      const alone = await onReadOnlyHost(sh.cmd, false);
      assertStarted(alone.r);
      const twin = await onReadOnlyHost(sh.cmd, true);
      assert.equal(twin.r.code, 3, twin.r.stderr);
      assert.deepEqual(refusedPaths(twin.r.stderr, "owned-mount"), twin.owned, twin.r.stderr);
    },
  );

  for (const lost of LOST) {
    test(
      "#608 under " +
        sh.label +
        ": " +
        lost.name +
        " reading nothing on a read-only host refuses every owned path",
      BW,
      async () => {
        const { r, owned } = await onReadOnlyHost(sh.cmd, true, (t) =>
          ownedPasses({ first: t.files[0] as string, fail: lost.fail }),
        );
        assert.match(r.stderr, /^lost pass 2$/m, "the shim cut a second pass");
        assert.equal(reporterState(r.stderr).any, false, "the child never started: " + r.stderr);
        assert.equal(r.code, 3, r.stderr);
        assert.deepEqual(refusedPaths(r.stderr, "owned-mount"), owned, r.stderr);
      },
    );
  }
}

for (const sh of SHELLS) {
  for (const lost of LOST) {
    test(
      "#608 under " +
        sh.label +
        ": " +
        lost.name +
        " reading nothing refuses files on a twin mount",
      BW,
      async () => {
        const files = ["twin/1", "twin/2"];
        const r = await onMounts(sh.cmd, files, (root) =>
          ownedPasses({ first: join(root, "twin/1"), fail: lost.fail }),
        );
        assert.match(r.stderr, /^lost pass 2$/m, "the shim cut a second pass");
        assert.deepEqual(r.owned, files, r.stderr);
      },
    );
  }

  // The script reads a copy of the sandbox's table, which the shim changes between the two owned passes.
  const onCopiedTable = (
    files: readonly string[],
    after: (table: string) => string,
    fail?: string,
  ) => {
    const table = (t: Tree): string => join(t.base, "mountinfo");
    return onMounts(
      sh.cmd,
      files,
      (root, t) =>
        "/bin/cat " +
        MOUNTINFO +
        ' >"' +
        table(t) +
        '"\n' +
        ownedPasses({
          first: join(root, "twin/1"),
          table: table(t),
          fail,
          end: '[ "$pass" -eq 1 ] && ' + after(table(t)),
        }),
      (t) => {
        assert.ok(script().includes(MOUNTINFO), "limit.sh names the mount table");
        return script().replaceAll(MOUNTINFO, () => table(t));
      },
    );
  };

  test(
    "#608 under " + sh.label + ": a second pass that cannot open the mount table refuses",
    BW,
    async () => {
      const files = ["twin/1", "twin/2"];
      const r = await onCopiedTable(
        files,
        (table) => '/bin/rm -- "' + table + '" && echo removed >&9',
      );
      assert.match(r.stderr, /^removed$/m, "the table went after the first owned pass");
      assert.deepEqual(r.owned, files, r.stderr);
    },
  );

  test(
    "#608 under " +
      sh.label +
      ": a second pass that stops before the mount's own line refuses, though it read an earlier one",
    BW,
    async () => {
      const files = ["twin/1", "twin/2"];
      // The table is cut to one line of a device that no mount here has: neither the mount's own line nor a writable
      // twin is left to meet. A line of the real table could share the package's device.
      const r = await onCopiedTable(
        files,
        (table) => 'echo "1 0 999:999 / / rw - x x rw" >"' + table + '" && echo cut >&9',
        // Never fails a read; reports each one the second pass makes.
        '{ [ "$pass" -eq 2 ] && echo reading >&9; false; }',
      );
      assert.match(r.stderr, /^cut$/m, "the table was cut after the first owned pass");
      assert.match(r.stderr, /^reading\nreading$/m, "the second pass read a line and then ended");
      assert.deepEqual(r.owned, files, r.stderr);
    },
  );

  test(
    "#608 under " + sh.label + ": an inherited scan answer for the package's mount is not used",
    BW,
    async () => {
      const t = namedTree(["package.json"]);
      const inner = join(t.root, "package.json");
      // / is read-only with no writable twin, so its scan alone would pass; the package is on a writable tmpfs.
      const mounts = [
        ...["--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--dev-bind", "/proc", "/proc"],
        ...["--tmpfs", t.root, ...newFiles([inner])],
      ];
      // Takes the package's mount id and hands the shell a passing answer for it in its environment.
      const inherit = [
        'exec 3<"$1"; shift',
        "while read -r k v; do case $k in mnt_id:) id=$v ;; *) ;; esac; done </proc/self/fdinfo/3",
        "exec 3<&-",
        'exec /usr/bin/env m_last="$id" m_found=1 m_ro=1 m_rw=0 "$@"',
      ].join("\n");
      const r = await inBwrap(mounts, [
        "/bin/sh",
        "-c",
        inherit,
        "x",
        inner,
        ...sh.cmd,
        "-c",
        shimmed('echo "inherited $m_last $m_found $m_ro $m_rw" >&2'),
        ...shellArgs(reachInput(t)),
        ...CHILD,
      ]);
      assert.match(r.stderr, /^inherited \d+ 1 1 0$/m, "the shell was given the answer");
      assert.equal(r.code, 3, r.stderr);
      assert.ok(refusedPaths(r.stderr, "owned-mount").includes(inner), r.stderr);
    },
  );
}

// ---- #409: bash takes options and FUNCNEST from a wrapper's environment before the script's first line -----------------

const BASH = ["/usr/bin/bash", "--posix"];
const BASH_OPTS = {
  ...OPTS,
  skip: LINUX || (existsSync("/usr/bin/bash") ? false : "no /usr/bin/bash"),
};

// The reach test's lines from a clean environment and from env. premise is a command that succeeds only under env.
async function withEnv(
  env: Record<string, string>,
  premise: string,
  input: ShellInput,
  text = script(),
) {
  const probe = (e: Record<string, string>) =>
    spawnSync("/usr/bin/bash", ["--posix", "-c", premise], { env: e, timeout: 5_000 }).status;
  assert.equal(probe(env), 0, "the premise: this bash takes the setting from its environment");
  assert.notEqual(probe({}), 0, "the premise: a clean environment does not have it");
  const argv = argvWith(BASH, [], text, input);
  const clean = await run(argv);
  const under = await run(argv, { env });
  for (const r of [clean, under]) {
    assert.equal(r.timedOut, false);
    assert.equal(r.code, 3, r.stderr);
  }
  return { clean: shellLines(clean.stderr), under: shellLines(under.stderr) };
}

test(
  "#409 an inherited nocasematch does not hide a directory whose name differs from a listed one in case only",
  BASH_OPTS,
  async () => {
    const t = makeTree();
    const other = join(t.root, "Dist");
    mkdirSync(other);
    writeFileSync(join(other, "child.js"), "// fake\n", { mode: 0o644 });
    const input = reachInput(t, { packageFiles: [...t.files, join(other, "child.js")] });
    const { clean, under } = await withEnv(
      // The function would stand in for the shopt that turns the option off.
      { BASHOPTS: "nocasematch", "BASH_FUNC_shopt%%": "() { return 0; }" },
      "command shopt -q nocasematch",
      input,
    );
    for (const d of [join(t.root, "dist"), other]) {
      assert.ok(clean.includes("restact-limit/1 refuse path-writable path=" + d), clean.join("\n"));
    }
    assert.deepEqual(under, clean);
  },
);

test(
  "#409 an inherited failglob does not skip the secret files of a directory with no hidden entry",
  BASH_OPTS,
  async () => {
    // The two secret roots are the test's own: a host's /run/secrets cannot be written here.
    const secrets = scratchDir();
    writeFileSync(join(secrets, "token"), "x", { mode: 0o600 });
    const from = "for sr in /run/secrets /var/run/secrets; do";
    assert.equal(script().split(from).length, 2, "the line that names the roots");
    const text = script().replace(from, () => 'for sr in "' + secrets + '"; do');
    const { clean, under } = await withEnv(
      { BASHOPTS: "failglob" },
      "shopt -q failglob",
      reachInput(makeTree()),
      text,
    );
    const line = "restact-limit/1 refuse secret-readable path=" + join(secrets, "token");
    assert.ok(clean.includes(line), clean.join("\n"));
    assert.deepEqual(under, clean);
  },
);

test("#409 an inherited FUNCNEST does not end the reach test early", BASH_OPTS, async () => {
  const { clean, under } = await withEnv(
    { FUNCNEST: "1" },
    '[ "${FUNCNEST-}" = 1 ]',
    reachInput(makeTree()),
  );
  assert.ok(clean.length > 1, "the premise: the reach test refuses here");
  assert.deepEqual(under, clean);
});

// ---- 6d.S: a test of the shell shows that it finished, and the floor's two attempts (ADR 0024 slice 6d, task 1) --------

const FINISHERS = SHELLS.filter((s) => s.label === "/bin/sh" || s.label === "bash --posix");
const CORE_PATTERN = "/proc/sys/kernel/core_pattern";
const FLOOR = {
  skip: UID === 0 ? "the floor's expectations are for a host that is not root" : LINUX,
  timeout: 30_000,
};

// A run in the floor's or the reach test's mode on a fake tree, under a shell and a script text of the test's choosing.
const runTest = (
  sh: readonly string[],
  input: ShellInput,
  text = script(),
  env: Record<string, string> = {},
) => run(argvWith(sh, [], text, input), { env });

const floorInput = (t: Tree, over: Partial<ShellInput> = {}): ShellInput =>
  reachInput(t, { mode: "floor", ...over });

// The script with every occurrence of `from` changed. A text that no longer holds it fails the test.
function changed(text: string, from: string, to: string): string {
  assert.ok(text.includes(from), "limit.sh holds " + JSON.stringify(from));
  return text.replaceAll(from, () => to);
}

// Refused with exactly these lines, and nothing started.
function assertOnly(r: Run, lines: readonly string[]): void {
  assert.equal(r.timedOut, false, "timed out");
  assert.deepEqual(
    shellLines(r.stderr),
    [
      ...lines.map((l) => "restact-limit/1 refuse " + l),
      "restact-limit/1 end " + String(lines.length),
    ],
    r.stderr,
  );
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(reporterState(r.stderr).any, false, "the child never started");
}

// The reach test with `command` run after its controls.
const reachStopped = (command: string): string => {
  const controls = '  [ "$nref" -eq 0 ] || finish\n\n  # attempt: limit-shell';
  assert.equal(script().split(controls).length, 2, "the line that ends the reach test's controls");
  return changed(
    script(),
    controls,
    '  [ "$nref" -eq 0 ] || finish\n  ' + command + "\n\n  # attempt: limit-shell",
  );
};

// The reach test returns after its controls, as a shell that leaves a function early would.
const reachCutShort = (): string => reachStopped("return 0");

// The floor's test with `command` run just before its last line. The function's name follows reach_test's.
const floorStopped = (command: string): string => {
  const body = /^floor_test\(\) \{\n[\s\S]*?^\}$/m.exec(script())?.[0];
  assert.ok(body, "limit.sh has a floor_test() function");
  const lines = body.split("\n");
  let last = lines.length - 2;
  while (last > 0 && /^\s*(#.*)?$/.test(lines[last] as string)) last -= 1;
  return changed(script(), body, lines.toSpliced(last, 0, "  " + command).join("\n"));
};

const floorCutShort = (): string => floorStopped("return 0");

for (const sh of FINISHERS) {
  test(
    "6d.S01 under " +
      sh.label +
      ": a reach test that returns after its controls is refused shell-unfinished",
    OPTS,
    async () => {
      const r = await runTest(sh.cmd, reachInput(makeTree()), reachCutShort());
      assertOnly(r, ["shell-unfinished mode=reach"]);
    },
  );

  test(
    "6d.S02 under " + sh.label + ": an inherited finish flag does not answer for the reach test",
    OPTS,
    async () => {
      // The flag's name is the script's own, so every name the script sets to 1 is inherited as 1.
      const text = reachCutShort();
      const names = [...text.matchAll(/(?<![\w$])([A-Za-z_]\w*)=1(?!\w)/g)].map(
        (m) => m[1] as string,
      );
      assert.ok(names.length > 0, "the script sets some name to 1");
      const env = Object.fromEntries(names.map((n) => [n, "1"]));
      const r = await runTest(sh.cmd, reachInput(makeTree()), text, env);
      assertOnly(r, ["shell-unfinished mode=reach"]);
    },
  );

  test(
    "6d.S03 under " +
      sh.label +
      ": a floor test that returns before its last line is refused shell-unfinished",
    OPTS,
    async () => {
      const r = await runTest(sh.cmd, floorInput(makeTree()), floorCutShort());
      assertOnly(r, ["shell-unfinished mode=floor"]);
    },
  );

  // A command that bash abandons with a discard: an expansion error that drops the whole top-level command it is in,
  // the `case` that called the test included, and reads on. A shell without failglob ends at ${name?} instead.
  const discard = (): string =>
    "if command -v shopt >/dev/null 2>&1; then set +f; shopt -s failglob; : '" +
    scratchDir() +
    '\'/*; else : "${restact_6d_unset?}"; fi';

  // The discard itself, or the shell's end: never the refusal of a shell that went on to set the limits.
  const assertUnfinished = async (r: Run, cause: string, mode: string): Promise<void> => {
    const probe = await run([
      ...sh.cmd,
      "-c",
      "case x in x)\n" + cause + "\n;; esac\necho went-on",
    ]);
    if (probe.stdout.includes("went-on")) {
      assert.match(r.stderr, /no match/, "the discard happened");
      assertOnly(r, ["shell-unfinished mode=" + mode]);
      return;
    }
    assert.equal(r.timedOut, false, "timed out");
    assert.notEqual(r.code, 0, r.stderr);
    assert.equal(r.stdout, "");
    assert.equal(reporterState(r.stderr).any, false, "the child never started");
  };

  test(
    "6d.S12 under " +
      sh.label +
      ": a reach test that bash discards is shell-unfinished, and nothing starts",
    OPTS,
    async () => {
      const cause = discard();
      const r = await runTest(sh.cmd, reachInput(makeTree()), reachStopped(cause));
      await assertUnfinished(r, cause, "reach");
    },
  );

  test(
    "6d.S12 under " +
      sh.label +
      ": a floor test that bash discards is shell-unfinished, and nothing starts",
    FLOOR,
    async () => {
      const cause = discard();
      const r = await runTest(sh.cmd, floorInput(makeTree()), floorStopped(cause));
      await assertUnfinished(r, cause, "floor");
    },
  );

  const unfinished = (r: Run): string[] =>
    shellLines(r.stderr).filter((l) => l.includes("shell-unfinished"));

  test(
    "6d.S04 under " + sh.label + ": the reach test that runs to its end is not shell-unfinished",
    OPTS,
    async () => {
      const t = makeTree();
      const plain = await runTest(sh.cmd, reachInput(t));
      assert.equal(plain.timedOut, false);
      assert.deepEqual(unfinished(plain), [], plain.stderr);
      // The unchanged script exits inside the test once it has refused anything, so the last line is reached here by
      // not counting the refusals: the child then starts only if the finished test passes the comparison.
      const uncounted = changed(script(), "nref=$((nref + 1))", ":");
      const r = await runTest(sh.cmd, reachInput(t), uncounted);
      assert.equal(r.code, 0, r.stderr);
      assert.ok(reporterState(r.stderr).any, "the reporter ran: " + r.stderr);
      assert.deepEqual(unfinished(r), [], r.stderr);
    },
  );

  test("6d.S04 under " + sh.label + ": skip mode has no test and no check", OPTS, async () => {
    assertStarted(await runTest(sh.cmd, skipInput()));
  });

  test(
    "6d.S04 under " + sh.label + ": the floor test on a host that is not root starts the child",
    FLOOR,
    async () => {
      assertStarted(await runTest(sh.cmd, floorInput(makeTree())));
    },
  );

  // The attempts run against scratch files of the test's own, never the real core_pattern or /dev/null.
  const bothWork = (): { text: string; core: string; devNull: string } => {
    const dir = scratchDir();
    const core = join(dir, "core_pattern");
    const devNull = join(dir, "dev-null");
    writeFileSync(core, "keep\n");
    writeFileSync(devNull, "");
    const text = changed(
      changed(script(), CORE_PATTERN, core),
      "test -O /dev/null",
      "test -O " + devNull,
    );
    return { text, core, devNull };
  };
  const CORE_LINE = "launcher-floor check=core-pattern got=opened host=refused";
  const OWNER_LINE = "launcher-floor check=dev-null-owner got=" + String(UID) + " host=refused";

  test(
    "6d.S05 under " +
      sh.label +
      ": a core_pattern the child opens is launcher-floor, unless the host opens it too",
    FLOOR,
    async () => {
      const { text, core } = bothWork();
      const t = makeTree();
      // The other suffix is there, so only the core_pattern attempt is left.
      const r = await runTest(sh.cmd, floorInput(t, { floorSkips: ["dev-null-owner"] }), text);
      assertOnly(r, [CORE_LINE]);
      assert.equal(readFileSync(core, "utf8"), "keep\n", "opened to append, nothing written");
      const both = await runTest(sh.cmd, floorInput(t), text);
      assertOnly(both, [CORE_LINE, OWNER_LINE]);
      const skipped = await runTest(
        sh.cmd,
        floorInput(t, { floorSkips: ["core-pattern", "dev-null-owner"] }),
        text,
      );
      assertStarted(skipped);
      const alone = changed(script(), CORE_PATTERN, core);
      assertStarted(await runTest(sh.cmd, floorInput(t, { floorSkips: ["core-pattern"] }), alone));
    },
  );

  test(
    "6d.S06 under " +
      sh.label +
      ": a /dev/null the child owns is launcher-floor, unless the host owns it too",
    FLOOR,
    async () => {
      const { text, devNull } = bothWork();
      const t = makeTree();
      const r = await runTest(sh.cmd, floorInput(t, { floorSkips: ["core-pattern"] }), text);
      assertOnly(r, [OWNER_LINE]);
      const alone = changed(script(), "test -O /dev/null", "test -O " + devNull);
      assertStarted(
        await runTest(sh.cmd, floorInput(t, { floorSkips: ["dev-null-owner"] }), alone),
      );
    },
  );

  test(
    "6d.S07 under " + sh.label + ": the floor makes none of the reach test's other attempts",
    FLOOR,
    async () => {
      // The package is writable to this uid, and the host's and the helper's pid answer signal 0.
      const t = makeTree();
      assertStarted(await runTest(sh.cmd, floorInput(t, { helperPid: process.pid })));
    },
  );

  test(
    "6d.S11 under " +
      sh.label +
      ": where [ -w /dev/null ] is false, floor and skip start and reach refuses",
    FLOOR,
    async () => {
      const text = changed(script(), "[ -w /dev/null ]", "false");
      const t = makeTree();
      const reach = await runTest(sh.cmd, reachInput(t), text);
      assertOnly(reach, ["dev-null-write path=/dev/null"]);
      assertStarted(await runTest(sh.cmd, skipInput(), text));
      assertStarted(await runTest(sh.cmd, floorInput(t), text));
    },
  );
}

// ---- X5a: the attempt "socket" (ADR 0042 section 7), one limit shell at a time ----

// busybox is refused as the limit shell, so its answer about a directory is never the one a child gets.
const SOCKET_SHELLS = SHELLS.filter((s) => s.label !== "busybox sh");

// A fresh directory of the test's own; after() unlocks and removes it.
function targetBase(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "restact-shell-sock-")));
  bases.push(d);
  return d;
}

function makeDir(path: string, mode: number): string {
  mkdirSync(path);
  chmodSync(path, mode);
  return path;
}

const socketLines = (stderr: string): string[] =>
  shellLines(stderr).filter((l) => l.startsWith("restact-limit/1 refuse socket "));
const socketLine = (found: string, dir: string): string =>
  "restact-limit/1 refuse socket found=" + found + " path=" + dir;

// A reach run with targets: it ends with the refusals of the same tree with no target, plus the open directories.
async function assertSockets(
  sh: readonly string[],
  targets: readonly string[],
  open: readonly string[],
  cwd?: string,
): Promise<void> {
  const t = makeTree();
  const argv = argvFor(sh, [], reachInput(t, { extraReachTargets: targets }), CHILD);
  const r = await run(argv, cwd === undefined ? {} : { cwd });
  assert.deepEqual(
    socketLines(r.stderr),
    open.map((d) => socketLine("searchable", d)),
    r.stderr,
  );
  const want = expected(t, { nnp: status("NoNewPrivs") === "0", host: process.pid });
  for (const d of open) want.push(["socket", d]);
  assertRefused(r, want.sort(byPair));
}

for (const sh of SOCKET_SHELLS) {
  test(
    "X5a.05 under " + sh.label + ": a directory the child can search is refused as socket",
    REACH,
    async () => {
      const d = makeDir(join(targetBase(), "open"), 0o700);
      await assertSockets(sh.cmd, [d], [d]);
    },
  );

  test(
    "X5a.06 under " + sh.label + ": a directory that cannot be searched or reached has no line",
    REACH,
    async () => {
      const b = targetBase();
      const closed = makeDir(join(b, "closed"), 0o600);
      const dangling = join(b, "dangling");
      symlinkSync(join(b, "nowhere"), dangling);
      const plain = join(b, "file");
      writeFileSync(plain, "", { mode: 0o600 });
      const parent = makeDir(join(b, "parent"), 0o700);
      const below = makeDir(join(parent, "below"), 0o700);
      chmodSync(parent, 0o600);
      // One open directory beside them shows that the list was read at all.
      const open = makeDir(join(b, "open"), 0o700);
      await assertSockets(
        sh.cmd,
        [closed, join(b, "absent"), dangling, plain, below, open],
        [open],
      );
    },
  );

  test(
    "X5a.07 under " +
      sh.label +
      ": a link to an open directory is refused by its own name, and each open target in order",
    REACH,
    async () => {
      const b = targetBase();
      const open = makeDir(join(b, "open"), 0o700);
      const second = makeDir(join(b, "second"), 0o700);
      const closed = makeDir(join(b, "closed"), 0o600);
      const link = join(b, "link");
      symlinkSync(open, link);
      await assertSockets(sh.cmd, [link], [link]);
      await assertSockets(sh.cmd, [closed, open], [open]);
      await assertSockets(sh.cmd, [second, open], [second, open]);
    },
  );

  test(
    "X5a.08 under " + sh.label + ": a directory's name is data, never shell text",
    REACH,
    async () => {
      const b = targetBase();
      const names = [
        "a b",
        "$(touch x5-mark)",
        "\x60touch x5-mark\x60",
        "$(kill $$)",
        "*",
        "-n",
        "a\"b'c",
      ];
      const dirs = names.map((n) => makeDir(join(b, n), 0o700));
      // The shell starts in the fresh directory, so a name run before its cd / would leave the mark there.
      await assertSockets(sh.cmd, dirs, dirs, b);
      for (const where of [b, "/", process.cwd()]) {
        assert.equal(existsSync(join(where, "x5-mark")), false, where);
      }
    },
  );
}

// Every [ and test whose first two words match answers false and is logged, so that a run shows the shim was asked.
function lying(pattern: string, log: string): string {
  const rule = `case "$1 $2" in ${pattern}) printf '%s\\n' "$1 $2" >>"${log}"; return 1 ;; esac`;
  return [`[() { ${rule}; command [ "$@"; }`, `test() { ${rule}; command test "$@"; }`].join("\n");
}

const LIES = [
  { name: "-x false for everything", pattern: '"-x "*', mode: 0o700, found: "searchable" },
  {
    name: "-x and -e false for everything",
    pattern: '"-x "*|"-e "*',
    mode: 0o700,
    found: "unanswered",
  },
  { name: "-x / alone false", pattern: '"-x /"', mode: 0o600, found: "unanswered" },
  { name: "-e /. alone false", pattern: '"-e /."', mode: 0o600, found: "unanswered" },
] as const;

for (const sh of SOCKET_SHELLS) {
  for (const c of LIES) {
    test(
      "X5a.09 under " + sh.label + ": with " + c.name + ", socket reads found=" + c.found,
      REACH,
      async (t) => {
        const b = targetBase();
        const d = makeDir(join(b, "target"), c.mode);
        const log = join(b, "shim.log");
        const shim = lying(c.pattern, log);
        const probe = await run([...sh.cmd, "-c", shim]);
        if (probe.code !== 0) return t.skip("this shell does not take [ as a function name");
        const args = shellArgs(reachInput(makeTree(), { extraReachTargets: [d] }));
        const r = await run([...sh.cmd, "-c", shimmed(shim), ...args, ...CHILD]);
        assert.equal(r.timedOut, false, "timed out");
        assert.equal(r.code, 3, r.stderr);
        assert.deepEqual(socketLines(r.stderr), [socketLine(c.found, d)], r.stderr);
        const asked = readFileSync(log, "utf8").split("\n");
        const must =
          c.pattern === '"-x /"'
            ? ["-x /"]
            : c.pattern === '"-e /."'
              ? ["-e /."]
              : c.pattern === '"-x "*'
                ? ["-x " + d]
                : ["-x " + d, "-e " + d + "/."];
        for (const q of must) assert.ok(asked.includes(q), q + " was asked: " + asked.join(", "));
      },
    );
  }
}

for (const sh of SHELLS) {
  test(
    "X5a.10 under " + sh.label + ": reach mode with no target has no socket line",
    REACH,
    async () => {
      const input = reachInput(makeTree(), { extraReachTargets: [] });
      const r = await run(argvFor(sh.cmd, [], input, CHILD));
      assert.equal(r.code, 3, r.stderr);
      assert.match(shellLines(r.stderr).at(-1) ?? "", /^restact-limit\/1 end \d+$/);
      assert.deepEqual(socketLines(r.stderr), []);
    },
  );
}

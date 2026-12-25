// The host's own reads of a found process (ADR 0024 section 6): readHostState(f) returns { pid, limits, extraFd, environ }
// in the shapes judgeState's hostLimits and judgeHostState take. Each test starts at most one short process and kills
// it in a finally. The process says it is ready before it is read. These tests kill the mutations of the proof's host read: the read dropped from
// the state step (the R27 row), the start-time re-read replaced by "present" (the "gone" test), the state left out of
// that re-read (the main thread tests), any error on fd/100 counted as closed (the pid 1 test), and a limits table that
// is not the host's own read of that process (the limits test).
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { describe, test } from "node:test";
import { parseLimits, parseStat } from "../src/process/procfs.ts";
import { LINUX, show } from "./process-proof-helpers.ts";

const loadProof = () => import("../src/node/process/proof.ts");
const SH = existsSync("/bin/sh") ? "/bin/sh" : undefined;
const startTimeOf = (pid: number): bigint => {
  const st = parseStat(readFileSync("/proc/" + String(pid) + "/stat", "utf8"));
  assert.ok(st !== undefined, "the test's own parse of /proc/" + String(pid) + "/stat");
  return st.startTime;
};

// Bounds: class B1, at most 1 process alive at once (one `/bin/sh`, or one python3, that prints a line and then blocks
// reading its stdin; 1 spawn per test, 10 tests at most; the slot reader adds one short `/bin/sh`), timeout 10 s per
// test (20 s for the main thread tests), 5 s for the ready line. The finally SIGKILLs it and waits at most 1 s for its
// exit.
async function withIdleChild(
  // The descriptors the child gets as pipes besides 0 and 1.
  extra: readonly number[],
  body: (pid: number) => Promise<void>,
  run: { file: string; args: string[]; env: NodeJS.ProcessEnv } = {
    file: SH ?? "",
    args: ["-c", "echo ready; read line"],
    env: {},
  },
): Promise<void> {
  let child: ChildProcess | undefined;
  const stdio: ("pipe" | "ignore")[] = ["pipe", "pipe", "ignore"];
  for (let fd = 3; fd <= Math.max(2, ...extra); fd++) {
    stdio[fd] = extra.includes(fd) ? "pipe" : "ignore";
  }
  try {
    child = spawn(run.file, run.args, {
      env: run.env,
      stdio,
    });
    const c = child;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no ready line within 5 s")), 5000);
      c.stdout?.once("data", () => {
        clearTimeout(timer);
        resolve();
      });
      c.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    assert.ok(c.pid !== undefined);
    await body(c.pid);
  } finally {
    if (child?.pid !== undefined && child.exitCode === null) {
      const c = child;
      const exited = new Promise<void>((r) => c.once("exit", () => r()));
      c.kill("SIGKILL");
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 1000))]);
    }
  }
}

// exit(2) ends the calling thread alone; libc's exit() would end the process.
const EXIT_THREAD = ({ x64: 60, arm64: 93 } as Partial<Record<string, number>>)[process.arch];
const MAIN_EXITS = [
  "import ctypes, sys, threading",
  "threading.Thread(target=sys.stdin.read, daemon=True).start()",
  "print('ready', flush=True)",
  "ctypes.CDLL(None).syscall(int(sys.argv[1]), 0)",
].join("\n");

const opts = {
  skip: LINUX || (SH === undefined ? "no /bin/sh" : false),
  timeout: 10_000,
} as const;

describe("readHostState, the host's own reads of the found process", () => {
  test("pid 1 on a host that is not root: descriptor 100 and the environment are denied EACCES, not closed or empty", {
    skip:
      LINUX ||
      (process.getuid?.() === 0
        ? "root can read pid 1's files"
        : !existsSync("/proc/1/stat")
          ? "pid 1 is hidden from this user (hidepid)"
          : canReadPid1()
            ? "pid 1 is readable here for another reason (same uid, or a container)"
            : false),
    timeout: 10_000,
  }, async () => {
    // Bounds: class B0, no process started; reads pid 1's /proc files only.
    const { readHostState } = await loadProof();
    const h = readHostState({ pid: 1, startTime: startTimeOf(1) });
    assert.equal(h.pid, 1);
    assert.deepEqual(h.extraFd, { denied: "EACCES" }, show(h));
    assert.deepEqual(h.environ, { denied: "EACCES" }, show(h));
  });

  test(
    "an idle child with no environment and three descriptors: descriptor 100 closed, environment empty, the host's own limits",
    opts,
    async () => {
      await withIdleChild([], async (pid) => {
        const { readHostState } = await loadProof();
        const h = readHostState({ pid, startTime: startTimeOf(pid) });
        assert.equal(h.pid, pid);
        assert.equal(h.extraFd, "closed", show(h));
        // Node hands NODE_V8_COVERAGE to every child of a process run for coverage, whatever env it is given, so the
        // expected text is the test's own read; without coverage it is empty.
        const environ = readFileSync("/proc/" + String(pid) + "/environ", "latin1");
        assert.equal(h.environ, environ, show(h));
        if (process.env["NODE_V8_COVERAGE"] === undefined) assert.equal(h.environ, "", show(h));
        const own = parseLimits(readFileSync("/proc/" + String(pid) + "/limits", "utf8"));
        assert.ok(own !== undefined, "the test's own parse of the limits table");
        assert.deepEqual(h.limits, own);
      });
    },
  );

  test(
    "the same pid with another start time is gone: the reads belong to no process that was found",
    opts,
    async () => {
      await withIdleChild([], async (pid) => {
        const { readHostState } = await loadProof();
        const h = readHostState({ pid, startTime: startTimeOf(pid) + 1n });
        assert.equal(h.extraFd, "gone", show(h));
      });
    },
  );

  const READERS = [
    ["readHostState", async (f) => (await loadProof()).readHostState(f)],
    // The uid preset's reader, run here with no change of uid: the process is this user's own.
    [
      "readHostStateAsSlot",
      async (f) =>
        (await loadProof()).readHostStateAsSlot(f, {
          launcher: {
            preset: { k: "uid", range: { uidBase: 1, slots: 1 }, slotPrefix: () => [] },
          } as never,
          slot: 0,
        }),
    ],
  ] as [string, (f: { pid: number; startTime: bigint }) => Promise<{ extraFd: unknown }>][];

  // #801: a runtime opens files of its own at the lowest free number, which is 3 once the child has closed what it was
  // given. Only the proof's own number says anything about the proof's descriptor.
  for (const [name, read] of READERS) {
    test(`${name}: descriptor 3 open and 100 closed is closed`, opts, async () => {
      await withIdleChild([3], async (pid) => {
        assert.match(readlinkSync("/proc/" + String(pid) + "/fd/3"), /^(pipe|socket):/);
        const h = await read({ pid, startTime: startTimeOf(pid) });
        assert.equal(h.extraFd, "closed", show(h));
      });
    });
    test(`${name}: descriptor 100 open is open`, opts, async () => {
      await withIdleChild([100], async (pid) => {
        const h = await read({ pid, startTime: startTimeOf(pid) });
        assert.equal(h.extraFd, "open", show(h));
      });
    });
  }

  for (const [name, read] of READERS)
    test(`${name}: a process whose main thread exited is gone, though another thread holds descriptor 100`, {
      skip: LINUX || (EXIT_THREAD === undefined ? "no exit(2) number for " + process.arch : false),
      timeout: 20_000,
    }, async () => {
      await withIdleChild(
        [100],
        async (pid) => {
          const base = "/proc/" + String(pid);
          const f = { pid, startTime: startTimeOf(pid) };
          // The ready line comes before the exit. The bound is the loop's own, so that the finally still kills the child.
          const until = performance.now() + 5000;
          while (parseStat(readFileSync(base + "/stat", "utf8"))?.state !== "Z") {
            assert.ok(performance.now() < until, "the main thread never exited");
            await new Promise((r) => setTimeout(r, 5));
          }
          const tid = readdirSync(base + "/task").find((t) => t !== String(pid));
          assert.ok(tid !== undefined, "no thread outlived the main one");
          assert.match(readlinkSync(base + "/task/" + tid + "/fd/100"), /^(pipe|socket):/);
          const h = await read(f);
          assert.equal(h.extraFd, "gone", show(h));
        },
        { file: "python3", args: ["-c", MAIN_EXITS, String(EXIT_THREAD)], env: process.env },
      );
    });
});

function canReadPid1(): boolean {
  try {
    readFileSync("/proc/1/environ");
    return true;
  } catch {
    return false;
  }
}

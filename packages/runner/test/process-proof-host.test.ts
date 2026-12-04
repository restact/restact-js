// The host's own reads of a found process (ADR 0024 section 6): readHostState(f) returns { pid, limits, fd3, environ }
// in the shapes judgeState's hostLimits and judgeHostState take. Each test starts at most one short process and kills
// it in a finally. These tests kill the mutations of the proof's host read: the read dropped from the state step (the
// R27 row), the start-time re-read replaced by "present" (the "gone" test), any error on fd/3 counted as closed (the
// pid 1 test), and a limits table that is not the host's own read of that process (the limits test).
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { parseLimits, parseStat } from "../src/process/procfs.ts";
import { LINUX, show } from "./process-proof-helpers.ts";

const loadProof = () => import("../src/node/process/proof.ts");
const SLEEP = ["/usr/bin/sleep", "/bin/sleep"].find((p) => existsSync(p));
const startTimeOf = (pid: number): bigint => {
  const st = parseStat(readFileSync("/proc/" + String(pid) + "/stat", "utf8"));
  assert.ok(st !== undefined, "the test's own parse of /proc/" + String(pid) + "/stat");
  return st.startTime;
};

// Bounds: class B1, at most 1 process alive at once (one `sleep 30`; 1 spawn per test, 4 tests at most), timeout 10 s
// per test. The finally SIGKILLs it and waits at most 1 s for its exit.
async function withSleeper(
  stdio: ("ignore" | "pipe")[],
  body: (pid: number) => Promise<void>,
): Promise<void> {
  assert.ok(SLEEP !== undefined, "sleep is installed");
  let child: ChildProcess | undefined;
  try {
    child = spawn(SLEEP, ["30"], { env: {}, stdio });
    const c = child;
    await new Promise<void>((resolve, reject) => {
      c.once("spawn", () => resolve());
      c.once("error", reject);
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

const opts = {
  skip: LINUX || (SLEEP === undefined ? "no sleep at /usr/bin/sleep or /bin/sleep" : false),
  timeout: 10_000,
} as const;

describe("readHostState, the host's own reads of the found process", () => {
  test("pid 1 on a host that is not root: descriptor 3 and the environment are denied EACCES, not closed or empty", {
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
    assert.deepEqual(h.fd3, { denied: "EACCES" }, show(h));
    assert.deepEqual(h.environ, { denied: "EACCES" }, show(h));
  });

  test(
    "a sleeper with no environment and stdio ignored: descriptor 3 closed, environment empty, the host's own limits",
    opts,
    async () => {
      await withSleeper(["ignore", "ignore", "ignore"], async (pid) => {
        const { readHostState } = await loadProof();
        const h = readHostState({ pid, startTime: startTimeOf(pid) });
        assert.equal(h.pid, pid);
        assert.equal(h.fd3, "closed", show(h));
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
      await withSleeper(["ignore", "ignore", "ignore"], async (pid) => {
        const { readHostState } = await loadProof();
        const h = readHostState({ pid, startTime: startTimeOf(pid) + 1n });
        assert.equal(h.fd3, "gone", show(h));
      });
    },
  );

  test("a fourth stdio set to a pipe: descriptor 3 is open", opts, async () => {
    await withSleeper(["ignore", "ignore", "ignore", "pipe"], async (pid) => {
      const { readHostState } = await loadProof();
      const h = readHostState({ pid, startTime: startTimeOf(pid) });
      assert.equal(h.fd3, "open", show(h));
    });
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

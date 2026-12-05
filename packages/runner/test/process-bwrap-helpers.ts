// Shared by the bubblewrap tests that run the limit shell as the real argv's command and no Node (process-bwrap-start.test.ts
// 6b.C06 and 6b.C08, process-reach-bwrap.test.ts 6b.L01 to 6b.L10): the RESTACT_BWRAP gate, the binary check, a plain
// child_process run with the status descriptor as a pipe, and the test's own end of what a run started. None of it uses
// code under test for the end, so a broken launcher cannot hide a leftover process.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { BWRAP, INSIDE, parseStatusStream, type SystemLayout } from "../src/process/bubblewrap.ts";
import { parseStat } from "../src/process/procfs.ts";
import { holders, LINUX, sleep } from "./process-proof-helpers.ts";

export const W = process.env.RESTACT_BWRAP === "1";
export const WSKIP =
  process.platform !== "linux"
    ? LINUX
    : W
      ? false
      : "set RESTACT_BWRAP=1: this test starts the real bubblewrap; it runs in CI's ci job and, on a development machine, only by the scope lines in this file's header";

export const needBwrap = (): void =>
  assert.ok(
    existsSync(BWRAP),
    "RESTACT_BWRAP=1 needs " + BWRAP + " (a missing binary fails here, not skips)",
  );

export async function layoutOf(): Promise<SystemLayout> {
  return (await import("../src/node/process/bubblewrap.ts")).readSystemLayout();
}

export const startOf = (pid: number): bigint | undefined => {
  try {
    return parseStat(readFileSync("/proc/" + String(pid) + "/stat", "utf8"))?.startTime;
  } catch {
    return undefined;
  }
};

export const limitShell = (): string =>
  readFileSync(new URL("../src/node/process/limit.sh", import.meta.url), "utf8");

export const REPORTER_INSIDE = INSIDE.root + "/test/fixtures/process/reporter.sh";

// A plain child_process run of an argv with the status descriptor as a pipe: for the W1 tests, which start no Node.
export type Ran = {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  status: string; // descriptor 4
  timedOut: boolean;
  // With a marker: the pids that still carried it more than 1 s after the end, each checked by start time.
  left: string[];
};

// With a marker (a string that is in the run's argv, so in the command line of the outer, the init and the shell), the run
// ends as follows: SIGKILL to the init by start time (its pid is the status stream's child-pid, its start time read when
// the pid first appears), SIGKILL to the group, then a wait of at most 1 s for each process that carried the marker, by
// start time. What is still there is signalled by pid after its start time is read again, and is reported in left.
export async function runArgv(argv: readonly string[], o: { marker?: string } = {}): Promise<Ran> {
  const [cmd, ...args] = argv;
  assert.ok(cmd, "an argv");
  const cap = 65_536;
  const child = spawn(cmd, args, {
    cwd: "/",
    env: {},
    detached: true,
    stdio: ["ignore", "pipe", "pipe", "ignore", "pipe"],
    shell: false,
  });
  const pid = child.pid;
  const kill = (): void => {
    if (pid === undefined || pid <= 1) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group is gone.
    }
  };
  let init: { pid: number; start: bigint } | undefined;
  let ran: Ran | undefined;
  try {
    ran = await new Promise<Ran>((resolve, reject) => {
      const bufs: Record<string, Buffer[]> = { out: [], err: [], status: [] };
      const sizes: Record<string, number> = { out: 0, err: 0, status: 0 };
      const text = (n: string) => Buffer.concat(bufs[n] as Buffer[]).toString("utf8");
      const take = (name: string) => (d: Buffer) => {
        if ((sizes[name] as number) >= cap) return;
        (bufs[name] as Buffer[]).push(d);
        sizes[name] = (sizes[name] as number) + d.length;
        if (name === "status" && init === undefined) {
          const s = parseStatusStream(text("status"));
          const start = s.k === "ok" && s.childPid !== undefined ? startOf(s.childPid) : undefined;
          if (s.k === "ok" && s.childPid !== undefined && start !== undefined) {
            init = { pid: s.childPid, start };
          }
        }
      };
      child.stdout?.on("data", take("out"));
      child.stderr?.on("data", take("err"));
      (child.stdio[4] as NodeJS.ReadableStream | null)?.on("data", take("status"));
      let timedOut = false;
      // 8 s, under the W1 test's 10 s.
      const timer = setTimeout(() => {
        timedOut = true;
        killInit(init);
        kill();
      }, 8_000);
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({
          code,
          signal,
          stdout: text("out"),
          stderr: text("err"),
          status: text("status"),
          timedOut,
          left: [],
        });
      });
    });
    return ran;
  } finally {
    const left = await endRun(o.marker, init, kill);
    if (ran) ran.left = left;
    else if (left.length > 0) console.error("left after the kill, signalled by pid:", left);
  }
}

// The init is signalled by pid only while its start time still matches, so a reused pid is never hit.
function killInit(init: { pid: number; start: bigint } | undefined): void {
  if (init === undefined || init.pid <= 1 || startOf(init.pid) !== init.start) return;
  try {
    process.kill(init.pid, "SIGKILL");
  } catch {
    // Gone between the check and the signal.
  }
}

async function endRun(
  marker: string | undefined,
  init: { pid: number; start: bigint } | undefined,
  kill: () => void,
): Promise<string[]> {
  const seen: { pid: number; start: bigint }[] = [];
  if (marker !== undefined) {
    for (const p of holders(marker)) {
      const start = startOf(p);
      if (start !== undefined) seen.push({ pid: p, start });
    }
  }
  killInit(init);
  kill();
  const alive = (p: { pid: number; start: bigint }) => startOf(p.pid) === p.start;
  const deadline = Date.now() + 1_000;
  let left = seen.filter(alive);
  while (left.length > 0 && Date.now() < deadline) {
    await sleep(20);
    left = left.filter(alive);
  }
  for (const p of left) {
    if (p.pid > 1 && alive(p)) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        // Gone between the check and the signal.
      }
    }
  }
  return left.map((p) => String(p.pid));
}

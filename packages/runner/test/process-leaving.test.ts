// #672: the end of a test tells a process that was killed and is still leaving from one that survived. The pure
// judgement and the loop (fake scan, clock and sleep, so no real D state is needed), then what the kernel reports for real
// processes of this user: 672.08 and 672.11 start 1 sleep each, 672.09 2 processes, each gone by itself within about
// 5 s and ended in a finally. 672.11 is the order of the sandbox end (process-bwrap-helpers.ts): read, then signal.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { test } from "node:test";
import type { Spawned } from "../src/node/process/spawn.ts";
import { endAll } from "./process-bwrap-helpers.ts";
import { judgeLeaving, type Leftover, readLeftover, waitGone } from "./process-leaving.ts";
import { LINUX, sleep } from "./process-proof-helpers.ts";

const NONE = "0000000000000000";
const KILL = "0000000000000100";
const TERM = "0000000000004000";

const at = (state: string, shdPnd = KILL, o: Partial<Leftover> = {}): Leftover => ({
  pid: 10,
  start: "500",
  comm: "sleep",
  state,
  sigPnd: NONE,
  shdPnd,
  wchan: "folio_wait_bit",
  ...o,
});
const other = (state: string, shdPnd = KILL) => at(state, shdPnd, { pid: 11 });

test("672.01 B1: a D leftover is excused by SIGKILL pending on the process", () => {
  assert.equal(judgeLeaving([at("D")]), true);
  // The CI case: two holders in D, both killed.
  assert.equal(judgeLeaving([at("D"), other("D")]), true);
  // The kill bit among others.
  assert.equal(judgeLeaving([at("D", "0000000000004100")]), true);
  for (const s of ["S", "Z"])
    assert.equal(judgeLeaving([at("D"), other(s)]), true, s + " beside D");
});

test("672.02 B1: anything not killed and not leaving is never excused", () => {
  const no: [string, Leftover[]][] = [
    ["nothing", []],
    ["D, no signal", [at("D", NONE)]],
    ["D, another signal", [at("D", TERM)]],
    // A thread's own mask is no proof: an exec by another thread sets the bit there with nothing killed.
    ["D, the bit in SigPnd alone", [at("D", NONE, { sigPnd: KILL })]],
    ["D killed beside S not killed", [at("D"), other("S", NONE)]],
    ["D killed beside D not killed", [at("D"), other("D", NONE)]],
    ["S alone", [at("S")]],
    ["all Z", [at("Z"), other("Z")]],
    ...["R", "t", "T", "X", "unreadable", "unparsed", "?"].map((s): [string, Leftover[]] => [
      s + " beside D",
      [at("D"), other(s)],
    ]),
    ["ShdPnd unread", [at("D", "?", { sigPnd: KILL })]],
  ];
  for (const [name, left] of no) assert.equal(judgeLeaving(left), false, name);
});

// waitGone on a clock that only sleep() moves; scanAt gives what is there at a time, and at the n-th scan made then.
async function run(scanAt: (ms: number, n: number) => Leftover[]) {
  let now = 0;
  let last = -1;
  let n = 0;
  const printed: string[] = [];
  const scan = () => {
    n = now === last ? n + 1 : 1;
    last = now;
    return scanAt(now, n);
  };
  const left = await waitGone(scan, {
    now: () => now,
    sleep: async (ms) => {
      assert.equal(ms, 20);
      now += ms;
      assert.ok(now <= 10_000, "the wait is bounded");
    },
    print: (l) => printed.push(l),
  });
  return { left, printed, ms: now };
}

test("672.03 B1: gone within 1 s passes and prints nothing", async () => {
  assert.deepEqual(await run((ms) => (ms < 900 ? [at("S", NONE)] : [])), {
    left: [],
    printed: [],
    ms: 900,
  });
});

test("672.04 B1: a killed process in D that leaves at 1,470 ms passes, and one line names it and the time", async () => {
  const r = await run((ms) => (ms < 1_470 ? [at("D"), other("D")] : []));
  assert.deepEqual(r.left, []);
  assert.equal(r.ms, 1_480);
  assert.equal(r.printed.length, 1);
  assert.match(r.printed[0] as string, /pid 10 .*sleep.*pid 11 .*1480 ms/);
  assert.doesNotMatch(r.printed[0] as string, /\n/);
});

test("672.05 B1: a process nothing killed fails at 1 s", async () => {
  const left = [at("D"), other("S", NONE)];
  assert.deepEqual(await run(() => left), { left, printed: [], ms: 1_000 });
});

test("672.06 B1: in the extra wait a new process, a reused pid, a lost kill or a stopped one fails at once", async () => {
  const cases: [string, Leftover[]][] = [
    ["a new pid", [at("D"), other("D")]],
    ["a reused pid", [at("D", KILL, { start: "501" })]],
    ["no kill pending", [at("D", NONE)]],
    ["stopped", [at("T")]],
    ["traced", [at("t")]],
    ["unreadable", [at("unreadable", "?", { sigPnd: "?" })]],
  ];
  for (const [name, later] of cases) {
    const r = await run((ms) => (ms < 1_500 ? [at("D")] : later));
    assert.deepEqual(r, { left: later, printed: [], ms: 1_500 }, name);
  }
});

test("672.07 B1: a killed process that never leaves fails 5 s after the judgement, with its diagnostics", async () => {
  // It wakes and runs its exit (R), then is a zombie: still the same killed process, so still waited for, but not for
  // longer.
  const r = await run((ms) => [at(ms < 2_000 ? "D" : ms < 3_000 ? "R" : "Z")]);
  assert.equal(r.ms, 6_000);
  assert.deepEqual(r.printed, []);
  assert.deepEqual(r.left, [
    {
      pid: 10,
      start: "500",
      comm: "sleep",
      state: "Z",
      sigPnd: NONE,
      shdPnd: KILL,
      wchan: "folio_wait_bit",
    },
  ]);
});

test("672.10 B1: one empty scan is not an end: the scan made at once after it must be empty too", async () => {
  // A chain of forks can move on while /proc is listed, so that one listing shows none of it.
  const next = [at("S", NONE, { pid: 12 })];
  for (const [name, when] of [
    ["at the first scan", 0],
    ["within the first second", 400],
  ] as const) {
    const r = await run((ms, n) => (ms < when ? [at("S", NONE)] : n === 1 ? [] : next));
    assert.deepEqual(r, { left: next, printed: [], ms: when }, name);
  }
  // In the extra wait the second finding fails at once, the excused process included.
  for (const again of [next, [at("D")]]) {
    const r = await run((ms, n) => (ms < 1_500 ? [at("D")] : n === 1 ? [] : again));
    assert.deepEqual(r, { left: again, printed: [], ms: 1_500 });
  }
  // Both empty passes, after exactly two scans.
  let scans = 0;
  assert.deepEqual(
    await run(() => {
      scans++;
      return [];
    }),
    { left: [], printed: [], ms: 0 },
  );
  assert.equal(scans, 2);
});

test("672.11 B1: the sandbox end reads a survivor's signals before it signals it by pid", {
  skip: process.platform !== "linux" ? LINUX : false,
  timeout: 10_000,
}, async () => {
  // The id is a second, tiny interval of the sleep, so its command line holds what endAll searches for.
  const id = "0.000" + String(randomInt(1e11, 1e12));
  const child = spawn("sleep", ["5", id], { stdio: "ignore" });
  const exited = new Promise<NodeJS.Signals | null>((r) => child.once("exit", (_c, s) => r(s)));
  try {
    assert.ok(child.pid !== undefined);
    let groupKills = 0;
    // A group kill that does nothing leaves a survivor, which only the signal by pid ends.
    const spawned = { id, killGroup: () => void groupKills++ } as unknown as Spawned;
    const left = await endAll([{ spawned }]);
    assert.equal(groupKills, 1, "the group kill that does nothing was called");
    assert.equal(left.length, 1, "the survivor is reported: " + String(left));
    assert.match(
      left[0] as string,
      new RegExp("^pid " + String(child.pid) + " .*comm sleep,.* ShdPnd 0000000000000000,"),
    );
    assert.equal(await exited, "SIGKILL", "endAll's own signal ended it");
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
});

const skip = process.platform !== "linux" ? LINUX : false;
const killed = (l: Leftover): boolean => (BigInt("0x" + l.shdPnd) & 0x100n) !== 0n;
const scanOf = (pid: number) => (): Leftover[] => {
  const l = readLeftover(pid);
  return l === undefined ? [] : [l];
};

test("672.08 B1: a sleep nothing killed is read as not killed and fails at about 1 s", {
  skip,
  timeout: 10_000,
}, async () => {
  const child = spawn("/bin/sleep", ["5"], { stdio: "ignore" });
  const exited = new Promise((r) => child.once("exit", r));
  try {
    assert.ok(child.pid !== undefined);
    const from = performance.now();
    const left = await waitGone(scanOf(child.pid));
    const ms = performance.now() - from;
    assert.equal(left.length, 1);
    const [l] = left as [Leftover];
    assert.equal(l.pid, child.pid);
    assert.equal(l.comm, "sleep");
    assert.match(l.start, /^[0-9]+$/);
    assert.match(l.sigPnd, /^[0-9a-f]{16}$/);
    assert.match(l.shdPnd, /^[0-9a-f]{16}$/);
    assert.notEqual(l.wchan, "");
    assert.equal(killed(l), false);
    assert.ok(ms >= 990 && ms < 3_000, "about 1 s, took " + String(ms));
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  assert.equal(readLeftover(child.pid as number), undefined, "a reaped process is gone");
});

test("672.09 B1: a killed process its parent has not reaped reads as SIGKILL pending", {
  skip,
  timeout: 10_000,
}, async () => {
  // The shell becomes a sleep, which never reaps its child. The test kills the child only after that exec: a shell
  // would reap it.
  const parent = spawn("/bin/sh", ["-c", "sleep 5 & echo $!; exec sleep 3"], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const exited = new Promise((r) => parent.once("exit", r));
  try {
    const pid = await new Promise<number>((resolve, reject) => {
      parent.once("error", reject);
      parent.stdout?.once("data", (d: Buffer) => resolve(Number(d.toString().trim())));
    });
    assert.ok(Number.isInteger(pid) && pid > 1, "the killed child's pid");
    for (let i = 0; i < 50 && readLeftover(parent.pid as number)?.comm !== "sleep"; i++) {
      await sleep(20);
    }
    assert.equal(readLeftover(parent.pid as number)?.comm, "sleep");
    process.kill(pid, "SIGKILL");
    let l = readLeftover(pid);
    for (let i = 0; i < 50 && l?.state !== "Z"; i++) {
      await sleep(20);
      l = readLeftover(pid);
    }
    assert.equal(l?.state, "Z");
    assert.ok(l && killed(l), "SIGKILL pending: " + JSON.stringify(l));
  } finally {
    if (parent.pid !== undefined) {
      try {
        process.kill(-parent.pid, "SIGKILL");
      } catch {
        // The group is gone.
      }
    }
    await exited;
  }
});

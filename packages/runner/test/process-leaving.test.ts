// #672: the end of a test tells a process that was killed and is still leaving from one that survived. The pure judgement
// and the loop (fake scan, clock and sleep, so no real D state is needed), then what the kernel reports for real
// processes of this user: 672.08 starts 1 sleep, 672.09 2 processes, each gone by itself within 5 s and ended in
// a finally.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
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

test("672.01 B1: a D leftover is excused by SIGKILL pending on the thread or the process", () => {
  assert.equal(judgeLeaving([at("D")]), true, "ShdPnd");
  assert.equal(judgeLeaving([at("D", NONE, { sigPnd: KILL })]), true, "SigPnd");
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
    ["D killed beside S not killed", [at("D"), other("S", NONE)]],
    ["D killed beside D not killed", [at("D"), other("D", NONE)]],
    ["S alone", [at("S")]],
    ["all Z", [at("Z"), other("Z")]],
    ...["R", "t", "T", "X", "unreadable", "unparsed", "?"].map((s): [string, Leftover[]] => [
      s + " beside D",
      [at("D"), other(s)],
    ]),
    ["masks unread", [at("D", "?", { sigPnd: "?" })]],
    ["one mask unread", [at("D", KILL, { sigPnd: "?" })]],
  ];
  for (const [name, left] of no) assert.equal(judgeLeaving(left), false, name);
});

// waitGone on a clock that only sleep() moves; scanAt gives what is there at a time.
async function run(scanAt: (ms: number) => Leftover[]) {
  let now = 0;
  const printed: string[] = [];
  const left = await waitGone(() => scanAt(now), {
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

const skip = process.platform !== "linux" ? LINUX : false;
const killed = (l: Leftover): boolean =>
  ((BigInt("0x" + l.sigPnd) | BigInt("0x" + l.shdPnd)) & 0x100n) !== 0n;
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

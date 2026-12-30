// The end of a test: is every process it started gone, and if not, was what remains killed and only still leaving?
// Used by the range ends (process-uid-helpers.ts), the sandbox ends (process-bwrap-helpers.ts) and the tracked shells of
// process-reach-uid.test.ts. It is the test's own check, with none of the code under test.
//
// The rule: a scan every 20 ms, and empty within 1 s is done. At 1 s the leftovers are excused only if every one has
// SIGKILL pending (SigPnd or ShdPnd), every state is D, S or Z, and at least one is D. An excused set has at most 5 s more
// to go, and nothing else may join it. So a pass always means that nothing is left.
//
// Why a pending SIGKILL proves it: the bit stays set until the process is reaped, and a task that has it runs no further
// user instruction and cannot fork. In D it has only to leave the kernel sleep (a stalled disk can hold it there). A
// child that the kill missed, or a process nothing killed, has no pending SIGKILL. A traced or stopped process (t, T)
// can hold one while others live (issue 909), so it is never excused.
import { readFileSync } from "node:fs";
import { parseStat } from "../src/process/procfs.ts";
import { sleep } from "./process-proof-helpers.ts";

export type Leftover = {
  pid: number;
  start: string;
  comm: string;
  state: string;
  sigPnd: string;
  shdPnd: string;
  wchan: string;
};

// undefined is gone. Every other failure to read or parse gives a leftover with "?" or a state that is never excused.
export function readLeftover(pid: number): Leftover | undefined {
  const dir = "/proc/" + String(pid) + "/";
  const l: Leftover = {
    pid,
    start: "?",
    comm: "?",
    state: "unreadable",
    sigPnd: "?",
    shdPnd: "?",
    wchan: "?",
  };
  try {
    const status = readFileSync(dir + "status", "utf8");
    const stat = parseStat(readFileSync(dir + "stat", "utf8"));
    const field = (name: string) => new RegExp("^" + name + ":\\s*(\\S+)", "m").exec(status)?.[1];
    l.state = (stat && field("State")) ?? "unparsed";
    l.sigPnd = field("SigPnd") ?? "?";
    l.shdPnd = field("ShdPnd") ?? "?";
    if (stat) {
      l.start = String(stat.startTime);
      l.comm = stat.comm;
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return undefined;
  }
  try {
    l.wchan = readFileSync(dir + "wchan", "utf8") || "?";
  } catch {
    // Best effort.
  }
  return l;
}

export const describe = (l: Leftover): string =>
  `pid ${l.pid} (start ${l.start}, comm ${l.comm}, state ${l.state}, SigPnd ${l.sigPnd}, ShdPnd ${l.shdPnd}, wchan ${l.wchan})`;

export type Clock = {
  now(): number;
  sleep(ms: number): Promise<unknown>;
  print(line: string): void;
};
const REAL: Clock = { now: () => performance.now(), sleep, print: (l) => console.log(l) };

const SIGKILL_BIT = 0x100n;
// Both masks must read: an unread one excuses nothing.
function killPending(l: Leftover): boolean {
  const hex = /^[0-9a-f]+$/;
  if (!hex.test(l.sigPnd) || !hex.test(l.shdPnd)) return false;
  return ((BigInt("0x" + l.sigPnd) | BigInt("0x" + l.shdPnd)) & SIGKILL_BIT) !== 0n;
}

export const judgeLeaving = (left: readonly Leftover[]): boolean =>
  left.some((l) => l.state === "D") &&
  left.every((l) => ["D", "S", "Z"].includes(l.state) && killPending(l));

// After the judgement a process may run its exit (R, X) on the way out.
const stillLeaving = (l: Leftover): boolean =>
  ["D", "S", "Z", "R", "X"].includes(l.state) && killPending(l);
const identity = (l: Leftover): string => String(l.pid) + "@" + l.start;

// Resolves to [] when everything is gone, otherwise to what fails the end, as last scanned.
export async function waitGone(scan: () => Leftover[], clock: Clock = REAL): Promise<Leftover[]> {
  const from = clock.now();
  let left = scan();
  while (left.length > 0 && clock.now() - from < 1_000) {
    await clock.sleep(20);
    left = scan();
  }
  if (!judgeLeaving(left)) return left;
  const excused = new Map(left.map((l) => [identity(l), l]));
  const until = clock.now() + 5_000;
  while (clock.now() < until) {
    await clock.sleep(20);
    left = scan();
    if (left.length === 0) {
      clock.print(
        "killed, still leaving: " +
          [...excused.values()].map(describe).join("; ") +
          " took " +
          String(Math.round(clock.now() - from)) +
          " ms to go",
      );
      return [];
    }
    if (!left.every((l) => stillLeaving(l) && excused.has(identity(l)))) return left;
  }
  return left;
}

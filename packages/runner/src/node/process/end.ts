// The reads the end of a spawned process shares: a bounded wait, and the check that a pid is gone from /proc by its start
// time. The bubblewrap end and the uid end each use them (ADR 0024 section 8).

import { readFileSync } from "node:fs";
import { parseStat } from "../../process/procfs.ts";
import { END_POLL_MS, goneFrom, type ProcEntry } from "../../process/proof.ts";
import { errnoOf } from "./readings.ts";

type Found = Readonly<{ pid: number; startTime: bigint }>;

export const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const TIMED_OUT = Symbol("timed out");

// The value of p, or TIMED_OUT after ms; the timer is cleared on every path so it never outlives the call.
export async function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(
          () => {
            resolve(TIMED_OUT);
          },
          Math.max(0, ms),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The value of p, or undefined after ms, for a p that never resolves to undefined itself.
export async function withinOrUndefined<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  const r = await within(p, ms);
  return r === TIMED_OUT ? undefined : r;
}

export const readStatFile = (pid: number): string =>
  readFileSync("/proc/" + String(pid) + "/stat", "utf8");

// The pid's entry as the stat text gives it: undefined when the entry is absent (ENOENT, ESRCH), an entry without a
// start time for any other failed read or an unparseable text, which goneFrom does not take as absence.
export function statEntry(
  pid: number,
  read: (pid: number) => string,
): { entry: ProcEntry | undefined; state?: string } {
  try {
    const st = parseStat(read(pid));
    return st === undefined
      ? { entry: { pid } }
      : { entry: { pid, startTime: st.startTime }, state: st.state };
  } catch (e) {
    const code = errnoOf(e);
    return code === "ENOENT" || code === "ESRCH" ? { entry: undefined } : { entry: { pid } };
  }
}

// Resolves with the time the pid was seen gone (absent, or holding another start time), or undefined at the deadline.
export async function goneBy(
  f: Found,
  deadline: number,
  read: (pid: number) => string,
): Promise<number | undefined> {
  for (;;) {
    const { entry } = statEntry(f.pid, read);
    if (goneFrom(entry === undefined ? [] : [entry], f.pid, f.startTime)) return Date.now();
    if (Date.now() >= deadline) return undefined;
    await sleepMs(END_POLL_MS);
  }
}

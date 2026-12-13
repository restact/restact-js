// Shared by the bubblewrap preset's W tests (process-bwrap-start.test.ts, process-bwrap-end.test.ts): the gate, the
// loaders of the modules under test, one canary under the real launcherFor, and the test's own reads of /proc and its
// own end.
// The end (endAll, guarded) uses no code under test, so a broken end cannot hide a leftover process.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import type { HostFacts } from "../src/node/process/host.ts";
import type { Spawned, SpawnSpec, Started } from "../src/node/process/spawn.ts";
import { BWRAP, type SystemLayout } from "../src/process/bubblewrap.ts";
import type { Probe, Report } from "../src/process/frames.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { parseStat } from "../src/process/procfs.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { holders, hostFacts, LINUX, show, sleep } from "./process-proof-helpers.ts";

export const loadLaunchers = () => import("../src/node/process/launchers.ts");
export const loadSpawn = () => import("../src/node/process/spawn.ts");
export const loadBwrapHost = () => import("../src/node/process/bubblewrap.ts");
export const loadProof = () => import("../src/node/process/proof.ts");
export const spawnX = async (spec: SpawnSpec): Promise<Spawned> =>
  (await loadSpawn()).spawnChild(spec);

const W = process.env.RESTACT_BWRAP === "1";
export const WSKIP =
  process.platform !== "linux"
    ? LINUX
    : W
      ? false
      : "set RESTACT_BWRAP=1: this test starts the real bubblewrap; it runs in CI's ci and test-node24 jobs and, on a development machine, only by the scope lines in the test file's header";
export const W2 = { skip: WSKIP, timeout: 30_000 };
export const W1 = { skip: WSKIP, timeout: 10_000 };

// ---- one canary under the preset and the test's own end ----

export type Live = {
  spawned: Spawned;
  started: Started;
  host: HostFacts;
  spec: SpawnSpec;
  taken: number; // the report events already handed out
};

export const needBwrap = (): void =>
  assert.ok(
    existsSync(BWRAP),
    "RESTACT_BWRAP=1 needs " + BWRAP + " (a missing binary fails here, not skips)",
  );

export async function layoutOf(): Promise<SystemLayout> {
  return (await loadBwrapHost()).readSystemLayout();
}

// One canary under the preset: the real launcherFor, spawnChild and awaitStart, the pair the proof itself uses.
// helloMs shortens the hello wait (awaitStart's windowMs; its default is 10 s) for a test that expects the timeout.
export async function startOne(
  o: {
    taskLimit?: number;
    // The canary's RLIMIT_DATA; the default is the proof's least limit, 896 MiB.
    dataBytes?: number | "unlimited";
    mode?: "test" | "skip";
    helloMs?: number;
    // Arguments appended to the launcher's prefix, after bwrap's "--": a fixture that runs inside the sandbox before
    // the shell.
    afterDashes?: readonly string[];
  } = {},
): Promise<Live> {
  needBwrap();
  const host = await hostFacts();
  const checked = checkProcessOptions({});
  assert.equal(checked.reach, "test");
  const { launcherFor } = await loadLaunchers();
  const real = launcherFor(checked, host, await layoutOf());
  assert.ok(real.preset, "launcherFor gives the default options a preset launcher");
  const launcher =
    o.afterDashes === undefined ? real : { ...real, prefix: [...real.prefix, ...o.afterDashes] };
  const spec: SpawnSpec = {
    launcher,
    host,
    mode: o.mode ?? "test",
    dataBytes: o.dataBytes ?? CANARY_DATA,
    taskLimit: o.taskLimit ?? (checked.taskLimit as number),
    extraDescriptor: true,
  };
  const spawned = await spawnX(spec);
  const { awaitStart } = await loadSpawn();
  const started = awaitStart(spawned, host, o.helloMs === undefined ? {} : { windowMs: o.helloMs });
  return { spawned, started, host, spec, taken: 0 };
}

export async function until<T>(f: () => T | undefined, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v !== undefined) return v;
    if (Date.now() > deadline) assert.fail(what + " did not happen within " + String(ms) + " ms");
    await sleep(10);
  }
}

// The hello's pid, or a failure that carries what the host saw, so a refused user namespace names itself.
export async function readyPid(c: Live): Promise<number> {
  const o = await c.started.outcome;
  if (o.k !== "ready") {
    assert.fail(
      "the canary did not reach ready under the preset: " +
        show(o) +
        "; status " +
        show(c.spawned.statusNow()) +
        "; stderr " +
        JSON.stringify(c.spawned.stderrHead()),
    );
  }
  return o.pid;
}

export async function childPidOf(c: Live): Promise<number> {
  return until(
    () => {
      const s = c.spawned.statusNow();
      return s.k === "ok" ? s.childPid : undefined;
    },
    2_000,
    "a child-pid in the status stream",
  );
}

export async function ask(c: Live, p: Probe, ms = 10_000): Promise<Report> {
  const e = c.started.channel.probe(p);
  assert.ok(e.ok, "the probe encodes and is not outstanding");
  c.spawned.write(e.bytes);
  return until(
    () => {
      const bad = c.started.events.find((x) => x.k === "breach" || x.k === "not-started");
      assert.equal(bad, undefined, "no breach while a probe is out");
      const reports = c.started.events.filter((x) => x.k === "report");
      const r = reports[c.taken];
      if (r?.k !== "report") return undefined;
      c.taken += 1;
      return r.r;
    },
    ms,
    "an answer to the probe " + p.k,
  );
}

export const startOf = (pid: number): bigint | undefined => {
  try {
    return parseStat(readFileSync("/proc/" + String(pid) + "/stat", "utf8"))?.startTime;
  } catch {
    return undefined;
  }
};

// The test's own end, with none of the code under test: the snapshot, the group SIGKILL, the wait by start time.
export async function endAll(list: readonly { spawned: Spawned }[]): Promise<string[]> {
  const seen: { pid: number; start: bigint }[] = [];
  for (const c of list) {
    for (const pid of holders(c.spawned.id)) {
      const start = startOf(pid);
      if (start !== undefined) seen.push({ pid, start });
    }
  }
  for (const c of list) c.spawned.killGroup();
  const alive = (p: { pid: number; start: bigint }) => startOf(p.pid) === p.start;
  const deadline = Date.now() + 1_000;
  let left = seen.filter(alive);
  while (left.length > 0 && Date.now() < deadline) {
    await sleep(20);
    left = left.filter(alive);
  }
  for (const p of left) {
    if (alive(p)) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        // Gone between the check and the signal.
      }
    }
  }
  return left.map((p) => String(p.pid));
}

export async function guarded(live: Live[], body: () => Promise<void>): Promise<void> {
  let ok = false;
  try {
    await body();
    ok = true;
  } finally {
    const left = await endAll(live);
    if (ok) assert.deepEqual(left, [], "processes outlived the group SIGKILL by more than 1 s");
    else if (left.length > 0) console.error("left after the kill, signalled by pid:", left);
  }
}

// The init's pid when the status stream named one and the host's /proc agrees: its parent is the outer and its
// innermost NSpid is 1. Anything else gives undefined, so the SIGKILL below never reaches a pid that was reused.
function verifiedInit(c: { spawned: Spawned }): number | undefined {
  const s = c.spawned.statusNow();
  if (s.k !== "ok" || s.childPid === undefined) return undefined;
  try {
    const text = readFileSync("/proc/" + String(s.childPid) + "/status", "utf8");
    const ppid = /^PPid:\s+(\d+)$/m.exec(text)?.[1];
    const nspid = /^NSpid:\s+(.*)$/m.exec(text)?.[1]?.trim().split(/\s+/).at(-1);
    return ppid === String(c.spawned.pid) && nspid === "1" ? s.childPid : undefined;
  } catch {
    return undefined;
  }
}

// The test's own end of preset canaries, with none of the code under test: the init's SIGKILL (the pid verified
// against /proc just before the signal), then endAll's group SIGKILL and its wait of at most 1 s by start time.
export async function endInitFirst(list: readonly { spawned: Spawned }[]): Promise<string[]> {
  for (const c of list) {
    const pid = verifiedInit(c);
    if (pid === undefined) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone since the read.
    }
  }
  return endAll(list);
}

export async function guardedInitFirst(live: Live[], body: () => Promise<void>): Promise<void> {
  let ok = false;
  try {
    await body();
    ok = true;
  } finally {
    const left = await endInitFirst(live);
    if (ok) assert.deepEqual(left, [], "processes outlived the end by more than 1 s");
    else if (left.length > 0) console.error("left after the end, signalled by pid:", left);
  }
}

export type Sent = { pid: number; signal: string | number | undefined };

// Wraps process.kill and records every call. Each call passes through unless `passes` is given and refuses it, so a
// test names what may reach the kernel; signal 0 (an existence check) always passes. The self-check proves the wrapper
// is the one in place.
export function spyKills(passes?: (k: Sent) => boolean): { sent: Sent[]; restore: () => void } {
  const real = process.kill;
  const sent: Sent[] = [];
  process.kill = ((pid: number, signal?: string | number) => {
    sent.push({ pid, signal });
    if (signal !== 0 && passes !== undefined && !passes({ pid, signal })) return true;
    return real.call(process, pid, signal);
  }) as typeof process.kill;
  const restore = () => {
    process.kill = real;
  };
  // A failed self-check must not leave the wrapper installed.
  try {
    process.kill(process.pid, 0);
    assert.deepEqual(
      sent,
      [{ pid: process.pid, signal: 0 }],
      "the wrapper on process.kill records calls",
    );
  } catch (e) {
    restore();
    throw e;
  }
  sent.length = 0;
  return { sent, restore };
}

export async function scan(hello: readonly number[]) {
  return (await loadProof()).readProcEntries(hello);
}

export async function judge(c: Live, hello: number, entries: Awaited<ReturnType<typeof scan>>) {
  const { findChild } = await import("../src/process/proof.ts");
  const { judgeInit } = await import("../src/process/bubblewrap.ts");
  const node = findChild(entries, c.spawned.argv, hello);
  assert.equal(node.k, "one", "the canary is found once: " + show(node));
  if (node.k !== "one") throw new Error("unreachable");
  const childPid = await childPidOf(c);
  const init = judgeInit(entries, c.spawned.pid, childPid, node.pid);
  return { node, childPid, init };
}

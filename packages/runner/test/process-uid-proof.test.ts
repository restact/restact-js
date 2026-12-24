// Task 6c.6: the proof under the uid preset (ADR 0024 sections 4, 6 and 7, slice 6c). Ids 6c.R03 to 6c.R08 and 6c.R15 to 6c.R17
// name the cases; each test name starts with its id and class. The pure tests of this task (6c.R01, 6c.R02, 6c.R09 to
// 6c.R14 and 6c.R18 to 6c.R22) are in process-proof.test.ts and share this file's fixtures in process-uid-proof-helpers.ts.
// 6c.R23 to 6c.R25 are ungated tests of step 5's own checks (B1), in this file: 2 short processes, as this machine's own user.
//
// SAFETY. The K tests start slot processes under other uids and the helper, whose program calls kill(-1, SIGKILL). Each
// skips unless RESTACT_UID=1, and with it set calls needUid() first, which FAILS where a kill(-1) is not contained. The
// ungated run never sets RESTACT_UID. 6c.R15 to 6c.R17 also need RESTACT_PROOF_LIVE=1 (growers at 896 MiB). The K tests run
// by the orchestrator, by the lines of the design note's section 5 (patterns '^6c\.R0[4-8] ', '^6c\.R1[56] ',
// '^6c\.R17 '), and in CI's uid job (sudo, ubuntu-26.04). Nobody else sets either variable.
//
// 6c.R03 is class B1 and ungated: it calls prove with { launcher: "uid", uidBase: 65000 } as this machine's own user. The
// static checks reject (uid-capabilities) before the helper starts, so no helper and no canary spawns; the only process
// is the option probe's setpriv --version, which exits before any id changes. The test fails if onSpawn is called or if
// any spawn but that one goes out, and skips with a reason when it is uid 0 or when its own CapEff, CapPrm, CapInh or
// CapAmb holds CAP_SETUID or CAP_SETGID, by the guard of process-uid-host.test.ts (setprivSkip, in
// process-uid-helpers.ts).
//
// K tests, at fixed counts, each with a finally that has the helper kill each slot used, closes it, group-kills every
// spawned process still unreaped, waits at most 1 s, and scans the range itself (holdersOfRange, zombies included):
//  - 6c.R04 K3: step 5 as a function, reapUidSlot. 1 helper and 1 shell as slot 2 that leaves a sleep 30 (about 3
//    processes, each under 16 MiB), run twice (the real helper, then a helper that answers ok and kills nothing). 30 s.
//  - 6c.R05 K2: 2 helpers, no canary (the slot prefix throws, so a pool that passes the scan stops at its first spawn).
//    The two startHelper calls wait for each other, so each scan sees the other's helper. 20 s.
//  - 6c.R06 K2: 1 shell as slot 1 that leaves a sleep 30, then 1 helper, no canary. 20 s.
//  - 6c.R07 K3: 1 helper and 1 canary, the control, which grows to its stop of 1120 MiB with no data limit (about 1.2
//    GiB resident in the 2 GiB container; the other canaries of the proof are group-killed at their spawn). 60 s.
//  - 6c.R08 K3 (1 helper, 1 canary that never grows, about 100 MiB, slot 0) and K1 (1 helper, at most 2 shells and the
//    short readers, each under 16 MiB, a stalled reader that burns CPU for at most 5 s). 30 s a test.
//  - 6c.R15 K4: 1 helper, 1 control as slot 0, stop 1120 MiB then a granted 64 MiB request: 1184 MiB. 6c.R16 K4: 2
//    growers at once, each stopped by growerStop 32 MiB short of 896 MiB, then refused one 64 MiB request; about 2.0 GiB
//    resident when it fails. 6c.R17 K4: the whole proof, at most 3 canaries alive at once (a check on onSpawn and each
//    exit), the peak R16's. The container gives 4 GiB without swap. 60 s, 60 s, 120 s.
//
// Choices where the note leaves room (current state):
//  - Step 5's function is reapUidSlot(i: { launcher, helper, slot, onSpawn? }): Promise<Refusal | undefined>, exported by
//    src/node/process/proof.ts. It starts one shell as the slot's uid by the launcher's slotPrefix (a spawnChild-style
//    start, so onSpawn sees it), which leaves a sleep 30 and exits; once the host has seen the shell exit it asks the helper
//    to kill the slot; within 1 s (END_WAIT_MS) a zombie of the slot's id is proof-reap, a live process of it proof-end with
//    check "uid" and its pid; otherwise it resolves undefined. It never closes the helper.
//  - Question 1, option b: readHostStateAsSlot(f: { pid, startTime }, o: { launcher, slot, timeoutMs? }): Promise<HostState>,
//    exported by src/node/process/proof.ts, returns what readHostState returns, in the same shapes (limits, extraFd, environ),
//    and makes the reads of /proc/<pid>/fd and environ by a process it starts with launcher.preset.slotPrefix(uidBase + slot)
//    then /bin/sh -c and a fixed text. The wire of that process: no standard input, an empty environment, its own
//    process group, standard output a pipe bounded to 256 bytes, standard error ignored, timeoutMs 5000 by default, and the
//    group SIGKILLed at the timeout. The limits row is the host's own read (0444, readable by the host). extraFd is "open",
//    "closed" or "gone" (the host re-reads the start time after, as readHostState does), and environ is the file's bytes
//    or at least one byte of it as a non-empty string (the tests assert empty or non-empty, never the text). A reader
//    that cannot run, times out, or prints anything else gives { denied: <errno string> } for extraFd and environ: a read that
//    cannot be made refuses (the ruling). No capability beyond the four is needed: the reader's uid is the canary's own.
//  - 6c.R07 kills the helper at the control's spawn, not at the first grower's: a proof that does not watch the helper would
//    let two growers run on to about 1.7 GiB. The note's "step exit" is the step a watched helper's end names; a kill
//    asked of a helper that is already gone names step "kill". The test accepts either.
//  - Not checked: NSS sources beyond files (issue 557) and setpriv's file chain (issue 558).
import assert from "node:assert/strict";
import cp, { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock, test } from "node:test";
import type { Launcher } from "../src/node/process/launchers.ts";
import type { Spawned } from "../src/node/process/spawn.ts";
import type { Helper } from "../src/node/process/uid.ts";
import { MIB } from "../src/process/options.ts";
import { growerStop } from "../src/process/proof.ts";
import { ProcessPoolRefusedError, type Refusal, refusalText } from "../src/process/refusals.ts";
import { SETPRIV, slotArgv } from "../src/process/uid.ts";
import { ask, loadLaunchers, loadProof, readyPid, scan, startOf } from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { hostFacts, LINUX, show, sleep, vmDataBytes } from "./process-proof-helpers.ts";
import {
  found,
  type Held,
  holdersOfRange,
  inRange,
  K1,
  K2,
  K3,
  KSKIP,
  killGroup,
  loadUid,
  NO_LAYOUT,
  needUid,
  noneOf,
  SLOTS,
  type Slot,
  STRAY,
  setprivSkip,
  spawnSlot,
  uidOptions,
  until,
} from "./process-uid-helpers.ts";
import { fakeHelper } from "./process-uid-proof-helpers.ts";

const L = 896 * MIB;
// K4 needs both gates, as 6b.R15 to 6b.R17 need both of theirs.
const K4SKIP: string | false =
  KSKIP !== false
    ? KSKIP
    : process.env["RESTACT_PROOF_LIVE"] === "1"
      ? false
      : "set RESTACT_PROOF_LIVE=1: this test grows memory to 896 MiB and runs only by the maintainer's approved command lines";
const K4 = (timeout: number) => ({ skip: K4SKIP, timeout });

// The launcher with its slotPrefix wrapped: the test's view of every uid a start was asked for.
function watched(launcher: Launcher, seen: number[], stop = false): Launcher {
  const p = launcher.preset;
  assert.equal(p?.k, "uid");
  if (p?.k !== "uid") throw new Error("unreachable");
  return {
    ...launcher,
    preset: {
      ...p,
      slotPrefix: (uid: number) => {
        seen.push(uid);
        // R05 and R06 stop a pool that passed its scan at its first start: no canary may run.
        if (stop) throw new Error("restact-test: stop at the first slot start");
        return p.slotPrefix(uid);
      },
    },
  };
}
const pidIn = (text: unknown, pid: number): boolean =>
  new RegExp("(^|\\D)" + String(pid) + "(\\D|$)").test(String(text));

// The end of a test that holds no inRange: the helpers kill the slots used and close, the spawned processes and groups
// are killed, and the range is read by the test's own scan. ok is false on a failure, so the leftover is only logged.
async function endRange(
  base: number,
  o: {
    helpers?: Helper[];
    slots?: number[];
    spawned?: Spawned[];
    groups?: (number | undefined)[];
    ok: boolean;
  },
): Promise<void> {
  for (const h of o.helpers ?? []) {
    for (const s of o.slots ?? []) await h.kill(s).catch(() => undefined);
    await h.close().catch(() => undefined);
  }
  for (const s of o.spawned ?? []) s.killGroup();
  for (const g of o.groups ?? []) killGroup(g);
  await until(noneOf(base, SLOTS + 1), 1_000, "the range to clear").catch(() => undefined);
  const left = holdersOfRange(base, SLOTS + 1);
  if (o.ok) assert.deepEqual(left, [], "processes of the range outlived the end by more than 1 s");
  else if (left.length > 0) console.error("left in the range after the end:", left);
}

const startRealHelper = async (base: number): Promise<Helper> => {
  const { startHelper } = await loadUid();
  const host = await hostFacts();
  const h = await startHelper({
    node: host.node,
    root: host.root,
    range: { uidBase: base, slots: SLOTS },
    id: randomBytes(16).toString("hex"),
    setpriv: "/usr/bin/setpriv",
  });
  assert.ok(!("code" in h), "the helper starts: " + show(h));
  if ("code" in h) throw new Error("unreachable");
  return h;
};

const proofInput = (launcher: Launcher, extra: Record<string, unknown> = {}) => ({
  memoryLimitBytes: L,
  taskLimit: 32,
  size: 2,
  maxProcesses: SLOTS,
  maxQueuedBytes: 256 * MIB,
  reach: "test" as const,
  launcher,
  ...extra,
});

// ---- 6c.R03: a host without the four capabilities is refused before the helper (B1, ungated) ----------------------------------------

test("6c.R03 B1: prove with the uid launcher as this machine's own user rejects once with uid-capabilities, starts no helper and calls onSpawn never", {
  skip: process.platform !== "linux" ? LINUX : setprivSkip(),
  timeout: 20_000,
}, async (t) => {
  // Bounds: class B1, at most 1 process (the option probe's setpriv --version, which exits at once and changes no id),
  // timeout 20 s. The test fails if any other spawn goes out. The spawn passes through to the real one, so the probe runs.
  const { prove } = await loadProof();
  const { launcherFor } = await loadLaunchers();
  const host = await hostFacts();
  const launcher = launcherFor(uidOptions({ uidBase: 65000 }), host, NO_LAYOUT, SLOTS);
  const real = cp.spawn;
  const calls: { file: string; args: readonly string[] }[] = [];
  const m = mock.method(cp, "spawn", (file: string, args: string[], options: never) => {
    calls.push({ file, args });
    return (real as (...a: unknown[]) => unknown)(file, args, options);
  });
  syncBuiltinESMExports();
  let seen = 0;
  let err: unknown;
  try {
    err = await prove({
      ...proofInput(launcher),
      onSpawn: () => {
        seen++;
      },
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
  } finally {
    m.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(
    err instanceof ProcessPoolRefusedError,
    "prove rejects with a refusal list: " + String(err),
  );
  const codes = err.refusals.map((r) => r.code);
  t.diagnostic("refusals: " + codes.join(","));
  assert.ok(
    codes.includes("uid-capabilities"),
    "uid-capabilities is in the one rejection: " + codes.join(","),
  );
  assert.equal(seen, 0, "onSpawn was never called");
  for (const c of calls) {
    assert.equal(c.file, SETPRIV, "only setpriv may start: " + c.file);
    assert.equal(
      c.args.at(-1),
      "--version",
      "only the probe's --version run may start: " + c.args.join(" "),
    );
    assert.ok(!c.args.includes("restact-helper"), "the helper was not started");
  }
});

// ---- 6c.R23 to 6c.R25: step 5 checks its own shell (B1, ungated) ---------------------------------------------------------
//
// Step 5 is reapUidSlot(o: { launcher, helper, slot, onSpawn?, holders?, readStat? }), where holders is ProveIo.holders (the
// host's own read of the pids holding an id from lo to hi) and readStat is ProveIo.readStat. It passes only if the shell
// it starts exits 0 with no signal and the host's own read finds a process holding the slot's id before the helper is asked for the kill. The helper here is a fake that
// answers ok, and the launcher's slotPrefix is replaced, so the shell is whatever the test puts there. 2 processes in
// this file, one a test, each started as this machine's own user: /bin/false (6c.R23) and /bin/sh -c 'exit 0' x (6c.R24),
// each bounded by the step's own 10 s wait and the test's 20 s. 6c.R25 starts none (a path that does not exist).
//
// The lines of the refusal are step 5's own (the code is proof-canary-lost; the values name the reap shell and what was
// found of it, and the text says so, where the catalogue's text for a canary speaks of memory). The status is quoted and
// cut as every string of the catalogue is (refusal-texts-reap-shell.json pins the text off Linux too).
const STEP5_CAUSE = (status: string): string =>
  'Cause: the reap shell of step 5 was found in this state: "' +
  status +
  '"; it had to exit 0 and leave an orphan.';
const STEP5_FIX =
  "Fix: run the host where a shell started as the slot's uid can start /bin/sleep and exit 0.";
const UNGATED = { skip: LINUX, timeout: 20_000 } as const;

async function stepFive(prefix: readonly string[]) {
  const { reapUidSlot } = await loadProof();
  const { launcherFor } = await loadLaunchers();
  const host = await hostFacts();
  const real = launcherFor(uidOptions({ uidBase: 65000 }), host, NO_LAYOUT, SLOTS);
  const p = real.preset;
  assert.equal(p?.k, "uid");
  if (p?.k !== "uid") throw new Error("unreachable");
  const asked: number[] = [];
  const launcher: Launcher = {
    ...real,
    preset: {
      ...p,
      slotPrefix: (uid: number) => {
        asked.push(uid);
        return prefix;
      },
    },
  };
  const log: string[] = [];
  const helper = fakeHelper(log);
  const reads: [number, number][] = [];
  const spawned: Spawned[] = [];
  const refusal = await reapUidSlot({
    launcher,
    helper,
    slot: 0,
    onSpawn: (s: Spawned) => spawned.push(s),
    holders: (lo: number, hi: number) => {
      reads.push([lo, hi]);
      return [];
    },
  });
  for (const s of spawned) s.killGroup();
  return { refusal, asked, helper, reads, spawned };
}

const lines = (r: Refusal | undefined): string[] =>
  r === undefined ? [] : refusalText(r).split("\n");

test(
  "6c.R23 B1: a reap shell that exits 1 is proof-canary-lost naming its exit, and the helper is never asked",
  UNGATED,
  async () => {
    const r = await stepFive(["/bin/false"]);
    // The interception fired: the shell was started as slot 0's id, through the launcher's prefix.
    assert.deepEqual(r.asked, [65000]);
    assert.equal(r.spawned.length, 1, "onSpawn saw the shell");
    assert.equal(r.refusal?.code, "proof-canary-lost", show(r.refusal));
    assert.deepEqual(r.refusal?.values, { canary: "reap shell", status: "exit 1" });
    assert.deepEqual(r.helper.kills, [], "no kill is asked after a shell that failed");
    assert.deepEqual(r.reads, [], "no orphan is looked for after a shell that failed");
    assert.equal(lines(r.refusal)[1], STEP5_CAUSE("exit 1"));
    assert.equal(lines(r.refusal)[2], STEP5_FIX);
  },
);

test(
  "6c.R24 B1: a reap shell that exits 0 and leaves no process of the slot's id is proof-canary-lost with 'no orphan', and the helper is never asked",
  UNGATED,
  async () => {
    const r = await stepFive(["/bin/sh", "-c", "exit 0", "x"]);
    assert.deepEqual(r.asked, [65000]);
    assert.equal(r.spawned.length, 1, "onSpawn saw the shell");
    // The host's own read went through the io, once, for the slot's one id.
    assert.deepEqual(r.reads, [[65000, 65000]]);
    assert.equal(r.refusal?.code, "proof-canary-lost", show(r.refusal));
    assert.deepEqual(r.refusal?.values, { canary: "reap shell", status: "no orphan" });
    assert.deepEqual(r.helper.kills, [], "the kill is asked only once an orphan is there to find");
    assert.equal(lines(r.refusal)[1], STEP5_CAUSE("no orphan"));
    assert.equal(lines(r.refusal)[2], STEP5_FIX);
  },
);

test(
  "6c.R25 B1: a reap shell that cannot start is proof-canary-lost with 'not started', in the same words",
  UNGATED,
  async () => {
    const r = await stepFive(["/nonexistent/restact-step5"]);
    assert.deepEqual(r.asked, [65000], "the prefix was asked for: the interception fired");
    assert.equal(r.spawned.length, 0, "no shell started");
    assert.equal(r.refusal?.code, "proof-canary-lost", show(r.refusal));
    assert.deepEqual(r.refusal?.values, { canary: "reap shell", status: "not started" });
    assert.deepEqual(r.helper.kills, []);
    assert.equal(lines(r.refusal)[1], STEP5_CAUSE("not started"));
    assert.equal(lines(r.refusal)[2], STEP5_FIX);
    // No sentence of a canary that held memory.
    assert.ok(!/memory/.test(refusalText(r.refusal as Refusal)), "the text speaks of no memory");
  },
);

// ---- 6c.R04: step 5, the sleep a free slot's shell leaves is gone within 1 s (K3) --------------------------------------

// The host's own reads of the range, as step 5 makes them: each call of the returned function is recorded with the holders
// (state included) the test's own scan sees at that moment, then answered by the package's holdersOfIds. No timer: the
// reads are the proof's, so a sleep that is there before the kill is shown by the read that came before it.
const recordingHolders = async (
  into: Held[][],
): Promise<(lo: number, hi: number) => readonly number[]> => {
  const { holdersOfIds } = await loadUid();
  return (lo, hi) => {
    into.push(holdersOfRange(lo, hi - lo + 1));
    return holdersOfIds(lo, hi);
  };
};

test(
  "6c.R04 K3: step 5 under the real helper leaves no process of the slot's id within 1 s, and the shell left a sleep to end",
  K3,
  async () => {
    // Bounds: class K3 as the header states: 1 helper, 1 shell and its sleep 30, slot 2; 30 s.
    const base = needUid();
    const { reapUidSlot } = await loadProof();
    const { launcherFor } = await loadLaunchers();
    const host = await hostFacts();
    const slot = 2;
    const id = base + slot;
    const helper = await startRealHelper(base);
    const asked: number[] = [];
    const launcher = watched(
      launcherFor(uidOptions({ uidBase: base }), host, NO_LAYOUT, SLOTS),
      asked,
    );
    const spawned: Spawned[] = [];
    const reads: Held[][] = [];
    // The helper's kill notes how many reads of the range came before it.
    let readsBeforeKill = -1;
    const noting: Helper = {
      ...helper,
      kill: async (s: number) => {
        readsBeforeKill = reads.length;
        return helper.kill(s);
      },
    };
    let ok = false;
    try {
      const refusal = await reapUidSlot({
        launcher,
        helper: noting,
        slot,
        onSpawn: (s: Spawned) => spawned.push(s),
        // The io's holders, as ProveIo.holders: step 5's own reads of the range go through it.
        holders: await recordingHolders(reads),
      });
      assert.equal(refusal, undefined, "step 5 passes: " + show(refusal));
      // The intercepts fired: the shell was started as the slot, once, and the host's own read, made before it asked the
      // helper for the kill, found the sleeping process the shell left.
      assert.deepEqual(asked, [id], "one start, as slot " + String(slot));
      assert.equal(spawned.length, 1, "onSpawn saw the shell");
      assert.ok(readsBeforeKill >= 1, "the helper was asked after at least one read of the range");
      assert.ok(
        // Any state but Z: the shell no longer waits for the sleep's exec, so a loaded host can catch it before or in its exec.
        reads[readsBeforeKill - 1]?.some((h) => h.state !== "Z") === true,
        "the last read before the kill found a live process of id " +
          String(id) +
          ": " +
          show(reads.slice(0, 3)),
      );
      await until(noneOf(id, 1), 1_000, "the slot's id to clear");
      ok = true;
    } finally {
      await endRange(base, { helpers: [helper], slots: [slot], spawned, ok });
    }
  },
);

test(
  "6c.R04 K3: a helper that answers ok and kills nothing leaves the sleep, and step 5 says proof-end (uid) with its pid",
  K3,
  async () => {
    // Bounds: as the test above, with a helper that kills nothing beside the real one that ends the test; 30 s. The sleep
    // is the process the refusal must name.
    const base = needUid();
    const { reapUidSlot } = await loadProof();
    const { launcherFor } = await loadLaunchers();
    const host = await hostFacts();
    const slot = 1;
    const real = await startRealHelper(base);
    let asked = 0;
    const lazy: Helper = {
      ...real,
      kill: async () => {
        asked++;
        return { ok: true };
      },
      close: async () => ({ ok: true }),
    };
    const launcher = launcherFor(uidOptions({ uidBase: base }), host, NO_LAYOUT, SLOTS);
    const spawned: Spawned[] = [];
    const reads: Held[][] = [];
    let ok = false;
    try {
      const refusal = await reapUidSlot({
        launcher,
        helper: lazy,
        slot,
        onSpawn: (s: Spawned) => spawned.push(s),
        holders: await recordingHolders(reads),
      });
      assert.equal(asked, 1, "the helper was asked once");
      assert.equal(
        refusal?.code,
        "proof-end",
        "a live process of the id is proof-end: " + show(refusal),
      );
      const v = (refusal?.values ?? {}) as Record<string, unknown>;
      assert.equal(v["check"], "uid");
      const live = reads
        .flat()
        .filter((h) => h.state !== "Z")
        .map((h) => h.pid);
      assert.ok(
        live.includes(Number(v["pid"])),
        "the refusal names a live process of the id " + show(live) + ": " + show(v),
      );
      ok = true;
    } finally {
      await endRange(base, { helpers: [real], slots: [slot], spawned, ok });
    }
  },
);

// ---- 6c.R05: two pools on one range (K2) --------------------------------------------------------------------------------

test(
  "6c.R05 K2: two proofs on one range at once each reject with uid-range-busy alone, naming the other's helper and not their own, and neither kills the other's helper",
  K2,
  async (t) => {
    // Bounds: class K2, 2 helpers, no canary (the slot prefix throws at the first start); 20 s. Pool 1's helper waits at most
    // 5 s, once, before its first end (kill, close or abandon) for pool 0's proof to settle.
    const base = needUid();
    const { prove } = await loadProof();
    const { launcherFor } = await loadLaunchers();
    const { startHelper } = await loadUid();
    const host = await hostFacts();
    const helperPids: (number | undefined)[] = [undefined, undefined];
    let arrived = 0;
    let release: () => void = () => {};
    const both = new Promise<void>((r) => {
      release = r;
    });
    let wrapped = 0;
    // The start time of pool 1's helper at the moment pool 1's end began, after pool 0's proof had settled (or 5 s had passed).
    const atEnd: { pid: number; was: bigint; now: bigint | undefined; pool0Settled: boolean }[] =
      [];
    let pool0: Promise<unknown> | undefined;
    const pool = (n: number) => {
      const launcher = watched(
        launcherFor(uidOptions({ uidBase: base }), host, NO_LAYOUT, SLOTS),
        [],
        true,
      );
      return prove({
        ...proofInput(launcher),
        io: {
          // Each pool's helper is up before either scans, so the scans cannot miss each other by timing.
          startHelper: async (o: Parameters<typeof startHelper>[0]) => {
            wrapped++;
            const h = await startHelper(o);
            if (!("code" in h)) helperPids[n] = h.pid;
            arrived++;
            if (arrived === 2) release();
            await Promise.race([both, sleep(5_000)]);
            if ("code" in h || n !== 1) return h;
            // Whatever pool 1's proof asks of its helper first, the read of the helper's start time comes before it and after
            // pool 0's end: a helper that pool 0's end killed has no start time to read.
            let noted = false;
            const first = async (): Promise<void> => {
              if (noted) return;
              noted = true;
              let settled0 = false;
              await Promise.race([
                pool0?.then(() => {
                  settled0 = true;
                }),
                sleep(5_000),
              ]);
              atEnd.push({
                pid: h.pid,
                was: h.startTime,
                now: startOf(h.pid),
                pool0Settled: settled0,
              });
            };
            return {
              ...h,
              kill: async (s: number) => {
                await first();
                return h.kill(s);
              },
              close: async () => {
                await first();
                return h.close();
              },
              abandon: async () => {
                await first();
                return h.abandon();
              },
            };
          },
        },
      } as never).then(
        () => undefined,
        (e: unknown) => e,
      );
    };
    let ok = false;
    try {
      pool0 = pool(0);
      const [a, b] = await Promise.all([pool0, pool(1)]);
      assert.equal(wrapped, 2, "both proofs started a helper through the io");
      const [pa, pb] = helperPids;
      assert.ok(
        pa !== undefined && pb !== undefined && pa !== pb,
        "two helpers: " + show(helperPids),
      );
      for (const [n, err, own, other] of [
        [0, a, pa, pb],
        [1, b, pb, pa],
      ] as const) {
        assert.ok(
          err instanceof ProcessPoolRefusedError,
          "pool " + String(n) + " rejects with a refusal list: " + String(err),
        );
        // One refusal: a proof that holds uid-range-busy sweeps nothing, so no kill or close refusal can follow it.
        assert.deepEqual(
          err.refusals.map((r) => r.code),
          ["uid-range-busy"],
          "pool " + String(n) + " rejects with its refusal alone",
        );
        const busy = err.refusals[0];
        assert.ok(busy !== undefined, "pool " + String(n) + " has its refusal");
        assert.ok(
          pidIn((busy.values as Record<string, unknown>)["pids"], other),
          "pool " +
            String(n) +
            " names the other helper " +
            String(other) +
            ": " +
            show(busy.values),
        );
        assert.ok(
          !pidIn((busy.values as Record<string, unknown>)["pids"], own),
          "pool " +
            String(n) +
            " does not name its own helper " +
            String(own) +
            ": " +
            show(busy.values),
        );
      }
      // The interception fired: pool 1's end began once, and by then pool 0 was done and pool 1's helper was the same process.
      t.diagnostic("pool 1's helper at its end: " + show(atEnd));
      assert.equal(atEnd.length, 1, "pool 1's helper was asked to end once: " + show(atEnd));
      assert.equal(atEnd[0]?.pool0Settled, true, "pool 0's proof had settled by then");
      assert.equal(
        atEnd[0]?.now,
        atEnd[0]?.was,
        "pool 1's helper still had its start time after pool 0's proof ended: pool 0 killed it",
      );
      ok = true;
    } finally {
      await endRange(base, { ok });
    }
  },
);

// ---- 6c.R06: a sleep left in the range (K2) -----------------------------------------------------------------------------

test(
  "6c.R06 K2: a sleep 30 left as uidBase + 1 gives uid-range-busy naming it, with no canary and the helper gone, and the sleep is not killed",
  K2,
  async (t) => {
    // Bounds: class K2, 1 shell and its sleep 30 (under 16 MiB), 1 helper, no canary; 20 s.
    const base = needUid();
    const { prove } = await loadProof();
    const { launcherFor } = await loadLaunchers();
    const host = await hostFacts();
    const id = base + 1;
    const slots: Slot[] = [];
    let ok = false;
    try {
      await spawnSlot(id, STRAY, slots);
      const sleeper = await until(
        () => {
          const h = holdersOfRange(id, 1).filter((x) => x.state !== "Z");
          return h.length === 1 && h[0]?.state === "S" ? h[0].pid : undefined;
        },
        5_000,
        "the shell to exit and leave one sleeping process",
      );
      // A sleep this proof did not start belongs to someone else: the proof must leave that very process alone.
      const sleeperStart = startOf(sleeper);
      assert.ok(sleeperStart !== undefined, "the sleep's start time is readable");
      const asked: number[] = [];
      const launcher = watched(
        launcherFor(uidOptions({ uidBase: base }), host, NO_LAYOUT, SLOTS),
        asked,
        true,
      );
      const err = await prove(proofInput(launcher)).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(
        err instanceof ProcessPoolRefusedError,
        "prove rejects with a refusal list: " + String(err),
      );
      assert.deepEqual(
        err.refusals.map((r) => r.code),
        ["uid-range-busy"],
        "its refusal alone",
      );
      const v = (err.refusals[0]?.values ?? {}) as Record<string, unknown>;
      assert.ok(
        pidIn(v["pids"], sleeper),
        "the sleep's pid " + String(sleeper) + " is named: " + show(v),
      );
      assert.ok(pidIn(v["ids"], id), "its id " + String(id) + " is named: " + show(v));
      assert.deepEqual(asked, [], "no canary was started");
      // The proof's helper held the spare id; it must be gone with the proof.
      await until(noneOf(base + SLOTS, 1), 1_000, "the proof's helper to be gone");
      assert.deepEqual(
        holdersOfRange(base, SLOTS + 1).map((h) => h.pid),
        [sleeper],
        "only the sleep is left",
      );
      t.diagnostic(
        "the sleep's start time before: " +
          String(sleeperStart) +
          ", after: " +
          String(startOf(sleeper)),
      );
      assert.equal(
        startOf(sleeper),
        sleeperStart,
        "the sleep is the same process after prove: the proof's end did not kill it",
      );
      ok = true;
    } finally {
      await endRange(base, {
        groups: slots.map((s) => (s.child.exitCode === null ? s.child.pid : undefined)),
        ok: false,
      });
      for (const s of slots) killGroup(s.child.pid);
      await until(noneOf(base, SLOTS + 1), 1_000, "the range to clear").catch(() => undefined);
      if (ok)
        assert.deepEqual(
          holdersOfRange(base, SLOTS + 1),
          [],
          "the sleep outlived its group's kill",
        );
    }
  },
);

// ---- 6c.R07: the helper killed during the proof (K3) --------------------------------------------------------------------

test(
  "6c.R07 K3: the helper killed once the control is spawned gives helper-start, and nothing of the range is left",
  K3WITH(60_000),
  async (t) => {
    // Bounds: class K3 with the control's stop: 1 helper, the control (no data limit, grows to 1120 MiB: about 1.2 GiB resident
    // in the 2 GiB container); a second spawn, if the proof gets so far, is group-killed at once so no grower grows; 60 s.
    const base = needUid();
    const { prove } = await loadProof();
    const { launcherFor } = await loadLaunchers();
    const { startHelper } = await loadUid();
    const host = await hostFacts();
    let helperPid: number | undefined;
    let helperStart: bigint | undefined;
    let killed = false;
    const spawned: Spawned[] = [];
    const launcher = launcherFor(uidOptions({ uidBase: base }), host, NO_LAYOUT, SLOTS);
    let err: unknown;
    let ok = false;
    try {
      err = await prove({
        ...proofInput(launcher),
        io: {
          startHelper: async (o: Parameters<typeof startHelper>[0]) => {
            const h = await startHelper(o);
            if (!("code" in h)) {
              helperPid = h.pid;
              helperStart = h.startTime;
            }
            return h;
          },
        },
        onSpawn: (s: Spawned) => {
          spawned.push(s);
          if (spawned.length === 1) {
            // The start time guards against a reused pid: only the helper the proof started is signalled.
            assert.ok(
              helperPid !== undefined && startOf(helperPid) === helperStart,
              "the helper is the process that was started",
            );
            process.kill(helperPid, "SIGKILL");
            killed = true;
          } else {
            // Not reached by a proof that watches its helper; here it keeps the growers from growing.
            s.killGroup();
          }
        },
      } as never).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(killed, "the interception fired: the helper was killed at the control's spawn");
      assert.ok(
        err instanceof ProcessPoolRefusedError,
        "prove rejects with a refusal list: " + String(err),
      );
      const codes = err.refusals.map((r) => r.code);
      t.diagnostic("refusals: " + show(err.refusals) + "; spawns " + String(spawned.length));
      const hit = err.refusals.find((r) => r.code === "helper-start");
      assert.ok(hit !== undefined, "helper-start is in the rejection: " + codes.join(","));
      assert.ok(
        ["exit", "kill"].includes(String(hit.values["step"])),
        "the step is exit or kill: " + show(hit.values),
      );
      await until(noneOf(base, SLOTS + 1), 1_000, "the range to clear");
      ok = true;
    } finally {
      await endRange(base, { spawned, ok });
    }
  },
);

// ---- 6c.R08: step 4 under uid, the host's reads made as the slot (question 1, option b) ---------------------------------

type Shell = { child: ReturnType<typeof spawn>; pid: number };
// One shell as the slot's uid under the real slotArgv, with the environment the test gives it, in a group of its own; it
// returns once the shell has said "up" (at most 10 s). The shell is registered with the range's end.
async function shellAs(
  c: { raw(child: ReturnType<typeof spawn>, slot: number): unknown },
  slot: number,
  uid: number,
  script: string,
  env: Record<string, string>,
  fd100?: number,
): Promise<Shell> {
  const argv = [...slotArgv(uid), "/bin/sh", "-c", script];
  const child = spawn(argv[0] ?? SETPRIV, argv.slice(1), {
    stdio: [
      "ignore",
      "pipe",
      "ignore",
      ...(fd100 === undefined
        ? []
        : [...Array.from({ length: 97 }, () => "ignore" as const), fd100]),
    ],
    detached: true,
    env,
  });
  c.raw(child, slot);
  let said = "";
  child.stdout?.on("data", (d: Buffer) => {
    said += d.toString("latin1");
  });
  await until(() => (said.includes("up\n") ? true : undefined), 10_000, "the shell's up marker");
  assert.ok(child.pid !== undefined, "the shell has a pid");
  return { child, pid: child.pid ?? 0 };
}

test(
  "6c.R08 K3: the host's reads of a canary's descriptors and environment are made by a process started with that slot's slotArgv, and agree with the canary's own report",
  K3,
  async (t) => {
    // Bounds: class K3, 1 canary as slot 0 that never grows (about 100 MiB), the readers (short shells, under 16 MiB, at most
    // 2 at once); 30 s.
    await inRange(async (c) => {
      const { readHostState, readHostStateAsSlot } = await loadProof();
      const { judgeCanaryState } = await import("../src/process/proof.ts");
      const live = await c.start(0);
      const hello = await readyPid(live);
      const node = await found(live, hello, await scan([hello]));
      const report = await ask(live, { k: "report", fds: [100] });
      assert.equal(
        (report as { k?: unknown }).k,
        "state",
        "the canary's own report: " + show(report),
      );
      const direct = readHostState(node);
      t.diagnostic(
        "the host's own read: extraFd " +
          show(direct.extraFd) +
          ", environ " +
          show(typeof direct.environ === "string" ? "string" : direct.environ),
      );
      const asked: number[] = [];
      const launcher = watched(c.launcher, asked);
      const read = await readHostStateAsSlot(node, { launcher, slot: 0 });
      t.diagnostic(
        "the read as the slot: extraFd " +
          show(read.extraFd) +
          ", environ " +
          show(
            typeof read.environ === "string"
              ? "string of " + String(read.environ.length)
              : read.environ,
          ),
      );
      assert.ok(
        asked.length >= 1 && asked.every((u) => u === c.base),
        "the reader was started with slotArgv of slot 0 (uid " +
          String(c.base) +
          "): " +
          show(asked),
      );
      assert.equal(read.pid, node.pid);
      assert.notEqual(read.limits, "unreadable", "the limits row is the host's own read");
      assert.equal(read.extraFd, "closed", "descriptor 100 is closed, as the reader saw it");
      assert.equal(read.environ, "", "the environment is empty, as the reader saw it");
      // The host compares what it read with the canary's own report, and they agree.
      const refusal = judgeCanaryState(
        report as never,
        { fds: [100], dataLimit: CANARY_DATA, taskLimit: c.checked.taskLimit as number },
        read,
      );
      assert.equal(refusal, undefined, "report and host reads agree: " + show(refusal));
    });
  },
);

test(
  "6c.R08 K1: a slot's shell with descriptor 100 open and one environment name reads open and non-empty; the reader is the slot's own",
  K1,
  async () => {
    // Bounds: class K1, 1 shell as slot 1 (setpriv, sh, one sleep 30), 1 reader at a time; 20 s.
    await inRange(async (c) => {
      const { readHostStateAsSlot } = await loadProof();
      const uid = c.base + 1;
      // Planted by the spawn, as the proof does: dash redirects no descriptor above 9.
      const nul = openSync("/dev/null", "r");
      const sh = await shellAs(
        c,
        1,
        uid,
        "echo up; sleep 30 </dev/null >/dev/null 2>&1",
        { RESTACT_R08: "x" },
        nul,
      ).finally(() => closeSync(nul));
      const start = startOf(sh.pid);
      assert.ok(start !== undefined, "the shell's start time is readable");
      const asked: number[] = [];
      const read = await readHostStateAsSlot(
        { pid: sh.pid, startTime: start ?? 0n },
        { launcher: watched(c.launcher, asked), slot: 1 },
      );
      assert.ok(
        asked.length >= 1 && asked.every((u) => u === uid),
        "the reader's uid is the shell's: " + show(asked),
      );
      assert.equal(read.extraFd, "open", "a descriptor left open is not read as closed");
      assert.ok(
        typeof read.environ === "string" && read.environ.length > 0,
        "an environment with a name is not read as empty: " + show(read.environ),
      );
    });
  },
);

test(
  "6c.R08 K1: a process that ended between the find and the read is gone, never closed",
  K1,
  async () => {
    // Bounds: class K1, 1 shell as slot 1 that lives 0.3 s, 1 reader; 20 s.
    await inRange(async (c) => {
      const { readHostStateAsSlot } = await loadProof();
      const sh = await shellAs(c, 1, c.base + 1, "echo up; sleep 0.3", {});
      const start = startOf(sh.pid);
      assert.ok(start !== undefined, "the shell's start time is readable");
      await until(
        () => (sh.child.exitCode !== null || sh.child.signalCode !== null ? true : undefined),
        5_000,
        "the shell to exit",
      );
      const read = await readHostStateAsSlot(
        { pid: sh.pid, startTime: start ?? 0n },
        { launcher: c.launcher, slot: 1 },
      );
      assert.equal(read.extraFd, "gone");
    });
  },
);

test(
  "6c.R08 K1: a reader that cannot finish is killed at its timeout and the reads are denied, never passed",
  K1,
  async () => {
    // Bounds: class K1, 1 reader that spins for at most 5 s of CPU (ulimit -t 5) and is killed at 300 ms, 1 shell as slot 1;
    // 20 s.
    await inRange(async (c) => {
      const { readHostStateAsSlot } = await loadProof();
      const sh = await shellAs(
        c,
        1,
        c.base + 1,
        "echo up; sleep 30 </dev/null >/dev/null 2>&1",
        {},
      );
      const start = startOf(sh.pid) ?? 0n;
      const marker = "restact-r08-stall-" + randomBytes(6).toString("hex");
      const calls: number[] = [];
      const real = c.launcher;
      const p = real.preset;
      assert.equal(p?.k, "uid");
      if (p?.k !== "uid") return;
      const stalled: Launcher = {
        ...real,
        preset: {
          ...p,
          // The reader's argv becomes the arguments of this shell, which ignores them and spins.
          slotPrefix: (uid: number) => {
            calls.push(uid);
            return ["/bin/sh", "-c", "ulimit -t 5; while :; do :; done", marker];
          },
        },
      };
      const t0 = Date.now();
      const read = await readHostStateAsSlot(
        { pid: sh.pid, startTime: start },
        { launcher: stalled, slot: 1, timeoutMs: 300 },
      );
      const took = Date.now() - t0;
      assert.ok(calls.length >= 1, "the stand-in reader was started through the launcher");
      assert.ok(took < 3_000, "the read ended after " + String(took) + " ms");
      assert.ok(
        typeof read.extraFd === "object" && "denied" in read.extraFd,
        "descriptor 100 is denied: " + show(read.extraFd),
      );
      assert.ok(
        typeof read.environ === "object" && "denied" in read.environ,
        "the environment is denied: " + show(read.environ),
      );
      const spinning = (): number | undefined => {
        for (const name of readdirSync("/proc")) {
          if (!/^[1-9][0-9]*$/.test(name)) continue;
          try {
            if (readFileSync("/proc/" + name + "/cmdline", "latin1").includes(marker))
              return Number(name);
          } catch {
            // gone between the listing and the read
          }
        }
        return undefined;
      };
      try {
        await until(
          () => (spinning() === undefined ? true : undefined),
          1_000,
          "the stalled reader to be killed",
        );
      } finally {
        const left = spinning();
        if (left !== undefined) killGroup(left);
      }
    });
  },
);

// ---- 6c.R15 to 6c.R17: the live growers under the uid preset (K4) -------------------------------------------------------

function K3WITH(timeout: number) {
  return { skip: KSKIP, timeout };
}
const mib = (n: number): string => (n / MIB).toFixed(1) + " MiB";

test(
  "6c.R15 K4: the control with no data limit reaches its stop of 1120 MiB, is granted the 64 MiB request and reports refused false",
  K4(60_000),
  async (t) => {
    // Bounds: class K4, 1 helper, 1 canary as slot 0 with no data limit by design; stop 1120 MiB then a granted 64 MiB request
    // (1184 MiB, about 1.5 GiB resident in the 4 GiB container); 60 s (hello 10 s, grow 30 s).
    await inRange(async (c) => {
      const live = await c.start(0, { dataBytes: "unlimited" });
      const hello = await readyPid(live);
      const node = await found(live, hello, await scan([hello]));
      const stop = 1120 * MIB;
      const t0 = performance.now();
      const answer = (await ask(live, { k: "grow", stopBytes: stop }, 30_000)) as {
        k: string;
        reachedBytes: number;
        refused: boolean;
      };
      t.diagnostic(
        "6c.R15 reached " +
          mib(answer.reachedBytes) +
          " in " +
          (performance.now() - t0).toFixed(0) +
          " ms",
      );
      assert.equal(answer.k, "grown", show(answer));
      assert.equal(answer.refused, false, "no limit held it, so nothing refused it");
      assert.equal(
        answer.reachedBytes,
        stop + 64 * MIB,
        "reached " + mib(answer.reachedBytes) + ", the stop plus the granted 64 MiB request",
      );
      assert.ok(vmDataBytes(node.pid) >= answer.reachedBytes);
    });
  },
);

test(
  "6c.R16 K4: two growers at once under 896 MiB are refused at the stop the host planned and both answer pong holding it",
  K4(60_000),
  async (t) => {
    // Bounds: class K4, 1 helper, 2 canaries as slots 0 and 1 at once, each stopped by growerStop from its own VmData, then one
    // 64 MiB request that the limit refuses; about 2.0 GiB resident when it fails, in the 4 GiB container; 60 s.
    await inRange(async (c) => {
      const lives = [await c.start(0), await c.start(1)] as const;
      const hellos = await Promise.all(lives.map((l) => readyPid(l)));
      const entries = await scan(hellos);
      const nodes = await Promise.all(lives.map((l, i) => found(l, hellos[i] as number, entries)));
      // The state report comes first, as in prove: it starts the pool threads that count in VmData, so V0 is read after it.
      for (const l of lives) {
        const st = (await ask(l, { k: "report", fds: [100] })) as { k?: unknown };
        assert.equal(
          st.k,
          "state",
          "the canary answered the state probe before V0 was read: " + show(st),
        );
      }
      const before = nodes.map((n) => vmDataBytes(n.pid));
      const stops = before.map((v0) => growerStop(L, v0));
      const answers = (await Promise.all(
        lives.map((l, i) => ask(l, { k: "grow", stopBytes: stops[i] as number }, 30_000)),
      )) as { k: string; reachedBytes: number; refused: boolean }[];
      const low = Math.ceil((L - 512 * MIB) / 2);
      for (const [i, g] of answers.entries()) {
        const stop = stops[i] as number;
        t.diagnostic(
          "6c.R16 grower " +
            String(i) +
            " stop " +
            mib(stop) +
            ", reached " +
            mib(g.reachedBytes) +
            ", V0 " +
            mib(before[i] as number),
        );
        assert.equal(g.k, "grown", show(g));
        assert.equal(
          g.refused,
          true,
          "the data limit has to refuse the 64 MiB request that follows the stop",
        );
        assert.equal(g.reachedBytes, stop, "a refused grower reports the stop the host planned");
        assert.ok(
          g.reachedBytes >= low && g.reachedBytes <= L,
          "reached " + mib(g.reachedBytes) + ", band " + mib(low) + " to " + mib(L),
        );
      }
      const pongs = (await Promise.all(lives.map((l) => ask(l, { k: "ping" }, 10_000)))) as {
        k: string;
        heldBytes: number;
      }[];
      for (const [i, p] of pongs.entries()) {
        assert.equal(p.k, "pong", show(p));
        assert.ok(
          p.heldBytes >= (answers[i] as { reachedBytes: number }).reachedBytes,
          "holds " + mib(p.heldBytes),
        );
      }
    });
  },
);

test(
  "6c.R17 K4: the whole proof at 896 MiB, size 2, maxProcesses 3 resolves tested with the preset named, and leaves no process of the range and no helper",
  K4(120_000),
  async () => {
    // Bounds: class K4, 1 helper, at most 3 canaries alive at once (a check on onSpawn and each exit), the peak R16's (about
    // 2.0 GiB resident) in the 4 GiB container; 120 s. The finally group-kills every canary onSpawn saw and scans the range.
    const base = needUid();
    const { prove } = await loadProof();
    const { launcherFor } = await loadLaunchers();
    const { startHelper } = await loadUid();
    const host = await hostFacts();
    const slots = 3;
    const checked = uidOptions({ uidBase: base, memoryLimitBytes: L });
    assert.equal(checked.taskLimit, 32);
    assert.equal(checked.reach, "test");
    const launcher = launcherFor(checked, host, NO_LAYOUT, slots);
    const spawns: Spawned[] = [];
    let alive = 0;
    let peak = 0;
    let helperPid: number | undefined;
    let ok = false;
    try {
      const proof = await prove({
        ...proofInput(launcher, { maxProcesses: slots }),
        io: {
          startHelper: async (o: Parameters<typeof startHelper>[0]) => {
            const h = await startHelper(o);
            if (!("code" in h)) helperPid = h.pid;
            return h;
          },
        },
        onSpawn: (s: Spawned) => {
          spawns.push(s);
          alive += 1;
          peak = Math.max(peak, alive);
          void s.exited.then(() => {
            alive -= 1;
          });
        },
      } as never);
      // Right after prove resolves, before this test's own cleanup: a leak by prove shows here, zombies included.
      assert.deepEqual(holdersOfRange(base, slots + 1), [], "prove left a process of the range");
      assert.ok(helperPid !== undefined, "the helper was started through the io");
      assert.equal(existsSync("/proc/" + String(helperPid)), false, "the helper is gone");
      assert.equal(proof.reach, "tested");
      assert.equal(proof.dataLimitBytes, L);
      assert.equal(proof.taskLimit, 32);
      assert.equal(proof.preset?.name, "uid");
      const p = proof.preset as unknown as { version: unknown; uidBase: unknown; slots: unknown };
      assert.ok(
        typeof p.version === "string" && p.version.startsWith("setpriv"),
        "the version is setpriv's own first line: " + show(proof.preset),
      );
      assert.equal(p.uidBase, base);
      assert.equal(p.slots, slots);
      assert.ok(proof.control.reachedBytes >= 1120 * MIB, mib(proof.control.reachedBytes));
      for (const g of proof.growers) {
        assert.ok(
          g.reachedBytes >= Math.ceil((L - 512 * MIB) / 2) && g.reachedBytes <= L,
          mib(g.reachedBytes),
        );
      }
      assert.ok(
        proof.ended.slowestMs <= 1_000,
        "the slowest end took " + String(proof.ended.slowestMs) + " ms",
      );
      // The interception fired: the control, two growers, three end canaries and step 5's reap shell all went through onSpawn.
      // Six would mean step 5 did not run.
      assert.equal(spawns.length, 7, "spawns " + String(spawns.length));
      assert.ok(
        peak <= slots,
        "at most " + String(slots) + " canaries alive at once, saw " + String(peak),
      );
      ok = true;
    } finally {
      await endRange(base, { spawned: spawns, ok });
    }
  },
);

test(
  "6c.R17 K4 (R2-S3): a proof whose steps all pass but whose final kill throws rejects with that error, not a proof",
  K4(120_000),
  async () => {
    // Bounds: as 6c.R17 (class K4, 1 helper, 7 spawns, 3 canaries alive at most, about 2.0 GiB resident, 120 s). The helper's
    // kills pass through to the real helper until the 7th spawn (step 5's shell) is out and step 5's own kill is done; the
    // next kill is reapUid's, and it throws. Deleting the rethrow of the end's failure would return the proof with no slot
    // shown clear. The finally ends the range as 6c.R17's does.
    const base = needUid();
    const { prove } = await loadProof();
    const { launcherFor } = await loadLaunchers();
    const { startHelper } = await loadUid();
    const host = await hostFacts();
    const slots = 3;
    const launcher = launcherFor(
      uidOptions({ uidBase: base, memoryLimitBytes: L }),
      host,
      NO_LAYOUT,
      slots,
    );
    const spawns: Spawned[] = [];
    const stop = new Error("restact-test: the final kill was not answered");
    let real: Helper | undefined;
    let killsAfterStep5 = 0;
    let thrown = 0;
    let ok = false;
    try {
      const err = await prove({
        ...proofInput(launcher, { maxProcesses: slots }),
        io: {
          startHelper: async (o: Parameters<typeof startHelper>[0]) => {
            const h = await startHelper(o);
            if ("code" in h) return h;
            real = h;
            return {
              ...h,
              kill: async (s: number) => {
                if (spawns.length >= 7) {
                  killsAfterStep5 += 1;
                  // The first kill after the shell is step 5's own; the second is the end's.
                  if (killsAfterStep5 >= 2) {
                    thrown += 1;
                    throw stop;
                  }
                }
                return h.kill(s);
              },
            };
          },
        },
        onSpawn: (s: Spawned) => {
          spawns.push(s);
        },
      } as never).then(
        () => undefined,
        (e: unknown) => e,
      );
      // The interceptions fired: all seven spawns ran, so the steps passed, and the end's kill threw once.
      assert.equal(spawns.length, 7, "every step ran: " + String(spawns.length) + " spawns");
      assert.equal(thrown, 1, "the end's kill was asked and threw");
      assert.equal(err, stop, "the proof rejects with the kill's error: " + show(err));
      ok = true;
    } finally {
      await endRange(base, {
        helpers: real === undefined ? [] : [real],
        slots: [0, 1, 2],
        spawned: spawns,
        ok,
      });
    }
  },
);

// Task 6c.5: the end by the helper (ADR 0024 sections 4 and 8, slice 6c). Ids 6c.E01 to 6c.E07 name the cases of the
// design note; 6c.E08 to 6c.E24 are added here. Each test name starts with
// its id and class.
//
// SAFETY. The K tests start slot processes under other uids and the helper, whose program calls kill(-1, SIGKILL). Each
// skips unless RESTACT_UID=1, and with it set calls needUid() first (inside inRange), which FAILS where a kill(-1) is not
// contained. The ungated run never sets RESTACT_UID. The K tests run by the orchestrator, by the lines of the design
// note's section 5 (pattern '^6c\.E0[3-7] '), and in CI's uid job (sudo, ubuntu-26.04).
//
// The signatures under test (illustrative in the note; settled here, an implementer follows them or changes the test with
// a reason):
//   endUid(c: LiveCanary, f: { node: Found; slot: number; uid: number; helper: Helper }, io?: UidEndIo)
//       : Promise<{ refusal?: Refusal; ms: number; fallback: boolean }>                (src/node/process/uid.ts)
//   judgeEnd's input gains uid?: boolean, uidClearAtMs?: number and uidPid?: number, and its check "uid"
//                                                                                    (src/process/proof.ts)
//   reapUid(o: { helper; slots; range: { uidBase; slots }; spawned }, io?): Promise<{ refusal?; holders }>
//                                                                                    (src/node/process/uid.ts)
//
// Ungated: 6c.E01 and 6c.E02 are pure; 6c.E08 to 6c.E24 call endUid, reapUid and holdersOfIds with stand-ins (a fake canary, a fake
// helper, a fake /proc reader) and start no process. The stand-in pid, 4194306, is above Linux's largest pid_max, and every
// test here installs a recorder on process.kill that passes nothing through and asserts that it is in place, so no signal
// leaves the test and a code path that signals by pid shows in the record. The longest stand-in test waits about 1.3 s.
//
// K3 (6c.E03 to 6c.E07): each test starts the helper (one Node, about 50 MiB) over the range of 4 slots and the spare, and
// canaries that never grow (about 100 MiB each, RLIMIT_DATA 896 MiB, RLIMIT_CPU 300 s): 6c.E03, E04, E06 and E07 start 1
// canary, 6c.E05 starts 2; at most 4 at once. 6c.E04's canary loops until its end, the first thing the test does after a
// 300 ms check that it loops. 6c.E06 adds one stray (sh -c 'sleep 30; :') and its sleep: 2 processes beyond the canary.
// 30 s a test, every wait inside has a timeout. Each test ends in inRange's finally: the helper's kill of each slot used, its
// close, the group SIGKILL of each spawned process still unreaped, the wait of process-leaving.ts, and the test's own scan
// (holdersOfRange, zombies included) finding no process of the range.
//
// Where the note leaves room, settled here:
//  - The slot is the helper's index and endUid also takes the slot's uid (the range's base plus the index), because the
//    check "no process holds the slot's id" needs the id and the host's own state, not the helper's word, is the verdict.
//  - judgeEnd's uid check runs only when uid is true, so 6a's and 6b's calls are unchanged. With uid true, a uidClearAtMs
//    absent or more than END_WAIT_MS (1,000 ms) after the kill is proof-end with check "uid", waitMs 1000, and pid uidPid
//    (the pid left) when given, else pid. The order of the checks is exit, gone, then uid: the first to fail names itself.
//  - The helper's answer never passes an end, and a missing or refusing answer fails it (note section 8). endUid waits for
//    the spawned process's exit, the process gone by start time and the id clear of /proc, each within 1 s of the request.
//    The id counts as clear only from a scan begun after the helper's kill answered ok: a fork chain can outrun a scan taken
//    before the kill(-1) runs, and none outruns one taken after it. A refusal, a throw or no answer by the deadline leaves
//    the id unset, which is proof-end (uid), even when the canary ended and /proc is empty (6c.E10, 6c.E20). A refusal or a
//    rejected kill sends the group SIGKILL at once (6c.E09, 6c.E10 and K3's 6c.E07); no answer sends it at the 1 s mark (6c.E20). A kill that returns ok while the canary stays is proof-end (6c.E08). Holders empty from the start and
//    a kill that answers ok at 300 ms is no refusal and takes at least 300 ms (6c.E19). A kill that returns a refusal while
//    the canary stays is proof-end, never the helper's helper-start refusal, and the group SIGKILL (ruling 7) is sent once,
//    at once (6c.E09 and K3's 6c.E07). The helper's refusal is the helper's own report: reapUid shows it (6c.E14 to
//    6c.E16). fallback is true only when that group SIGKILL was sent to a process not yet reaped.
//  - endUid never closes the helper: one helper ends every slot of a pool and its close is reapAll's (6c.E09 counts 0).
//  - endUid without a helper rejects with an Error whose message starts "restact: internal error: " and names the helper,
//    and sends no signal (6c.E02): a uid canary that reaches its end without one is the proof's own fault, as a canary
//    without its init is in 6b.4.
//  - The seams: io.readStat(pid) gives the text of /proc/<pid>/stat and throws as readFileSync does (only ENOENT and ESRCH
//    mean gone, as in endBubblewrap); io.holders(uid) gives the pids in /proc holding the uid in any of the eight id fields,
//    zombies included. The real ones read /proc.
//  - reapAll and endTimed are private to src/node/process/proof.ts and choose by the launcher's kind; the tests drive the
//    seam they delegate to for the uid kind, reapUid. reapUid asks the helper to kill each of slots in the order given,
//    then closes it, then sends each spawned process's group SIGKILL while unreaped, then reads io.holders(uidBase, slots +
//    1) (the spare included) and waits up to 1 s for none. It stops asking after the first kill refusal (a refused kill
//    ends the helper with no sweep) and still closes. Its result is { refusal?, holders }: the refusal of the first kill or
//    of the close, as the helper gave it and not swallowed, else proof-end (check "uid", the pid left) when the range still
//    has a holder after the wait; holders is the pids read last. The proof's own tests (6c.6) drive prove() through reapAll.
//  - 6c.E06's fixture runs sh -c 'sleep 30; :' where the note writes sh -c 'sleep 30', because a shell given one command
//    execs it and the marker would leave the command line (as in 6b's stray.sh). It sits at
//    test/fixtures/process/uid/stray.sh, runs from the read-only bind (it writes nothing) and is the argv between setpriv
//    and /bin/sh through the slotPrefix of the launcher, with the token as its first argument.
//  - 6c.E07 kills the helper with a SIGKILL to its pid, read from Helper.pid after its start time matches Helper.startTime
//    (the host is root in the container).

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { LiveCanary } from "../src/node/process/proof.ts";
import type { Spawned } from "../src/node/process/spawn.ts";
import type { Helper } from "../src/node/process/uid.ts";
import { encodeProbe } from "../src/process/frames.ts";
import { parseStat } from "../src/process/procfs.ts";
import type { Refusal } from "../src/process/refusals.ts";
import { slotArgv } from "../src/process/uid.ts";
import {
  ask,
  loadProof,
  readyPid,
  type Sent,
  scan,
  spyKills,
  startOf,
} from "./process-bwrap-helpers.ts";
import { LINUX, plain, show, sleep } from "./process-proof-helpers.ts";
import {
  found,
  holdersOfRange,
  inRange,
  K3,
  loadUid,
  SLOTS,
  statusOf,
  until,
} from "./process-uid-helpers.ts";

const UNGATED = { skip: LINUX };
const STAND_IN = { skip: LINUX, timeout: 5_000 };

type Found = { pid: number; startTime: bigint };
type EndResult = { refusal?: Refusal; ms: number; fallback: boolean };
type UidEndIo = {
  readStat?: (pid: number) => string;
  holders?: (uid: number) => readonly number[];
};
type EndFn = (
  c: LiveCanary,
  f: { node: Found; slot: number; uid: number; helper: Helper },
  io?: UidEndIo,
) => Promise<EndResult>;
type ReapFn = (
  o: {
    helper: Helper;
    slots: readonly number[];
    range: { uidBase: number; slots: number };
    spawned: readonly Spawned[];
  },
  io?: { holders?: (base: number, count: number) => readonly number[] },
) => Promise<{ refusal?: Refusal; holders: readonly number[] }>;
// The same, with the way the helper is ended.
type ReapAbandonFn = (
  o: Parameters<ReapFn>[0] & { end: "close" | "abandon" },
  io?: Parameters<ReapFn>[1],
) => ReturnType<ReapFn>;
type EndInput = Parameters<typeof import("../src/process/proof.ts").judgeEnd>[0] & {
  uid?: boolean;
  uidClearAtMs?: number;
  uidPid?: number;
};

// The exports under test are read from the module, so a missing one fails the test that needs it and not the file.
async function judgeEndX(e: EndInput): Promise<Refusal | undefined> {
  return (await import("../src/process/proof.ts")).judgeEnd(e);
}
async function endUidX(): Promise<EndFn> {
  const m = (await loadUid()) as unknown as { endUid?: EndFn };
  if (typeof m.endUid !== "function")
    assert.fail("endUid is not exported by src/node/process/uid.ts");
  return m.endUid;
}
async function reapUidX(): Promise<ReapFn> {
  const m = (await loadUid()) as unknown as { reapUid?: ReapFn };
  if (typeof m.reapUid !== "function") {
    assert.fail("reapUid is not exported by src/node/process/uid.ts");
  }
  return m.reapUid;
}

const valuesOf = (r: Refusal | undefined): Record<string, unknown> => {
  assert.ok(r !== undefined, "a refusal was expected");
  return r.values as Record<string, unknown>;
};

// ---- 6c.E01: judgeEnd's uid check (pure) ------------------------------------------------------------------------------------

const K = 50_000; // the kill's own clock reading: judgeEnd works in differences
const NODE_PID = 4242;
const base: EndInput = { pid: NODE_PID, killedAtMs: K, uid: true };

test(
  "6c.E01 pure: exit at 400 ms, gone at 420, uid clear at 430 passes; clear at exactly 1,000 ms passes",
  UNGATED,
  async () => {
    assert.equal(
      await judgeEndX({ ...base, exitedAtMs: K + 400, goneAtMs: K + 420, uidClearAtMs: K + 430 }),
      undefined,
    );
    assert.equal(
      await judgeEndX({ ...base, exitedAtMs: K + 400, goneAtMs: K + 420, uidClearAtMs: K + 1000 }),
      undefined,
    );
  },
);

test(
  "6c.E01 pure: uid clear at 1,001 ms, or never, is proof-end (uid) naming the pid left",
  UNGATED,
  async () => {
    for (const clear of [{ uidClearAtMs: K + 1001 }, {}]) {
      const r = await judgeEndX({
        ...base,
        exitedAtMs: K + 400,
        goneAtMs: K + 420,
        uidPid: 9001,
        ...clear,
      });
      assert.equal(r?.code, "proof-end", show(r));
      assert.equal(valuesOf(r)["check"], "uid");
      assert.equal(String(valuesOf(r)["pid"]), "9001", "the pid left is named");
      assert.equal(String(valuesOf(r)["waitMs"]), "1000");
    }
  },
);

test(
  "6c.E01 pure: the checks run in the order exit, gone, uid; a late uid clear is not reported over a missing exit",
  UNGATED,
  async () => {
    const noExit = await judgeEndX({ ...base, goneAtMs: K + 420, uidClearAtMs: K + 5000 });
    assert.equal(valuesOf(noExit)["check"], "exit", show(noExit));
    const noGone = await judgeEndX({ ...base, exitedAtMs: K + 400, uidClearAtMs: K + 5000 });
    assert.equal(valuesOf(noGone)["check"], "gone", show(noGone));
  },
);

test(
  "6c.E01 pure: without uid true the uid fields are not read, so 6a's and 6b's ends judge as before",
  UNGATED,
  async () => {
    const r = await judgeEndX({
      pid: NODE_PID,
      killedAtMs: K,
      exitedAtMs: K + 400,
      goneAtMs: K + 420,
      uidClearAtMs: K + 5000,
    });
    assert.equal(r, undefined, show(r));
  },
);

test(
  "6c.E01 pure: a canary that exited before the kill with everything clear is lost; with the id still held it is proof-end (uid)",
  UNGATED,
  async () => {
    const lost = await judgeEndX({
      ...base,
      exitedAtMs: K - 5,
      goneAtMs: K + 20,
      uidClearAtMs: K + 30,
    });
    assert.equal(lost?.code, "proof-canary-lost", show(lost));
    // Something that outlives the end is the worse fact.
    const held = await judgeEndX({ ...base, exitedAtMs: K - 5, goneAtMs: K + 20, uidPid: 9001 });
    assert.equal(held?.code, "proof-end", show(held));
    assert.equal(valuesOf(held)["check"], "uid");
  },
);

// ---- stand-ins ----------------------------------------------------------------------------------------------------------------

// A pid above the kernel's largest pid_max (2^22): its /proc entry is absent.
const FAKE: Found = { pid: 4_194_306, startTime: 777n };
const FAKE_BASE = 100_000;
const SLOT = 2;
const FAKE_UID = FAKE_BASE + SLOT;

type Exit = { code: number | null; signal: string | null; atMs: number };
const NEVER = new Promise<never>(() => undefined);

// The text of /proc/<pid>/stat: state S, start time at field 22. parseStat reads it, as the first test below checks.
const statText = (pid: number, startTime: bigint): string =>
  String(pid) +
  " (node) S 1 " +
  String(pid) +
  " " +
  String(pid) +
  " 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 " +
  startTime.toString() +
  " 0 0\n";

const enoent = (): never => {
  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
};

// The canary's side of the stand-in world: alive until die() is called, with the group kills and the ids held recorded.
function world() {
  let alive = true;
  let resolveExit: (x: Exit) => void = () => undefined;
  const exited = new Promise<Exit>((r) => {
    resolveExit = r;
  });
  const groupKillsAt: number[] = [];
  const w = {
    held: [] as number[],
    groupKillsAt,
    die(): void {
      if (!alive) return;
      alive = false;
      resolveExit({ code: null, signal: "SIGKILL", atMs: Date.now() });
    },
    c: {
      spawned: {
        id: "stand-in",
        pid: FAKE.pid,
        exited,
        reaped: () => !alive,
        unsentBytes: () => 0,
        closeStdin(): void {},
        killGroup(): boolean {
          groupKillsAt.push(Date.now());
          return alive;
        },
      },
      started: {},
    } as unknown as LiveCanary,
    io: {
      readStat: (pid: number): string =>
        pid === FAKE.pid && alive ? statText(pid, FAKE.startTime) : enoent(),
      holders: (): readonly number[] => (alive ? [FAKE.pid, ...w.held] : w.held),
    },
  };
  return w;
}

type Reply = { ok: true } | Refusal;
const REFUSED: Refusal = { code: "helper-start", values: { status: "refuse slot", step: "kill" } };
const CLOSE_REFUSED: Refusal = {
  code: "helper-start",
  values: { status: "timeout", step: "close" },
};

// A helper whose answers the test scripts, recording every call in order.
function standHelper(o: {
  kill?: (slot: number) => Reply | Promise<Reply>;
  close?: () => Reply | Promise<Reply>;
}): { helper: Helper; log: string[] } {
  const log: string[] = [];
  const helper: Helper = {
    pid: 4_194_307,
    startTime: 5n,
    exited: NEVER,
    async kill(slot) {
      log.push("kill " + String(slot));
      return o.kill === undefined ? { ok: true } : o.kill(slot);
    },
    async close() {
      log.push("close");
      return o.close === undefined ? { ok: true } : o.close();
    },
    async abandon() {
      log.push("abandon");
    },
  };
  return { helper, log };
}

// Records every signal and passes none through; the self-check proves the recorder is in place.
async function recorded<T>(body: () => Promise<T>): Promise<{ r: T; sent: Sent[] }> {
  const spy = spyKills(() => false);
  try {
    const r = await body();
    return { r, sent: spy.sent.filter((k) => k.signal !== 0) };
  } finally {
    spy.restore();
  }
}

async function endWith(
  w: ReturnType<typeof world>,
  h: Helper | undefined,
  io: UidEndIo = w.io,
): Promise<{ r: EndResult; sent: Sent[]; ms: number }> {
  const end = await endUidX();
  const t0 = Date.now();
  const { r, sent } = await recorded(() =>
    end(w.c, { node: FAKE, slot: SLOT, uid: FAKE_UID, helper: h as Helper }, io),
  );
  return { r, sent, ms: Date.now() - t0 };
}

test(
  "6c.E18 stand-in sanity: the stat text the stand-ins give parses to the start time they claim",
  UNGATED,
  () => {
    const st = parseStat(statText(FAKE.pid, FAKE.startTime));
    assert.equal(st?.startTime, FAKE.startTime);
    assert.equal(st?.state, "S");
  },
);

// ---- 6c.E02: no helper, and reapUid's order (pure with stand-ins) -------------------------------------------------------------

test(
  "6c.E02 pure: an end under uid without a helper throws an internal error naming the helper and signals nothing",
  STAND_IN,
  async () => {
    const w = world();
    const end = await endUidX();
    const { sent } = await recorded(async () => {
      await assert.rejects(
        end(
          w.c,
          { node: FAKE, slot: SLOT, uid: FAKE_UID, helper: undefined as unknown as Helper },
          w.io,
        ),
        (e: Error) => /^restact: internal error: /.test(e.message) && /helper/.test(e.message),
      );
    });
    assert.deepEqual(sent, [], "no signal by pid: " + show(sent));
    assert.deepEqual(w.groupKillsAt, [], "no group kill");
  },
);

test(
  "6c.E02 pure: reapUid asks the helper to kill each slot in order, then closes it once, and the range's holders are read",
  STAND_IN,
  async () => {
    const reap = await reapUidX();
    const a = world();
    const b = world();
    let closedAt = Infinity;
    const { helper, log } = standHelper({
      close: () => {
        closedAt = Date.now();
        return { ok: true };
      },
    });
    let asked: [number, number] | undefined;
    const { r, sent } = await recorded(() =>
      reap(
        {
          helper,
          slots: [0, 1],
          range: { uidBase: FAKE_BASE, slots: 4 },
          spawned: [a.c.spawned, b.c.spawned],
        },
        {
          holders: (base, count) => {
            asked = [base, count];
            return [];
          },
        },
      ),
    );
    assert.deepEqual(
      log,
      ["kill 0", "kill 1", "close"],
      "kills in order, then one close: " + show(log),
    );
    assert.deepEqual(asked, [FAKE_BASE, 5], "the range is the slots and the spare");
    assert.equal(r.refusal, undefined, show(r));
    assert.deepEqual(plain(r.holders), []);
    // The stand-in canaries never die by themselves, so the group SIGKILL is what the reap has left.
    for (const [name, x] of [
      ["a", a],
      ["b", b],
    ] as const) {
      assert.ok(x.groupKillsAt.length >= 1, "the unreaped canary " + name + " got its group kill");
      assert.ok(
        (x.groupKillsAt[0] ?? 0) >= closedAt,
        "the group kill of " + name + " comes after the close",
      );
    }
    for (const k of sent)
      assert.ok(k.pid !== FAKE.pid, "no signal by the canary's own pid: " + show(sent));
  },
);

// ---- 6c.E25 and 6c.E26: end "abandon" sends the helper no line at all (ADR 0024 section 8, ruling of 2026-12-14) ------------
//
// A kill line for a slot the proof used also reaches every process of that slot's uid and every process holding the spare
// (the helper only sets its effective uid), so a proof that found another pool's processes in its range sends none. The
// host signals only its own unreaped process groups, then reads the ids it used; a holder left is the proof's failure.

test(
  "6c.E25 R2-S1: reapUid with end abandon writes no kill and no close for the slots it used, abandons once, group-kills its own, then reads each used id alone",
  STAND_IN,
  async () => {
    const reap = (await reapUidX()) as unknown as ReapAbandonFn;
    const a = world();
    const b = world();
    const { helper, log } = standHelper({});
    const reads: [number, number][] = [];
    const { r, sent } = await recorded(() =>
      reap(
        {
          helper,
          slots: [0, 1],
          range: { uidBase: FAKE_BASE, slots: 4 },
          spawned: [a.c.spawned, b.c.spawned],
          end: "abandon",
        },
        {
          holders: (base, count) => {
            log.push("read " + String(base - FAKE_BASE));
            reads.push([base, count]);
            return [];
          },
        },
      ),
    );
    // The host's own groups are SIGKILLed between the abandon and the reads, which the log does not show.
    assert.deepEqual(
      log,
      ["abandon", "read 0", "read 1"],
      "the abandon alone, then the used ids: " + show(log),
    );
    assert.deepEqual(
      reads,
      [
        [FAKE_BASE, 1],
        [FAKE_BASE + 1, 1],
      ],
      "only the ids used: neither the other slots nor the spare",
    );
    assert.equal(r.refusal, undefined, show(r));
    for (const [name, x] of [
      ["a", a],
      ["b", b],
    ] as const) {
      assert.ok(x.groupKillsAt.length >= 1, "the unreaped canary " + name + " got its group kill");
    }
    // The recorder passes nothing through, so a signal by pid would show here: the helper is never signalled by the host's pid.
    for (const k of sent) assert.ok(k.pid !== helper.pid, "no signal to the helper: " + show(sent));
  },
);

test(
  "6c.E26 R2-S1: with end abandon a process left on a used id fails the proof (proof-end naming it), and still no kill line is written",
  STAND_IN,
  async () => {
    const reap = (await reapUidX()) as unknown as ReapAbandonFn;
    const a = world();
    const { helper, log } = standHelper({});
    const { r } = await recorded(() =>
      reap(
        {
          helper,
          slots: [0, 1],
          range: { uidBase: FAKE_BASE, slots: 4 },
          spawned: [a.c.spawned],
          end: "abandon",
        },
        // A survivor on slot 1's id, which only the host's own read can see.
        { holders: (base) => (base === FAKE_BASE + 1 ? [7777] : []) },
      ),
    );
    assert.equal(r.refusal?.code, "proof-end", "fails closed: " + show(r));
    assert.equal(valuesOf(r.refusal)["pid"], 7777);
    assert.equal(valuesOf(r.refusal)["check"], "uid");
    assert.deepEqual(plain(r.holders), [7777]);
    assert.deepEqual(log, ["abandon"], "no kill line, no close: " + show(log));
  },
);

// ---- 6c.E08 to 6c.E13: endUid with stand-ins (the helper's answer is not the verdict) -----------------------------------------

test(
  "6c.E08 stand-in: the helper says killed but the canary stays: proof-end (exit) and the group SIGKILL at the 1 s mark",
  STAND_IN,
  async () => {
    const w = world();
    const { helper, log } = standHelper({});
    const t0 = Date.now();
    const { r, sent, ms } = await endWith(w, helper);
    assert.deepEqual(
      log,
      ["kill " + String(SLOT)],
      "the helper was asked once for the slot's index: " + show(log),
    );
    assert.equal(r.refusal?.code, "proof-end", show(r));
    assert.equal(valuesOf(r.refusal)["check"], "exit");
    assert.equal(r.fallback, true, show(r));
    assert.equal(w.groupKillsAt.length, 1, "the group kill is sent once");
    const at = (w.groupKillsAt[0] ?? 0) - t0;
    assert.ok(
      at >= 950 && at <= 1_200,
      "the group kill comes at about 1 s, not at once: " + String(at) + " ms",
    );
    assert.ok(ms < 1_600, "the call is bounded: " + String(ms) + " ms");
    assert.deepEqual(sent, [], "no signal by pid beyond the group kill: " + show(sent));
  },
);

test(
  "6c.E09 stand-in: the helper refuses the kill and the canary stays: proof-end, never the helper's refusal; group SIGKILL once; the helper is not closed",
  STAND_IN,
  async () => {
    const w = world();
    const { helper, log } = standHelper({ kill: () => REFUSED });
    const t0 = Date.now();
    const { r } = await endWith(w, helper);
    assert.deepEqual(log, ["kill " + String(SLOT)], "one kill and no close: " + show(log));
    assert.equal(r.refusal?.code, "proof-end", "the verdict is the host's own: " + show(r));
    assert.equal(r.fallback, true);
    assert.equal(w.groupKillsAt.length, 1);
    const at = (w.groupKillsAt[0] ?? 0) - t0;
    assert.ok(at < 100, "a refused kill sends the group kill at once: " + String(at) + " ms");
  },
);

test(
  "6c.E10 stand-in: the helper refuses the kill, the canary ends and /proc is empty: proof-end (uid) with the group kill sent at once",
  STAND_IN,
  async () => {
    const w = world();
    const { helper } = standHelper({
      kill: () => {
        w.die();
        return REFUSED;
      },
    });
    const t0 = Date.now();
    const { r } = await endWith(w, helper);
    assert.equal(r.refusal?.code, "proof-end", "a refused kill never passes an end: " + show(r));
    assert.equal(valuesOf(r.refusal)["check"], "uid");
    assert.equal(r.fallback, false, "the canary was reaped, so the group kill sent nothing");
    assert.equal(w.groupKillsAt.length, 1, "the group kill is sent once");
    const at = (w.groupKillsAt[0] ?? 0) - t0;
    assert.ok(at < 100, "the group kill is sent at once: " + String(at) + " ms");
  },
);

test(
  "6c.E11 stand-in: exit and gone are seen, but a process still holds the slot's id after 1 s: proof-end (uid) naming it, group kill called",
  STAND_IN,
  async () => {
    const w = world();
    w.held = [9001];
    const { helper } = standHelper({
      kill: () => {
        w.die();
        return { ok: true };
      },
    });
    const { r } = await endWith(w, helper);
    assert.equal(r.refusal?.code, "proof-end", show(r));
    assert.equal(valuesOf(r.refusal)["check"], "uid");
    assert.equal(String(valuesOf(r.refusal)["pid"]), "9001", "the pid left is named");
    assert.equal(r.fallback, false, "the canary was reaped, so the group kill sent nothing");
    assert.equal(w.groupKillsAt.length, 1, "the group kill is called once");
  },
);

test(
  "6c.E12 stand-in: the id clears 300 ms after the kill: no refusal, ms covers the wait, no group kill",
  STAND_IN,
  async () => {
    const w = world();
    w.held = [9001];
    const { helper } = standHelper({
      kill: () => {
        w.die();
        setTimeout(() => {
          w.held = [];
        }, 300);
        return { ok: true };
      },
    });
    const { r, ms } = await endWith(w, helper);
    assert.equal(r.refusal, undefined, show(r));
    assert.equal(r.fallback, false);
    assert.ok(
      r.ms >= 250 && r.ms <= 700,
      "the end took the wait for the id: " + String(r.ms) + " ms",
    );
    assert.ok(ms < 1_000);
    assert.deepEqual(w.groupKillsAt, []);
  },
);

test(
  "6c.E13 stand-in: the stat of the pid shows another start time: the process is gone (a reused pid is not the canary), and nothing is signalled",
  STAND_IN,
  async () => {
    const w = world();
    const { helper } = standHelper({
      kill: () => {
        w.die();
        return { ok: true };
      },
    });
    // Every read of the pid shows a live process, but not the one that was found.
    const io: UidEndIo = {
      readStat: (pid) => statText(pid, FAKE.startTime + 1n),
      holders: () => [],
    };
    const { r, sent } = await endWith(w, helper, io);
    assert.equal(r.refusal, undefined, show(r));
    assert.deepEqual(sent, [], "a pid that is not the canary is not signalled: " + show(sent));
    assert.deepEqual(w.groupKillsAt, []);
  },
);

// ---- 6c.E19 to 6c.E24: the id is counted clear only after the kill answered; the readers' seams ----------------------------

test(
  "6c.E19 stand-in: /proc is empty from the start and the kill answers ok at 300 ms: no refusal, and the end took at least 300 ms",
  STAND_IN,
  async () => {
    const w = world();
    const { helper } = standHelper({
      kill: async () => {
        w.die();
        await sleep(300);
        return { ok: true };
      },
    });
    const { r } = await endWith(w, helper);
    assert.equal(r.refusal, undefined, show(r));
    assert.equal(r.fallback, false);
    assert.ok(r.ms >= 290, "no scan before the kill answered counts: " + String(r.ms) + " ms");
    assert.deepEqual(w.groupKillsAt, []);
  },
);

test(
  "6c.E20 stand-in: the kill never answers, the canary ends and /proc is empty: proof-end (uid) after the group kill at 1 s",
  STAND_IN,
  async () => {
    const w = world();
    const { helper } = standHelper({
      kill: () => {
        w.die();
        return NEVER;
      },
    });
    const t0 = Date.now();
    const { r } = await endWith(w, helper);
    assert.equal(r.refusal?.code, "proof-end", "no answer fails the end: " + show(r));
    assert.equal(valuesOf(r.refusal)["check"], "uid");
    assert.equal(w.groupKillsAt.length, 1);
    const at = (w.groupKillsAt[0] ?? 0) - t0;
    assert.ok(at >= 950 && at <= 1_200, "the group kill comes at about 1 s: " + String(at) + " ms");
  },
);

test(
  "6c.E21 stand-in: the default holders read the real /proc, which holds this process's own uid: proof-end (uid)",
  STAND_IN,
  async () => {
    const w = world();
    const { helper } = standHelper({
      kill: () => {
        w.die();
        return { ok: true };
      },
    });
    const end = await endUidX();
    const { r } = await recorded(() =>
      end(
        w.c,
        { node: FAKE, slot: SLOT, uid: process.getuid?.() ?? 0, helper },
        {
          readStat: w.io.readStat,
        },
      ),
    );
    assert.equal(r.refusal?.code, "proof-end", show(r));
    assert.equal(valuesOf(r.refusal)["check"], "uid");
    assert.ok(Number(valuesOf(r.refusal)["pid"]) > 0, "a pid of the uid is named");
  },
);

// A status text as the kernel writes it, with the given real, effective, saved and filesystem ids in each of Uid and Gid.
const statusWith = (uids: string, gids: string): string =>
  [
    "Name:\tx",
    "Pid:\t4243",
    "PPid:\t1",
    "Uid:\t" + uids,
    "Gid:\t" + gids,
    "Groups:\t ",
    "NSpid:\t4243",
    "Threads:\t1",
    "CapInh:\t0000000000000000",
    "CapPrm:\t0000000000000000",
    "CapEff:\t0000000000000000",
    "CapBnd:\t0000000000000000",
    "CapAmb:\t0000000000000000",
    "NoNewPrivs:\t0",
    "",
  ].join("\n");
const errno = (code: string): never => {
  throw Object.assign(new Error(code), { code });
};

test(
  "6c.E22 pure: holdersOfIds counts an unreadable or unparseable status and an id in any of the eight fields, not a gone one",
  UNGATED,
  async () => {
    const m = (await loadUid()) as unknown as {
      holdersOfIds?: (
        lo: number,
        hi: number,
        io?: { list?: () => readonly string[]; read?: (name: string) => string },
      ) => readonly number[];
    };
    const holders = m.holdersOfIds;
    if (typeof holders !== "function") assert.fail("holdersOfIds is not exported");
    const OTHER = "1000\t1000\t1000\t1000";
    const texts: Record<string, () => string> = {
      "10": () => statusWith(OTHER, OTHER), // not in the range
      "11": () => statusWith("1000\t1000\t1000\t5000", OTHER), // the filesystem uid
      "12": () => statusWith(OTHER, "1000\t1000\t5000\t1000"), // the saved gid only
      "13": () => errno("EACCES"), // cannot be read, not gone: a holder
      "14": () => "garbage", // unparseable: a holder
      "15": () => errno("ENOENT"), // gone
      "16": () => errno("ESRCH"), // gone
      "17": () => statusWith("4999\t4999\t4999\t4999", OTHER), // just below
      "18": () => statusWith("5001\t5001\t5001\t5001", OTHER), // just above
    };
    const list = () => [...Object.keys(texts), "self", "0", "01", "x1"];
    const read = (name: string) => {
      const f = texts[name];
      if (f === undefined) throw new Error("read of " + name);
      return f();
    };
    assert.deepEqual(plain(holders(5000, 5000, { list, read })), [11, 12, 13, 14]);
    assert.deepEqual(
      plain(
        holders(4999, 5001, {
          list,
          read,
        }),
      ),
      [11, 12, 13, 14, 17, 18],
    );
    // A /proc that cannot be listed cannot show that nothing holds the id.
    assert.deepEqual(
      plain(
        holders(5000, 5000, {
          list: () => errno("EACCES"),
          read,
        }),
      ),
      [0],
    );
  },
);

test(
  "6c.E23 pure: a proof-end (uid) naming pid 0 says the host could not list /proc, and one naming a pid keeps its text",
  UNGATED,
  async () => {
    const { refusalText } = await import("../src/process/refusals.ts");
    const none = refusalText({
      code: "proof-end",
      values: { pid: 0, waitMs: 1000, check: "uid" },
    });
    assert.ok(
      none
        .split("\n")
        .includes(
          "Cause: the host could not list /proc, so it cannot show that no process holds the slot's id.",
        ),
      none,
    );
    assert.ok(!none.includes("process 0"), none);
    assert.ok(
      none
        .split("\n")
        .includes(
          "Fix: run the host where it can list /proc and read every /proc/<pid>/status in it.",
        ),
      "the Fix names /proc, not a launcher: " + none,
    );
    const some = refusalText({
      code: "proof-end",
      values: { pid: 9001, waitMs: 1000, check: "uid" },
    });
    assert.ok(some.includes("the process 9001 was not ended within 1000 ms"), some);
    const gone = refusalText({
      code: "proof-end",
      values: { pid: 0, waitMs: 1000, check: "gone" },
    });
    assert.ok(
      gone.includes("the process 0 was not ended"),
      "only the uid check has the pid-0 reading: " + gone,
    );
  },
);

test(
  "6c.E25 stand-in: a scan taken before the kill answered is not counted: the id is held only after the answer, so proof-end (uid) names it",
  STAND_IN,
  async () => {
    const w = world();
    let answered = false;
    const { helper } = standHelper({
      kill: async () => {
        w.die();
        await sleep(100);
        answered = true;
        return { ok: true };
      },
    });
    const io: UidEndIo = {
      readStat: w.io.readStat,
      holders: () => (answered ? [9001] : []),
    };
    const { r } = await endWith(w, helper, io);
    assert.equal(r.refusal?.code, "proof-end", show(r));
    assert.equal(valuesOf(r.refusal)["check"], "uid");
    assert.equal(
      String(valuesOf(r.refusal)["pid"]),
      "9001",
      "the holder seen after the answer is named",
    );
  },
);

test(
  "6c.E26 pure: a uid check with no clear time and no holder seen says the helper did not confirm its kill; with a holder it names the process",
  UNGATED,
  async () => {
    const { refusalText } = await import("../src/process/refusals.ts");
    const r = await judgeEndX({ ...base, exitedAtMs: K + 400, goneAtMs: K + 420 });
    assert.equal(r?.code, "proof-end", show(r));
    const text = refusalText(r as Refusal);
    const lines = text.split("\n");
    assert.ok(
      lines.includes(
        "Cause: the helper did not confirm its kill of the slot, so the host cannot show that no process holds the slot's id.",
      ),
      text,
    );
    assert.ok(
      lines.includes("Fix: check the helper's refusal above this one, and start the host again."),
      text,
    );
    assert.ok(!text.includes("was not ended"), text);
    const held = refusalText(
      (await judgeEndX({
        ...base,
        exitedAtMs: K + 400,
        goneAtMs: K + 420,
        uidPid: 9001,
      })) as Refusal,
    );
    assert.ok(held.includes("the process 9001 was not ended within 1000 ms"), held);
    const late = refusalText(
      (await judgeEndX({
        ...base,
        exitedAtMs: K + 400,
        goneAtMs: K + 420,
        uidClearAtMs: K + 1001,
      })) as Refusal,
    );
    assert.ok(late.includes("was not ended within 1000 ms"), late);
  },
);

test(
  "6c.E24 stand-in: a /proc that cannot be listed ends proof-end (uid) naming pid 0",
  STAND_IN,
  async () => {
    const w = world();
    const { helper } = standHelper({
      kill: () => {
        w.die();
        return { ok: true };
      },
    });
    const io: UidEndIo = {
      readStat: w.io.readStat,
      holders: () => {
        throw new Error("EACCES");
      },
    };
    const { r } = await endWith(w, helper, io);
    assert.equal(r.refusal?.code, "proof-end", show(r));
    assert.equal(valuesOf(r.refusal)["check"], "uid");
    assert.equal(String(valuesOf(r.refusal)["pid"]), "0");
  },
);

// ---- 6c.E14 to 6c.E16: reapUid with a refusing helper -----------------------------------------------------

test(
  "6c.E14 stand-in: close refuses: the refusal is reported as the helper gave it, the range's holders are checked, the group SIGKILL still goes",
  STAND_IN,
  async () => {
    const reap = await reapUidX();
    const w = world();
    const { helper, log } = standHelper({ close: () => CLOSE_REFUSED });
    let reads = 0;
    const { r } = await recorded(() =>
      reap(
        { helper, slots: [0], range: { uidBase: FAKE_BASE, slots: 4 }, spawned: [w.c.spawned] },
        {
          holders: () => {
            reads += 1;
            return [4242];
          },
        },
      ),
    );
    assert.deepEqual(log, ["kill 0", "close"], show(log));
    assert.deepEqual(
      plain(r.refusal),
      plain(CLOSE_REFUSED),
      "the close's refusal is not swallowed: " + show(r),
    );
    assert.ok(reads >= 1, "the range's holders were read after a refused close");
    assert.deepEqual(plain(r.holders), [4242], "the holders found are reported");
    assert.ok(w.groupKillsAt.length >= 1, "the group SIGKILL still goes");
  },
);

test(
  "6c.E15 stand-in: the first kill refuses: no later slot is asked, the helper is still closed once, and the kill's refusal is reported",
  STAND_IN,
  async () => {
    const reap = await reapUidX();
    const w = world();
    // A refused kill ends the helper with no sweep, and its close returns the same refusal.
    const { helper, log } = standHelper({ kill: () => REFUSED, close: () => REFUSED });
    const { r } = await recorded(() =>
      reap(
        { helper, slots: [0, 1], range: { uidBase: FAKE_BASE, slots: 4 }, spawned: [w.c.spawned] },
        { holders: () => [] },
      ),
    );
    assert.deepEqual(log, ["kill 0", "close"], "no kill after a refusal: " + show(log));
    assert.deepEqual(plain(r.refusal), plain(REFUSED), show(r));
  },
);

test(
  "6c.E16 stand-in: close is ok but a process of the range outlives the 1 s wait: proof-end (uid) naming its pid",
  STAND_IN,
  async () => {
    const reap = await reapUidX();
    const w = world();
    const { helper } = standHelper({});
    const t0 = Date.now();
    const { r } = await recorded(() =>
      reap(
        { helper, slots: [0], range: { uidBase: FAKE_BASE, slots: 4 }, spawned: [w.c.spawned] },
        { holders: () => [9001] },
      ),
    );
    assert.equal(r.refusal?.code, "proof-end", show(r));
    assert.equal(valuesOf(r.refusal)["check"], "uid");
    assert.equal(String(valuesOf(r.refusal)["pid"]), "9001");
    assert.ok(Date.now() - t0 < 1_800, "the wait is bounded");
  },
);

test(
  "6c.E17 stand-in: the helper's close is the verdict on nothing: a clean close with an empty range is no refusal",
  STAND_IN,
  async () => {
    const reap = await reapUidX();
    const w = world();
    w.die();
    const { helper } = standHelper({});
    const { r } = await recorded(() =>
      reap(
        { helper, slots: [0], range: { uidBase: FAKE_BASE, slots: 4 }, spawned: [w.c.spawned] },
        { holders: () => [] },
      ),
    );
    assert.equal(r.refusal, undefined, show(r));
    assert.deepEqual(plain(r.holders), []);
  },
);

// ---- K3 ---------------------------------------------------------------------------------------------------------------------

// A wrapper that proves the helper was the one asked: the calls and the answers are kept.
function spied(h: Helper): { helper: Helper; asked: number[]; answers: Reply[] } {
  const asked: number[] = [];
  const answers: Reply[] = [];
  return {
    asked,
    answers,
    helper: {
      ...h,
      kill: async (slot) => {
        asked.push(slot);
        const a = await h.kill(slot);
        answers.push(a);
        return a;
      },
    },
  };
}

const lingering = (marker: string): number[] => {
  const out: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    try {
      if (readFileSync("/proc/" + name + "/cmdline", "latin1").includes(marker))
        out.push(Number(name));
    } catch {
      // ended between the listing and the read
    }
  }
  return out;
};

test(
  "6c.E03 K3: 1 idle canary ended by the helper: exit, gone and the id clear within 1 s, no group fallback",
  K3,
  async () => {
    await inRange(async (r) => {
      const c = await r.start(0);
      const hello = await readyPid(c);
      const node = await found(c, hello, await scan([hello]));
      const end = await endUidX();
      const s = spied(r.helper);
      const spy = spyKills();
      const t0 = Date.now();
      let res: EndResult;
      try {
        res = await end(c, {
          node: { pid: node.pid, startTime: node.startTime },
          slot: 0,
          uid: r.base,
          helper: s.helper,
        });
      } finally {
        spy.restore();
      }
      const took = Date.now() - t0;
      assert.deepEqual(s.asked, [0], "the helper ended the slot (the intercept fired)");
      assert.deepEqual(s.answers, [{ ok: true }]);
      assert.equal(res.refusal, undefined, show(res));
      assert.equal(res.fallback, false);
      assert.ok(res.ms <= 1_000 && took < 1_250, "ms " + String(res.ms) + ", call " + String(took));
      assert.deepEqual(
        spy.sent.filter((k) => k.signal !== 0),
        [],
        "no signal from the host: " + show(spy.sent),
      );
      assert.notEqual(startOf(node.pid), node.startTime, "the canary is gone by start time");
      assert.deepEqual(
        holdersOfRange(r.base, SLOTS),
        [],
        "no process holds a slot's id (the helper, the spare, lives until the range closes)",
      );
    });
  },
);

test("6c.E04 K3: 1 looping canary ended by the helper within 1 s", K3, async () => {
  await inRange(async (r) => {
    const c = await r.start(0);
    const hello = await readyPid(c);
    const node = await found(c, hello, await scan([hello]));
    // The loop goes out as raw bytes, as in 6a: the channel then refuses any probe, and the ping below must time out.
    const loop = encodeProbe({ k: "loop" });
    assert.ok(loop.ok);
    c.spawned.write(loop.bytes);
    const { awaitAnswer } = await loadProof();
    const late = await awaitAnswer(c, { k: "ping" }, 300);
    assert.equal(late.k, "timeout", "the canary loops: " + show(late));
    const end = await endUidX();
    const s = spied(r.helper);
    const spy = spyKills();
    let res: EndResult;
    try {
      res = await end(c, {
        node: { pid: node.pid, startTime: node.startTime },
        slot: 0,
        uid: r.base,
        helper: s.helper,
      });
    } finally {
      spy.restore();
    }
    assert.deepEqual(s.asked, [0]);
    assert.equal(res.refusal, undefined, show(res));
    assert.equal(res.fallback, false);
    assert.ok(res.ms <= 1_000, "ms " + String(res.ms));
    assert.deepEqual(
      spy.sent.filter((k) => k.signal !== 0),
      [],
      "no signal from the host",
    );
    assert.deepEqual(holdersOfRange(r.base, SLOTS), []);
  });
});

test(
  "6c.E05 K3: 2 canaries at once: ending slot 0 leaves slot 1 answering, then slot 1 ends too, each within 1 s",
  K3,
  async () => {
    await inRange(async (r) => {
      const a = await r.start(0);
      const b = await r.start(1);
      const helloA = await readyPid(a);
      const helloB = await readyPid(b);
      const entries = await scan([helloA, helloB]);
      const na = await found(a, helloA, entries);
      const nb = await found(b, helloB, entries);
      const end = await endUidX();
      const s = spied(r.helper);
      const first = await end(a, {
        node: { pid: na.pid, startTime: na.startTime },
        slot: 0,
        uid: r.base,
        helper: s.helper,
      });
      assert.equal(first.refusal, undefined, show(first));
      assert.ok(first.ms <= 1_000 && !first.fallback);
      // The helper's kill(-1) under slot 0's uid reaches no process of slot 1.
      assert.equal(startOf(nb.pid), nb.startTime, "slot 1's canary is still the same process");
      assert.deepEqual(plain(await ask(b, { k: "ping" })), { k: "pong", heldBytes: 0 });
      const second = await end(b, {
        node: { pid: nb.pid, startTime: nb.startTime },
        slot: 1,
        uid: r.base + 1,
        helper: s.helper,
      });
      assert.equal(second.refusal, undefined, show(second));
      assert.ok(second.ms <= 1_000 && !second.fallback);
      assert.deepEqual(s.asked, [0, 1]);
      assert.deepEqual(holdersOfRange(r.base, SLOTS), []);
    });
  },
);

test(
  "6c.E06 K3: a stray left between setpriv and the shell (sh -c 'sleep 30; :' restact-stray-<id>) goes with the slot: no process of the uid and no marker on a command line",
  K3,
  async () => {
    await inRange(async (r) => {
      const token = randomBytes(8).toString("hex");
      const marker = "restact-stray-" + token;
      const fixture = fileURLToPath(new URL("./fixtures/process/uid/stray.sh", import.meta.url));
      const c = await r.start(0, {
        slotPrefix: (uid) => [...slotArgv(uid), fixture, token],
      });
      const hello = await readyPid(c);
      const node = await found(c, hello, await scan([hello]));
      // The intercept: the stray exists, under the slot's uid, before the end.
      const stray = await until(
        () => {
          const p = lingering(marker);
          return p.length > 0 ? p : undefined;
        },
        5_000,
        "the stray with the marker on its command line",
      );
      for (const pid of stray)
        assert.equal(statusOf(pid)?.uid[0], r.base, "the stray runs as the slot's uid");
      const end = await endUidX();
      const s = spied(r.helper);
      const spy = spyKills();
      let res: EndResult;
      try {
        res = await end(c, {
          node: { pid: node.pid, startTime: node.startTime },
          slot: 0,
          uid: r.base,
          helper: s.helper,
        });
      } finally {
        spy.restore();
      }
      assert.equal(res.refusal, undefined, show(res));
      assert.equal(
        res.fallback,
        false,
        "the helper's sweep ended the stray, not the group SIGKILL",
      );
      assert.deepEqual(
        spy.sent.filter((k) => k.signal !== 0),
        [],
        "no signal from the host: " + show(spy.sent),
      );
      assert.deepEqual(lingering(marker), [], "no command line holds the marker");
      assert.deepEqual(holdersOfRange(r.base, SLOTS), [], "no process of the uid");
    });
  },
);

test(
  "6c.E07 K3: the test kills the helper, then ends a canary: the group fallback at once, proof-end, the canary gone",
  K3,
  async () => {
    await inRange(async (r) => {
      const c = await r.start(0);
      const hello = await readyPid(c);
      const node = await found(c, hello, await scan([hello]));
      const h = r.helper;
      // The host is root in the container: a SIGKILL to the helper's own pid, after its start time is read again.
      assert.equal(startOf(h.pid), h.startTime, "the pid is still the helper that was started");
      process.kill(h.pid, "SIGKILL");
      await until(
        () => (startOf(h.pid) !== h.startTime ? true : undefined),
        2_000,
        "the helper to end",
      );
      assert.deepEqual(
        plain(await ask(c, { k: "ping" })),
        { k: "pong", heldBytes: 0 },
        "the canary outlives the helper",
      );
      const end = await endUidX();
      const s = spied(h);
      const spy = spyKills();
      const t0 = Date.now();
      let res: EndResult;
      try {
        res = await end(c, {
          node: { pid: node.pid, startTime: node.startTime },
          slot: 0,
          uid: r.base,
          helper: s.helper,
        });
      } finally {
        spy.restore();
      }
      const took = Date.now() - t0;
      assert.deepEqual(s.asked, [0], "the helper was asked (the intercept fired)");
      assert.ok(
        s.answers.length === 1 && "code" in (s.answers[0] ?? {}),
        "a dead helper refuses: " + show(s.answers),
      );
      assert.equal(res.refusal?.code, "proof-end", show(res));
      assert.equal(res.fallback, true);
      assert.ok(took < 500, "the group kill came at once: " + String(took) + " ms");
      const groups = spy.sent.filter((k) => k.signal !== 0);
      assert.deepEqual(
        plain(groups),
        [{ pid: -c.spawned.pid, signal: "SIGKILL" }],
        "one group SIGKILL, by the spawned pid",
      );
      await until(
        () => (startOf(node.pid) !== node.startTime ? true : undefined),
        2_000,
        "the canary to be gone",
      );
      assert.deepEqual(
        await Promise.race([
          c.spawned.exited.then(() => "exited"),
          sleep(2_000).then(() => "late"),
        ]),
        "exited",
      );
    });
  },
);

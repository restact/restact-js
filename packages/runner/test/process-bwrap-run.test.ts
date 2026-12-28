// Task 6 (7f): the bubblewrap preset at run time (ADR 0024 section 8, the init kill first). bwrapRuntime(io) is the
// PresetRuntime that Task 5's executor calls: afterHello reads the init from descriptor 4's stream and checks it, end
// kills the init first.
//
// Pure tests (7f.01 to 7f.25) run against a fake child and a fake /proc. The seam the tests fix, which the plan left open:
// bwrapRuntime(io) takes a RunIo: the EndIo of bubblewrap.ts plus one optional member.
//   procEntries?(pids: readonly number[]): ProcEntry[]   the one scan afterHello judges (default: readProcEntries)
// endBubblewrap takes the EndIo (readStat, kill, now) and "{ spawned }" in place of a LiveCanary:
//   kill?(pid: number, signal: "SIGKILL"): void          how the init is signalled (default: process.kill)
// Every pid below is above the kernel's pid_max (4,194,304), so a signal that escapes the seam reaches nothing; the tests
// also wrap process.kill for the span of a test and fail when a fake pid is signalled through it.
//
// 7f.L01 starts a real sandbox (RESTACT_BWRAP=1, one sandbox, one Node child, ended in a finally) and needs Task 4's job
// mode; until that merges it skips with that reason. The scope line, from packages/runner:
//   RESTACT_BWRAP=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemorySwapMax=0 -p MemoryMax=2G -p RuntimeMaxSec=60 timeout -k 10 30 node --test --test-name-pattern='^7f\.L01 ' test/process-bwrap-run.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Spawned } from "../src/node/process/spawn.ts";
import type { BwrapStatus } from "../src/process/bubblewrap.ts";
import type { ProcEntry } from "../src/process/proof.ts";
import type { Refusal } from "../src/process/refusals.ts";
import { loadBwrapHost, W2 } from "./process-bwrap-helpers.ts";

const OUTER0 = 5_000_001;
const INIT0 = 5_000_002;
const NODE0 = 5_000_003;
const STRANGER0 = 5_000_009;
// The pids of the default world, for the tests that use one.
const INIT = INIT0;
const NODE = NODE0;
const STRANGER = STRANGER0;
const FAKE_MIN = 5_000_000;
const INIT_START = 4_000n;

type Found = { pid: number; startTime: bigint };
type RunningChild = { slot: number; spawned: Spawned; helloPid: number; found: Found };
type Verdict = { counted: boolean; why?: string; fallbackAt?: number };
type Runtime = {
  beforeStart?(slot: number): Refusal | undefined;
  afterHello?(c: RunningChild): Promise<Refusal | undefined>;
  end?(c: RunningChild): Promise<Verdict>;
  blocked?(): { message: string; fix: string } | undefined;
};
type RunIo = {
  readStat?: (pid: number) => string;
  procEntries?: (pids: readonly number[]) => ProcEntry[];
  kill?: (pid: number, signal: "SIGKILL") => void;
  now?: () => number;
};

// The module is read inside each test, so a missing file fails the test that needs it and not the whole file.
async function runtimeOf(io: RunIo): Promise<Runtime> {
  const m = (await import("../src/node/process/bwrapRun.ts")) as unknown as {
    bwrapRuntime?: (io?: RunIo) => Runtime;
  };
  if (typeof m.bwrapRuntime !== "function") {
    assert.fail("bwrapRuntime is not exported by src/node/process/bwrapRun.ts");
  }
  return m.bwrapRuntime(io);
}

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

type Proc = { startTime: bigint; ppid: number; nspid: number[] };

// The fake host: a /proc of the three processes of one sandbox, a fake outer, and the record of every signal.
function world(
  o: {
    childPid?: number | null;
    initPpid?: number;
    initDiesOnKill?: boolean;
    // The status stream shows child-pid only from this read on (1 = the first read); never when childPid is null.
    childPidFromRead?: number;
    // Added to every fake pid, so two worlds can share one runtime.
    off?: number;
    scanThrows?: boolean;
  } = {},
) {
  const off = o.off ?? 0;
  const OUTER = OUTER0 + off;
  const INIT = INIT0 + off;
  const NODE = NODE0 + off;
  const STRANGER = STRANGER0 + off;
  let statusReads = 0;
  const scans: (readonly number[])[] = [];
  const procs = new Map<number, Proc>([
    [INIT, { startTime: INIT_START, ppid: o.initPpid ?? OUTER, nspid: [INIT, 1] }],
    [NODE, { startTime: 4_100n, ppid: INIT, nspid: [NODE, 3] }],
    [STRANGER, { startTime: 3_000n, ppid: 1, nspid: [STRANGER] }],
  ]);
  const kills: { pid: number; signal: string }[] = [];
  let groupKills = 0;
  let outerAlive = true;
  let reaped = false;
  let resolveExit: (e: { code: number | null; signal: string | null; atMs: number }) => void = () =>
    undefined;
  const exited = new Promise<{ code: number | null; signal: string | null; atMs: number }>((r) => {
    resolveExit = r;
  });
  const exitOuter = (): void => {
    if (reaped) return;
    outerAlive = false;
    reaped = true;
    resolveExit({ code: null, signal: "SIGKILL", atMs: Date.now() });
  };
  const sandboxDies = (): void => {
    procs.delete(INIT);
    procs.delete(NODE);
    exitOuter();
  };
  const statusNow = (): BwrapStatus => {
    statusReads += 1;
    return o.childPid === null || statusReads < (o.childPidFromRead ?? 1)
      ? { k: "ok" }
      : { k: "ok", childPid: o.childPid ?? INIT };
  };
  const spawned = {
    id: "fake-id",
    pid: OUTER,
    argv: [],
    write() {},
    unsentBytes: () => 0,
    closeStdin() {},
    onStdout() {},
    stderrHead: () => "",
    stderrBytes: () => 0,
    exited,
    killGroup() {
      groupKills += 1;
      // A real Spawned sends nothing once the outer has exited.
      return !reaped;
    },
    reaped: () => reaped,
    status: async () => statusNow(),
    statusNow,
  } as unknown as Spawned;
  const io: RunIo = {
    readStat(pid) {
      if (pid === OUTER) return outerAlive ? statText(OUTER, 1_000n) : enoent();
      const p = procs.get(pid);
      return p === undefined ? enoent() : statText(pid, p.startTime);
    },
    procEntries: (pids) => {
      scans.push(pids);
      if (o.scanThrows) throw new Error("EIO");
      return [...procs].map(([pid, p]) => ({
        pid,
        ppid: p.ppid,
        nspid: p.nspid,
        startTime: p.startTime,
      }));
    },
    kill(pid, signal) {
      kills.push({ pid, signal });
      // The kernel's reading of ADR 0024 section 8: the init's death ends the namespace and the outer after it.
      if (pid === INIT && o.initDiesOnKill !== false) setTimeout(sandboxDies, 30);
    },
  };
  const child: RunningChild = {
    slot: 0,
    spawned,
    helloPid: 3,
    found: { pid: NODE, startTime: 4_100n },
  };
  return {
    io,
    child,
    procs,
    kills,
    groupKills: () => groupKills,
    exitOuter,
    sandboxDies,
    pids: { OUTER, INIT, NODE, STRANGER },
    statusReads: () => statusReads,
    scans,
  };
}

// process.kill is replaced for the span of fn, passing real pids through. A signal to a fake pid is recorded and refused.
async function guarded<T>(fn: () => Promise<T>): Promise<{ value: T; stray: number[] }> {
  const real = process.kill;
  const stray: number[] = [];
  process.kill = ((pid: number, signal?: string | number) => {
    if (Math.abs(pid) >= FAKE_MIN) {
      stray.push(pid);
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    }
    return real.call(process, pid, signal);
  }) as typeof process.kill;
  try {
    return { value: await fn(), stray };
  } finally {
    process.kill = real;
  }
}

const codeOf = (r: Refusal | undefined): string | undefined => r?.code;

// ---- 7f.01 to 7f.15: pure --------------------------------------------------------------------------------------------

test("7f.01 afterHello passes an init that is the outer's child with NSpid ending in 1, and refuses a wrong parent or a missing child-pid", {
  timeout: 15_000,
}, async () => {
  const ok = world();
  const rt = await runtimeOf(ok.io);
  assert.equal(await rt.afterHello?.(ok.child), undefined);

  const wrongParent = world({ initPpid: 1 });
  const r2 = await (await runtimeOf(wrongParent.io)).afterHello?.(wrongParent.child);
  assert.equal(codeOf(r2), "bwrap-init");

  const none = world({ childPid: null });
  const r3 = await (await runtimeOf(none.io)).afterHello?.(none.child);
  assert.equal(codeOf(r3), "bwrap-init");
  assert.equal(
    ok.kills.length + wrongParent.kills.length + none.kills.length,
    0,
    "afterHello signals nothing",
  );
});

test("7f.02 end kills the init first, never the group, and counts when the sandbox leaves within 1,000 ms", {
  timeout: 10_000,
}, async () => {
  const w = world();
  const rt = await runtimeOf(w.io);
  assert.equal(await rt.afterHello?.(w.child), undefined);
  const t0 = Date.now();
  const { value: v, stray } = await guarded(async () => rt.end?.(w.child));
  // The intercept fired: a rename of the seam or a direct process.kill leaves this record empty.
  assert.deepEqual(w.kills, [{ pid: INIT, signal: "SIGKILL" }]);
  assert.deepEqual(stray, [], "the init is signalled through io.kill");
  assert.equal(w.groupKills(), 0, "no group kill");
  assert.equal(v?.counted, true, JSON.stringify(v));
  assert.equal(v?.fallbackAt, undefined);
  assert.ok(Date.now() - t0 < 1_000, "ended inside the 1,000 ms wait");
});

test("7f.03 an outer reaped before the kill gets no signal, and an init still in /proc at 1,000 ms is not counted", {
  timeout: 10_000,
}, async () => {
  const w = world();
  const rt = await runtimeOf(w.io);
  assert.equal(await rt.afterHello?.(w.child), undefined);
  w.exitOuter();
  const { value: v, stray } = await guarded(async () => rt.end?.(w.child));
  assert.deepEqual(w.kills, [], "no signal to a pid whose parent was reaped");
  assert.deepEqual(stray, []);
  assert.equal(v?.counted, false, JSON.stringify(v));
  assert.equal(v?.fallbackAt, undefined, "killGroup sent nothing after the reap");
  // The init leaves later: a second end counts, since the exit is seen and init and Node are gone.
  w.sandboxDies();
  const second = await rt.end?.(w.child);
  assert.equal(second?.counted, true, JSON.stringify(second));
  assert.deepEqual(w.kills, []);
});

// ADR 0024 section 8: an outer that left first with the init and Node gone by start time has ended the sandbox, so the
// end counts without any signal (judgeEnd's proof-canary-lost is not a failure for a running child).
test("7f.07 an outer reaped first with the init and Node already gone counts, with no signal and no fallbackAt", {
  timeout: 10_000,
}, async () => {
  const w = world();
  const rt = await runtimeOf(w.io);
  assert.equal(await rt.afterHello?.(w.child), undefined);
  w.sandboxDies();
  const { value: v, stray } = await guarded(async () => rt.end?.(w.child));
  assert.equal(v?.counted, true, JSON.stringify(v));
  assert.equal(v?.why, undefined);
  assert.equal(v?.fallbackAt, undefined);
  assert.deepEqual(w.kills, []);
  assert.deepEqual(stray, []);
});

test("7f.04 an init whose start time changed since afterHello is not signalled", {
  timeout: 10_000,
}, async () => {
  const w = world();
  const rt = await runtimeOf(w.io);
  assert.equal(await rt.afterHello?.(w.child), undefined);
  // The pid is reused by another process: same number, a later start time.
  const init = w.procs.get(INIT) as Proc;
  w.procs.set(INIT, { ...init, startTime: init.startTime + 1n });
  setTimeout(() => {
    w.procs.delete(NODE);
    w.exitOuter();
  }, 100);
  const { value: v, stray } = await guarded(async () => rt.end?.(w.child));
  assert.deepEqual(w.kills, [], "a reused pid is not ours to kill");
  assert.deepEqual(stray, []);
  // The sandbox is gone by start time and the outer's exit is seen, so the end counts.
  assert.equal(v?.counted, true, JSON.stringify(v));
  assert.equal(v?.fallbackAt, undefined);
});

test("7f.05 endBubblewrap takes a running child's { spawned } as well as a canary", {
  timeout: 10_000,
}, async () => {
  // The outer is reaped, so the call signals nothing; the argument has no "started", which a running child does not
  // have. The parameter is typed { spawned }, so the typecheck holds this call.
  const w = world();
  w.exitOuter();
  const m = await loadBwrapHost();
  const { stray } = await guarded(async () => {
    const r = await m.endBubblewrap(
      { spawned: w.child.spawned },
      { node: w.child.found, init: { pid: INIT, startTime: INIT_START } },
      { readStat: w.io.readStat },
    );
    assert.ok(r.refusal !== undefined, "an outer that left first is proof-canary-lost");
  });
  assert.deepEqual(stray, []);
  // 6b's own end tests run unchanged against the changed signature: test/process-bwrap-end.test.ts (6b.E01 to 6b.E16).
});

// Negative: a forged child-pid naming a process that is not the outer's child must never be signalled.
test("7f.06 a child-pid naming a stranger is refused by afterHello and never signalled by end", {
  timeout: 10_000,
}, async () => {
  const w = world({ childPid: STRANGER });
  const rt = await runtimeOf(w.io);
  assert.equal(codeOf(await rt.afterHello?.(w.child)), "bwrap-init");
  const t0 = Date.now();
  const { value: v, stray } = await guarded(async () => rt.end?.(w.child));
  assert.deepEqual(w.kills, [], "no signal reached the stranger");
  assert.deepEqual(stray, []);
  // With no checked init only the child's own group is signalled, once, and the end is not counted.
  assert.equal(v?.counted, false);
  assert.equal(v?.why, "init-unchecked");
  assert.equal(w.groupKills(), 1);
  assert.ok(v?.fallbackAt !== undefined && v.fallbackAt >= t0, "fallbackAt names the group kill");
});

test("7f.08 with no checked init and the outer reaped first, no group signal is sent and no fallbackAt", {
  timeout: 10_000,
}, async () => {
  const w = world({ childPid: STRANGER });
  const rt = await runtimeOf(w.io);
  assert.equal(codeOf(await rt.afterHello?.(w.child)), "bwrap-init");
  w.exitOuter();
  const v = await rt.end?.(w.child);
  assert.equal(v?.counted, false);
  assert.equal(v?.fallbackAt, undefined);
  assert.deepEqual(w.kills, []);
});

// A child whose init was never checked ends by the child's group kill (ruling on #247): it counts once the outer has
// exited and the Node process found at hello is gone from /proc, by pid and start time. The status stream's child-pid
// was never checked, so it is never signalled.
test("7f.16 with no checked init the end kills the group once and is not counted while the outer has not exited", {
  timeout: 10_000,
}, async () => {
  const w = world({ childPid: STRANGER });
  const rt = await runtimeOf(w.io);
  assert.equal(codeOf(await rt.afterHello?.(w.child)), "bwrap-init");
  w.procs.delete(NODE);
  const { value: v, stray } = await guarded(async () => rt.end?.(w.child));
  assert.equal(w.groupKills(), 1, "the group is killed once on the first attempt");
  assert.equal(
    v?.counted,
    false,
    "Node is gone but the outer has not exited: " + JSON.stringify(v),
  );
  assert.deepEqual(w.kills, [], "the status stream's child-pid is never signalled");
  assert.deepEqual(stray, []);
});

test("7f.17 with no checked init the end is not counted while the outer has exited and /proc still holds found.pid with found.startTime, and counts once it is gone", {
  timeout: 10_000,
}, async () => {
  const w = world({ childPid: STRANGER });
  const rt = await runtimeOf(w.io);
  assert.equal(codeOf(await rt.afterHello?.(w.child)), "bwrap-init");
  w.exitOuter();
  const { value: v, stray } = await guarded(async () => rt.end?.(w.child));
  assert.equal(v?.counted, false, "Node still runs: " + JSON.stringify(v));
  w.procs.delete(NODE);
  const second = await guarded(async () => rt.end?.(w.child));
  assert.equal(second.value?.counted, true, JSON.stringify(second.value));
  assert.deepEqual(w.kills, []);
  assert.deepEqual([...stray, ...second.stray], []);
});

test("7f.18 with no checked init the end counts once the outer has exited and found.pid is absent from /proc", {
  timeout: 10_000,
}, async () => {
  const w = world({ childPid: STRANGER });
  const rt = await runtimeOf(w.io);
  assert.equal(codeOf(await rt.afterHello?.(w.child)), "bwrap-init");
  w.exitOuter();
  w.procs.delete(NODE);
  const { value: v, stray } = await guarded(async () => rt.end?.(w.child));
  assert.equal(v?.counted, true, JSON.stringify(v));
  assert.deepEqual(w.kills, [], "nothing but the group is ever signalled");
  assert.deepEqual(stray, []);
});

test("7f.19 with no checked init the end counts when found.pid exists with a different start time, a reused pid", {
  timeout: 10_000,
}, async () => {
  const w = world({ childPid: STRANGER });
  const rt = await runtimeOf(w.io);
  assert.equal(codeOf(await rt.afterHello?.(w.child)), "bwrap-init");
  w.exitOuter();
  const node = w.procs.get(NODE) as Proc;
  w.procs.set(NODE, { ...node, startTime: node.startTime + 1n });
  const { value: v, stray } = await guarded(async () => rt.end?.(w.child));
  assert.equal(v?.counted, true, JSON.stringify(v));
  assert.deepEqual(w.kills, [], "a reused pid is never signalled");
  assert.deepEqual(stray, []);
});

// A /proc read of found.pid that fails other than by absence, or returns text that does not parse, proves nothing about
// the Node process found at hello, so the end is not counted.
const unreadable: [string, (pid: number) => string][] = [
  [
    "EACCES",
    () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    },
  ],
  [
    "EMFILE",
    () => {
      throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
    },
  ],
  ["empty text", () => ""],
  ["garbage text", () => "not a stat line\n"],
];
for (const [i, [name, read]] of unreadable.entries()) {
  test(`7f.2${i} with no checked init and the outer exited, a found.pid stat read that gives ${name} is not counted`, {
    timeout: 10_000,
  }, async () => {
    const w = world({ childPid: STRANGER });
    let probed = 0;
    const io: RunIo = {
      ...w.io,
      readStat(pid) {
        if (pid !== w.child.found.pid) return w.io.readStat?.(pid) as string;
        probed += 1;
        return read(pid);
      },
    };
    const rt = await runtimeOf(io);
    assert.equal(codeOf(await rt.afterHello?.(w.child)), "bwrap-init");
    probed = 0;
    w.exitOuter();
    const { value: v, stray } = await guarded(async () => rt.end?.(w.child));
    assert.ok(probed > 0, "the seam was read for found.pid");
    assert.equal(v?.counted, false, JSON.stringify(v));
    assert.equal(v?.why, "init-unchecked");
    assert.deepEqual(w.kills, []);
    assert.deepEqual(stray, []);
  });
}

test("7f.24 with no checked init and the outer exited, a found.pid stat read that gives ENOENT or ESRCH counts as gone", {
  timeout: 10_000,
}, async () => {
  for (const code of ["ENOENT", "ESRCH"]) {
    const w = world({ childPid: STRANGER });
    let probed = 0;
    const io: RunIo = {
      ...w.io,
      readStat(pid) {
        if (pid !== w.child.found.pid) return w.io.readStat?.(pid) as string;
        probed += 1;
        throw Object.assign(new Error(code), { code });
      },
    };
    const rt = await runtimeOf(io);
    assert.equal(codeOf(await rt.afterHello?.(w.child)), "bwrap-init");
    probed = 0;
    w.exitOuter();
    const { value: v } = await guarded(async () => rt.end?.(w.child));
    assert.ok(probed > 0, "the seam was read for found.pid");
    assert.equal(v?.counted, true, code + " " + JSON.stringify(v));
  }
});

test("7f.09 an init that survives its kill gets one group kill at 1,000 ms, named by fallbackAt, and is not counted", {
  timeout: 10_000,
}, async () => {
  const w = world({ initDiesOnKill: false });
  const rt = await runtimeOf(w.io);
  assert.equal(await rt.afterHello?.(w.child), undefined);
  const t0 = Date.now();
  const { value: v } = await guarded(async () => rt.end?.(w.child));
  assert.deepEqual(w.kills, [{ pid: INIT, signal: "SIGKILL" }]);
  assert.equal(w.groupKills(), 1);
  assert.equal(v?.counted, false, JSON.stringify(v));
  assert.ok(
    v?.fallbackAt !== undefined && v.fallbackAt >= t0 + 1_000,
    "the group kill is at 1,000 ms",
  );
});

// The executor reads fallbackAt on its own clock. The clock here stands far from the wall clock, so a wall-clock stamp is
// a different number; 7f.09 holds when the kill goes out.
test("7f.25 fallbackAt is the group kill's time on the clock the runtime is given, with and without a checked init", {
  timeout: 10_000,
}, async () => {
  const cases = [
    { name: "no checked init", o: { childPid: STRANGER }, init: "bwrap-init" },
    { name: "an init that survives its kill", o: { initDiesOnKill: false }, init: undefined },
  ];
  for (const { name, o, init } of cases) {
    const w = world(o);
    const rt = await runtimeOf({ ...w.io, now: () => 700 });
    assert.equal(codeOf(await rt.afterHello?.(w.child)), init, name);
    const { value: v } = await guarded(async () => rt.end?.(w.child));
    assert.equal(w.groupKills(), 1, name);
    assert.equal(v?.counted, false, name);
    assert.equal(v?.fallbackAt, 700, name);
  }
});

test("7f.10 a child-pid that arrives on a later status read is accepted", {
  timeout: 10_000,
}, async () => {
  const w = world({ childPidFromRead: 5 });
  const rt = await runtimeOf(w.io);
  assert.equal(await rt.afterHello?.(w.child), undefined);
  assert.ok(w.statusReads() >= 5, "afterHello read the stream again");
});

test("7f.11 a child-pid that never arrives is refused as check status after 200 reads", {
  timeout: 15_000,
}, async () => {
  const w = world({ childPid: null });
  const rt = await runtimeOf(w.io);
  const t0 = Date.now();
  const r = await rt.afterHello?.(w.child);
  assert.equal(codeOf(r), "bwrap-init");
  assert.equal(((r as Refusal).values as Record<string, unknown>).check, "status");
  assert.equal(w.statusReads(), 200);
  assert.ok(Date.now() - t0 >= 1_500, "the reads are spaced, not a tight loop");
});

test("7f.12 two children on one runtime: each end signals only its own init", {
  timeout: 10_000,
}, async () => {
  const a = world();
  const b = world({ off: 100 });
  const kills: number[] = [];
  const io: RunIo = {
    readStat: (pid) =>
      (pid >= FAKE_MIN + 100 ? b.io.readStat?.(pid) : a.io.readStat?.(pid)) as string,
    procEntries: (pids) => [
      ...(a.io.procEntries?.(pids) ?? []),
      ...(b.io.procEntries?.(pids) ?? []),
    ],
    kill: (pid, signal) => {
      kills.push(pid);
      (pid >= FAKE_MIN + 100 ? b.io : a.io).kill?.(pid, signal);
    },
  };
  const rt = await runtimeOf(io);
  assert.equal(await rt.afterHello?.(a.child), undefined);
  assert.equal(await rt.afterHello?.(b.child), undefined);
  await guarded(async () => rt.end?.(b.child));
  assert.deepEqual(kills, [b.pids.INIT]);
  await guarded(async () => rt.end?.(a.child));
  assert.deepEqual(kills, [b.pids.INIT, a.pids.INIT]);
});

// afterHello must not read other guests' command lines: the scan names no hello pid.
test("7f.13 afterHello's /proc scan asks for no command lines", { timeout: 10_000 }, async () => {
  const w = world();
  const rt = await runtimeOf(w.io);
  assert.equal(await rt.afterHello?.(w.child), undefined);
  assert.deepEqual(w.scans, [[]]);
});

test("7f.14 a /proc scan that throws is a bwrap-init refusal with check scan", {
  timeout: 10_000,
}, async () => {
  const w = world({ scanThrows: true });
  const rt = await runtimeOf(w.io);
  const r = await rt.afterHello?.(w.child);
  assert.equal(codeOf(r), "bwrap-init");
  assert.equal(((r as Refusal).values as Record<string, unknown>).check, "scan");
  assert.equal(w.scans.length, 1, "the scan was called");
});

// The executor may hand end a different object for the same spawned child.
test("7f.15 end finds the recorded init through a copy of the child object", {
  timeout: 10_000,
}, async () => {
  const w = world();
  const rt = await runtimeOf(w.io);
  assert.equal(await rt.afterHello?.(w.child), undefined);
  const { value: v } = await guarded(async () => rt.end?.({ ...w.child }));
  assert.deepEqual(w.kills, [{ pid: INIT, signal: "SIGKILL" }]);
  assert.equal(v?.counted, true, JSON.stringify(v));
});

// ---- 7f.L01: a real sandbox -----------------------------------------------------------------------------------------

const childSource = readFileSync(new URL("../src/node/process/child.ts", import.meta.url), "utf8");
// Task 4's job mode replaces the line that ends the child with nothing written after its hello.
const JOB_MODE_MISSING = childSource.includes("this child runs no guest code")
  ? "Task 4 (the child's job mode) is not merged: the child ends after its hello"
  : false;

test("7f.L01 W2: a real child under the preset runs a JS job, end counts within 1,000 ms and nothing of its namespace is left", {
  ...W2,
  skip: W2.skip || JOB_MODE_MISSING,
}, async () => {
  const { checkProcessOptions } = await import("../src/process/options.ts");
  const { createHostChannel } = await import("../src/process/channel.ts");
  const { readProcEntries } = await import("../src/node/process/proof.ts");
  const { launcherFor } = await import("../src/node/process/launchers.ts");
  const { spawnChild } = await import("../src/node/process/spawn.ts");
  const { hostFacts, sleep } = await import("./process-proof-helpers.ts");
  const { layoutOf, needBwrap } = await import("./process-bwrap-helpers.ts");
  needBwrap();
  const host = await hostFacts();
  const checked = checkProcessOptions({});
  const spec = {
    launcher: launcherFor(checked, host, await layoutOf()),
    host,
    mode: "skip" as const,
    dataBytes: 896 * 1024 * 1024,
    taskLimit: checked.taskLimit as number,
    extraDescriptor: true,
  };
  const spawned = spawnChild(spec);
  const channel = createHostChannel({ pin: host.pin, integrity: host.integrity });
  const seen: { t: string; outcome?: unknown }[] = [];
  let helloPid: number | undefined;
  let failure: string | undefined;
  const pump = (): void => {
    for (;;) {
      const n = channel.next();
      if (n.k === "more") return;
      if (n.k === "ready") helloPid = n.pid;
      else if (n.k === "message") seen.push(n.m);
      else {
        failure = JSON.stringify(n);
        return;
      }
    }
  };
  spawned.onStdout((chunk) => {
    channel.push(chunk);
    pump();
  });
  const waitFor = async (f: () => boolean, ms: number, what: string): Promise<void> => {
    const end = Date.now() + ms;
    while (!f()) {
      assert.equal(failure, undefined, "the channel failed: " + String(failure));
      if (Date.now() > end) assert.fail(what + " did not happen within " + String(ms) + " ms");
      await sleep(10);
    }
  };
  try {
    await waitFor(() => helloPid !== undefined, 10_000, "the hello");
    const hello = helloPid as number;
    const node = readProcEntries([hello]).find(
      (e) => e.nspid?.at(-1) === hello && e.argv?.some((a) => a.includes(spawned.id)),
    );
    assert.ok(node?.startTime !== undefined, "the child is found in the host's /proc");
    const child: RunningChild = {
      slot: 0,
      spawned,
      helloPid: hello,
      found: { pid: node.pid, startTime: node.startTime },
    };
    const rt = await runtimeOf({});
    assert.equal(await rt.afterHello?.(child), undefined);
    const job = channel.job({
      kind: "run",
      source: "function invoke(input) { return input; }",
      input: new TextEncoder().encode("[1,2,3]"),
      http: false,
      log: false,
      ms: 2_000,
    });
    assert.ok(job.ok, "the job encodes");
    spawned.write(job.bytes);
    await waitFor(() => seen.some((m) => m.t === "done"), 10_000, "the job's done frame");
    const t0 = Date.now();
    const v = await rt.end?.(child);
    assert.equal(v?.counted, true, JSON.stringify(v));
    assert.ok(Date.now() - t0 < 1_250, "end counted inside 1,000 ms");
    const left = readProcEntries([hello]).filter((e) =>
      e.argv?.some((a) => a.includes(spawned.id)),
    );
    assert.deepEqual(left, [], "no process of the namespace is left in the host's /proc");
  } finally {
    spawned.killGroup();
  }
});

// ---- 6d.L02: a real pool under the reference argv, given as an operator's own (ADR 0024 slice 6d, task 5) ------------

test("6d.L02 B3: a real pool under the bubblewrap argv as an operator's reports operator and test", {
  skip:
    W2.skip ||
    (process.env.RESTACT_PROOF_LIVE === "1"
      ? false
      : "set RESTACT_PROOF_LIVE=1: this test starts a real pool, which runs the growing proof"),
  timeout: 120_000,
}, async () => {
  const host = (await import("../src/node/process/host.ts")).readHostFacts();
  const { bwrapArgv, INSIDE } = await import("../src/process/bubblewrap.ts");
  const layout = (await import("../src/node/process/bubblewrap.ts")).readSystemLayout();
  const argv = [...bwrapArgv({ node: host.node, root: host.root, layout })];
  // An operator's launcher has no status descriptor.
  const at = argv.indexOf("--json-status-fd");
  assert.ok(at > 0, "the reference argv has the status descriptor to take out");
  argv.splice(at, 2);
  const { createProcessPool } = await import("../src/node/process/pool.ts");
  const p = await createProcessPool({
    trustedLauncher: true,
    memoryLimitBytes: 939_524_096,
    size: 2,
    maxProcesses: 3,
    launcher: { argv, node: INSIDE.node, root: INSIDE.root },
  });
  try {
    assert.equal(p.containment.preset, "operator");
    assert.equal(p.containment.reach, "test");
    const { bytes, verb } = await import("./invoke-helpers.ts");
    const out = await p.invoke(verb("return input"), bytes("x"), { deadlineMs: 20_000 });
    assert.deepEqual(out.ok ? out.value : out.error, bytes("x"));
  } finally {
    await p.close();
  }
});

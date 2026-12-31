// B3 tests of the startup proof (ADR 0024 section 6, slice 6a, task 6a.7, tests 6a.R14 to 6a.R17): canaries that grow
// memory to a stop and are refused one 64 MiB request, a deliberate survivor, and the whole proof. Figures are the
// 896 to 2688 MiB range's, at the least limit, 896 MiB.
//
// Who may run them: only the maintainer's approved command lines, never an agent. Every 6a test is skipped
// unless RESTACT_PROOF_LIVE=1; CI sets it. On a development machine they run one at a time, each by the scope line
// below, in the order R15, R16, R14, R17, then the file whole, each after the one before it passed.
//
// The 6b tests (the startup proof under the bubblewrap preset, ADR 0024 section 6, slice 6b, task 6b.5) start the real
// /usr/bin/bwrap: they are skipped unless RESTACT_BWRAP=1, and 6b.R15 to 6b.R17, which also grow memory, unless
// RESTACT_PROOF_LIVE=1 as well. With RESTACT_BWRAP=1 a missing bwrap or a refused user namespace fails them. The
// maintainer's orchestrator runs them on Node 22.23.4 only, by the lines below, in this order, each after the one
// before it passed: 6b.R04 and 6b.R05, 6b.R15, 6b.R16, 6b.R17.
//
// The scope lines (ADR 0024 section 6), from packages/runner:
//   pnpm exec node -v    # must print v22.23.4; if not, put ~/.local/share/mise/shims first on PATH
//   systemd-run --user --scope -q -p TasksMax=512 -p MemoryMax=8G -p MemorySwapMax=0 timeout 600 node scripts/ensure-gen.ts
//   RESTACT_PROOF_LIVE=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemoryMax=2G -p MemorySwapMax=0 -p RuntimeMaxSec=90 timeout -k 10 60 node --test --test-name-pattern='^6a\.R15 ' test/process-proof-live.test.ts
//   RESTACT_PROOF_LIVE=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemoryMax=3G -p MemorySwapMax=0 -p RuntimeMaxSec=120 timeout -k 10 90 node --test --test-name-pattern='^6a\.R16 ' test/process-proof-live.test.ts
//   RESTACT_PROOF_LIVE=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemoryMax=1G -p MemorySwapMax=0 -p RuntimeMaxSec=60 timeout -k 10 30 node --test --test-name-pattern='^6a\.R14 ' test/process-proof-live.test.ts
//   RESTACT_PROOF_LIVE=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemoryMax=3G -p MemorySwapMax=0 -p RuntimeMaxSec=240 timeout -k 10 180 node --test --test-name-pattern='^6a\.R17 ' test/process-proof-live.test.ts
//   RESTACT_PROOF_LIVE=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemoryMax=3G -p MemorySwapMax=0 -p RuntimeMaxSec=420 timeout -k 10 360 node --test test/process-proof-live.test.ts
//
// The 6b lines (scope MemoryMax / RuntimeMaxSec / timeout):
//   RESTACT_BWRAP=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemoryMax=2G -p MemorySwapMax=0 -p RuntimeMaxSec=120 timeout -k 10 90 node --test --test-name-pattern='^6b\.R0[45] ' test/process-proof-live.test.ts
//   RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemoryMax=2G -p MemorySwapMax=0 -p RuntimeMaxSec=90 timeout -k 10 60 node --test --test-name-pattern='^6b\.R15 ' test/process-proof-live.test.ts
//   RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemoryMax=3G -p MemorySwapMax=0 -p RuntimeMaxSec=120 timeout -k 10 90 node --test --test-name-pattern='^6b\.R16 ' test/process-proof-live.test.ts
//   RESTACT_BWRAP=1 RESTACT_PROOF_LIVE=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemoryMax=3G -p MemorySwapMax=0 -p RuntimeMaxSec=240 timeout -k 10 180 node --test --test-name-pattern='^6b\.R17 ' test/process-proof-live.test.ts
//
// Bounds, by construction:
//  - No test grows past its own stop plus one 64 MiB request: a canary stops itself at the stop it is given (R15 1120
//    MiB with no data limit by design, then its 64 MiB request is granted: about 1481 MiB resident in the 2 GiB scope;
//    R16 growerStop(896 MiB, V0) from the host's read of each canary's VmData, 32 MiB short of the limit, and the data
//    limit refuses the 64 MiB request that follows: about 2058 MiB resident in the 3 GiB scope when it fails).
//  - At most 3 canaries alive at once in every test (R17's proof: 6 in all), each with a process group of its own,
//    ended by a group SIGKILL; RLIMIT_CPU 300 s is only the backstop of a looping canary. The finally of each test
//    group-kills every canary it started and waits at most 1 s for each.
//  - R14 starts one idle canary outside its group on purpose; its stdin is a FIFO that never ends, so only the
//    finally's signal to the pid found by its id ends it, and the test then asserts that no process holds the id.
//  - Every wait has a timeout and no loop starts a canary: every count is written at its test.
//  - Bounds of the 6b tests, written again at each test: 6b.R04 1 canary (W2, never grows, about 100 MiB resident);
//    6b.R05 0 canaries (W0, one bwrap --version run by the probe); 6b.R15 1 canary (W3, stop 1120 MiB then a granted
//    64 MiB request, 1184 MiB, 2 GiB scope); 6b.R16 2 canaries at once (W3, growerStop's stop then a refused 64 MiB
//    request, about 2.0 GiB resident, 3 GiB scope); 6b.R17 7 canaries in all, at most 3 at once (the control, two
//    growers, three end canaries, one reap canary; peak R16's, 3 GiB scope). No test grows past its planned stop plus
//    one 64 MiB request, every wait has a timeout and no loop starts a canary.
//  - Every 6b canary is ended in a finally by guardedInitFirst: the init's SIGKILL (its pid checked against the
//    host's /proc), then the group's, then the wait of process-leaving.ts by start time, then a SIGKILL by pid to what is left
//    and an assertion that nothing holding the canary's id remains. A leftover sandbox is bounded by the scope line's
//    RuntimeMaxSec.
//  - proof.ts's shapes are the ones process-proof.test.ts lists at its marker line.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { reapCanary } from "../src/node/process/proof.ts";
import type { Spawned } from "../src/node/process/spawn.ts";
import { encodeProbe } from "../src/process/frames.ts";
import { checkProcessOptions, MEMORY_LIMIT, MIB } from "../src/process/options.ts";
import { parseStat } from "../src/process/procfs.ts";
import {
  EXTRA_FD,
  findChild,
  growerStop,
  type ProcEntry,
  planProof,
} from "../src/process/proof.ts";
import { ProcessPoolRefusedError, type Refusal } from "../src/process/refusals.ts";
import {
  guardedInitFirst,
  judge,
  type Live,
  layoutOf,
  loadLaunchers,
  needBwrap,
  readyPid,
  scan,
  spyKills,
  startOf,
  startOne,
  until,
  WSKIP,
} from "./process-bwrap-helpers.ts";
import {
  awaitReady,
  holders,
  hostFacts,
  killHolders,
  LINUX,
  launcherPath,
  plain,
  reapAll,
  show,
  startCanary,
  vmDataBytes,
} from "./process-proof-helpers.ts";

const GATE =
  process.platform !== "linux"
    ? LINUX
    : process.env["RESTACT_PROOF_LIVE"] === "1"
      ? false
      : "set RESTACT_PROOF_LIVE=1: this test grows memory or leaves a survivor on purpose and runs only by the maintainer's approved command lines";
// The 6b growers need both gates; 6b.R04 and 6b.R05 need only RESTACT_BWRAP.
const W3 = GATE !== false ? GATE : WSKIP;
const L = MEMORY_LIMIT.min; // 896 MiB
const R = 512 * MIB; // the code range allowance of ADR 0024 section 5
const STEP = 16 * MIB;
const FINAL = 64 * MIB; // the request the kernel refuses a grower and grants the control
const STEP_COST = STEP + 4096; // a step's VmData cost, for the drift figure
const loadProof = () => import("../src/node/process/proof.ts");
const mib = (n: number): string => `${(n / MIB).toFixed(1)} MiB`;

// The one scan every test uses to find its canaries, by the proof's own finder.
async function find(entries: readonly ProcEntry[], c: { spawned: Spawned }, hello: number) {
  const f = findChild(entries, c.spawned.argv, hello);
  assert.equal(f.k, "one", show(f));
  if (f.k !== "one") throw new Error("not found");
  return f;
}

test("6a.R14 B3, 1 idle canary outside its group: the end check says proof-end (gone), and the finally leaves no process with the id", {
  skip:
    GATE === false && !existsSync("/usr/bin/setsid") && !existsSync("/bin/setsid")
      ? "setsid is not installed"
      : GATE,
  timeout: 30_000,
}, async () => {
  // Bounds: class B3, 1 canary alive at once (1 in all), idle at about 95 MiB resident under the shell's data limit of
  // 896 MiB, allocates nothing; timeout 30 s. The finally SIGKILLs the pid found by the id (the canary's stdin never
  // reaches end of file) and waits at most 1 s.
  const spawns: Spawned[] = [];
  let id: string | undefined;
  try {
    const { readProcEntries, endCanary } = await loadProof();
    const c = await startCanary({ prefix: ["/bin/sh", launcherPath("setsid-escape.sh")] });
    spawns.push(c.spawned);
    id = c.spawned.id;
    const hello = await awaitReady(c);
    const found = await find(readProcEntries([hello]), c, hello);
    // The premise: the canary is not in the group the host would kill.
    const pgrp = parseStat(readFileSync(`/proc/${found.pid}/stat`, "utf8"))?.pgrp;
    assert.notEqual(pgrp, c.spawned.pid, "the canary left the spawned process's group");
    const refusal = await endCanary(c, { pid: found.pid, startTime: found.startTime });
    assert.equal(refusal?.code, "proof-end", show(refusal));
    const values = (refusal as Refusal).values as Record<string, unknown>;
    assert.equal(values["check"], "gone");
    assert.equal(String(values["pid"]), String(found.pid));
  } finally {
    // The group kill misses a canary that left its group; the signal by pid reaches it.
    for (const s of spawns) s.closeStdin();
    if (id !== undefined) await killHolders(id);
    await reapAll(spawns);
  }
  assert.deepEqual(holders(id ?? "no-spawn"), [], "no process holds the proof's id");
});

test("6a.R15 B3, 1 canary with no data limit: it grows to its own stop of 1120 MiB, is granted its 64 MiB final request and reports refused false", {
  skip: GATE,
  timeout: 60_000,
}, async (t) => {
  // Bounds: class B3, 1 canary alive at once (1 in all), no data limit by design, its own stop at 1120 MiB (1.25 times
  // 896 MiB) plus a granted 64 MiB request, about 1481 MiB resident with Node and the harness, in a 2 GiB scope;
  // timeout 60 s (hello 10 s, grow 30 s).
  // The finally group-kills it and waits at most 1 s.
  const spawns: Spawned[] = [];
  try {
    const { readProcEntries, awaitAnswer } = await loadProof();
    const c = await startCanary({ dataBytes: "unlimited" });
    spawns.push(c.spawned);
    const hello = await awaitReady(c);
    const found = await find(readProcEntries([hello]), c, hello);
    const stop = 1120 * MIB;
    const t0 = performance.now();
    const answer = await awaitAnswer(c, { k: "grow", stopBytes: stop }, 30_000);
    const took = performance.now() - t0;
    assert.equal(answer.k, "report", show(answer));
    if (answer.k !== "report") return;
    const r = plain(answer.report) as { k: string; reachedBytes: number; refused: boolean };
    assert.equal(r.k, "grown");
    assert.equal(r.refused, false, "no limit held it, so nothing refused it");
    assert.equal(
      r.reachedBytes,
      stop + FINAL,
      `reached ${mib(r.reachedBytes)}, the stop ${mib(stop)} plus the granted 64 MiB request`,
    );
    // The host's own read: every byte written counts in VmData.
    assert.ok(vmDataBytes(found.pid) >= r.reachedBytes);
    // The growth time is what the deadline of 30 s is sized from.
    t.diagnostic(`R15 reached ${mib(r.reachedBytes)} in ${took.toFixed(0)} ms`);
  } finally {
    await reapAll(spawns);
  }
});

test("6a.R16 B3, 2 canaries at once under 896 MiB: both are refused inside the band and both answer pong holding it", {
  skip: GATE,
  timeout: 60_000,
}, async (t) => {
  // Bounds: class B3, 2 canaries alive at once (2 in all), a data limit of 896 MiB each, a stop that growerStop plans
  // from each canary's own VmData (736 MiB on Node 22, 224 MiB on Node 24), then one 64 MiB request that the
  // limit refuses; a failure (the request granted) is about 2058 MiB resident in a 3 GiB scope; timeout 60 s. The
  // finally group-kills both, at most 1 s each.
  const spawns: Spawned[] = [];
  try {
    const { readProcEntries, awaitAnswer } = await loadProof();
    const a = await startCanary();
    spawns.push(a.spawned);
    const b = await startCanary();
    spawns.push(b.spawned);
    const cs = [a, b] as const;
    const hellos = await Promise.all(cs.map((c) => awaitReady(c)));
    const entries = readProcEntries(hellos);
    const found = await Promise.all(cs.map((c, i) => find(entries, c, hellos[i] as number)));
    // The state report comes first, as in prove: it starts the pool threads that count in VmData, so V0 is read
    // after it.
    const states = await Promise.all(
      cs.map((c) => awaitAnswer(c, { k: "report", fds: [EXTRA_FD] }, 10_000)),
    );
    for (const [i, s] of states.entries()) {
      assert.equal(
        s.k === "report" ? (plain(s.report) as { k?: unknown }).k : s.k,
        "state",
        "the canary answered the state probe before V0 was read: " + show(s),
      );
      const f = found[i] as { pid: number };
      const stack = /^Max stack size\s+(\S+)\s+(\S+)/m.exec(
        readFileSync(`/proc/${String(f.pid)}/limits`, "utf8"),
      );
      const threads = /^Threads:\s+(\d+)/m.exec(
        readFileSync(`/proc/${String(f.pid)}/status`, "utf8"),
      );
      t.diagnostic(
        `R16 canary ${String(i)} stack soft ${stack?.[1] ?? "absent"} hard ${stack?.[2] ?? "absent"}, Threads ${threads?.[1] ?? "absent"}, VmData after the state ${mib(vmDataBytes(f.pid))}`,
      );
    }
    // The host plans each stop from its own read of the canary's VmData, the read the proof makes after the state.
    const before = found.map((f) => vmDataBytes(f.pid));
    const stops = before.map((v0) => growerStop(L, v0));
    const answers = await Promise.all(
      cs.map((c, i) => awaitAnswer(c, { k: "grow", stopBytes: stops[i] as number }, 30_000)),
    );
    const low = Math.ceil((L - R) / 2);
    const reached: number[] = [];
    for (const [i, answer] of answers.entries()) {
      assert.equal(
        answer.k,
        "report",
        show(answer) + "; stderr: " + (cs[i] as (typeof cs)[number]).spawned.stderrHead(),
      );
      if (answer.k !== "report") return;
      const g = plain(answer.report) as { k: string; reachedBytes: number; refused: boolean };
      assert.equal(g.k, "grown");
      const v0 = before[i] as number;
      const stop = stops[i] as number;
      const v1 = vmDataBytes((found[i] as { pid: number }).pid);
      // The drift is what VmData changed beyond the steps' cost; the plan's headroom has to absorb it.
      const drift = v1 - v0 - (stop / STEP) * STEP_COST;
      t.diagnostic(
        `R16 grower ${String(i)} stop ${mib(stop)}, reached ${mib(g.reachedBytes)}, V0 ${mib(v0)}, V1 ${mib(v1)}, L - V1 ${mib(L - v1)}, drift ${mib(drift)}, band ${mib(low)} to ${mib(L)}`,
      );
      assert.equal(
        g.refused,
        true,
        "the data limit has to refuse the 64 MiB request that follows the stop",
      );
      assert.equal(g.reachedBytes, stop, "a refused grower reports the stop the host planned");
      assert.ok(g.reachedBytes <= L, `reached ${mib(g.reachedBytes)}, above the limit ${mib(L)}`);
      assert.ok(
        g.reachedBytes >= low,
        `reached ${mib(g.reachedBytes)}, below the band's ${mib(low)}`,
      );
      // The host's own read, after the grow: at least what was written, at most the limit.
      const vm = vmDataBytes((found[i] as { pid: number }).pid);
      assert.ok(vm >= g.reachedBytes && vm <= L, `VmData ${mib(vm)}`);
      reached.push(g.reachedBytes);
    }
    // Both still answer, holding what they grew.
    const pongs = await Promise.all(cs.map((c) => awaitAnswer(c, { k: "ping" }, 10_000)));
    for (const [i, answer] of pongs.entries()) {
      assert.equal(answer.k, "report", show(answer));
      if (answer.k !== "report") return;
      const p = plain(answer.report) as { k: string; heldBytes: number };
      assert.equal(p.k, "pong");
      assert.ok(p.heldBytes >= (reached[i] as number), `holds ${mib(p.heldBytes)}`);
    }
  } finally {
    await reapAll(spawns);
  }
});

test("6a.R17 B3, the whole proof at 896 MiB, size 2, maxProcesses 3, reach skip: it resolves with reach skipped and leaves no process with any of its ids", {
  skip: GATE,
  timeout: 120_000,
}, async () => {
  // Bounds: class B3, at most 3 canaries alive at once (6 in all: the control, two growers, three end canaries), as R15
  // then as R16 then idle canaries, the peak R16's (about 2.0 GiB resident on Node 22) in a 3 GiB scope; timeout 120 s.
  // The finally group-kills every canary the proof started (seen through onSpawn) and waits at most 1 s for each.
  const spawns: Spawned[] = [];
  let alive = 0;
  let peak = 0;
  try {
    const { prove } = await loadProof();
    const host = await hostFacts();
    const proof = await prove({
      memoryLimitBytes: L,
      size: 2,
      maxProcesses: 3,
      maxQueuedBytes: 256 * MIB,
      reach: "skip",
      launcher: { prefix: [], node: host.node, root: host.root },
      onSpawn: (s: Spawned) => {
        spawns.push(s);
        alive += 1;
        peak = Math.max(peak, alive);
        void s.exited.then(() => {
          alive -= 1;
        });
      },
    });
    assert.equal(proof.reach, "skipped");
    assert.equal(proof.dataLimitBytes, L);
    assert.ok(proof.control.reachedBytes >= 1120 * MIB, mib(proof.control.reachedBytes));
    for (const g of proof.growers) {
      assert.ok(
        g.reachedBytes >= Math.ceil((L - R) / 2) && g.reachedBytes <= L,
        mib(g.reachedBytes),
      );
    }
    assert.ok(
      proof.ended.slowestMs <= 1_000,
      `the slowest end took ${String(proof.ended.slowestMs)} ms`,
    );
    assert.equal(proof.host.pid, process.pid);
    assert.equal(proof.host.pidNamespace, readlinkSync("/proc/self/ns/pid"));
    // The interception fired: every canary of the plan went through the spawn.
    assert.equal(spawns.length, 6, "1 control, 2 growers and 3 end canaries");
    assert.ok(peak <= 3, `at most 3 canaries alive at once, saw ${String(peak)}`);
    // Right after prove resolves, before this test's own cleanup: a leak by prove would show here.
    for (const s of spawns)
      assert.deepEqual(holders(s.id), [], `prove left a process holding ${s.id}`);
  } finally {
    for (const s of spawns) s.killGroup();
    await reapAll(spawns);
    for (const s of spawns) await killHolders(s.id);
  }
  // The check after the cleanup stays: the finally's own end must have left nothing either.
  for (const s of spawns) assert.deepEqual(holders(s.id), [], `a process still holds ${s.id}`);
});

// ============================== 6b.R04 to 6b.R17: the proof under the bubblewrap preset ==============================
//
// Seams these tests use:
//  - reapCanary(c: LiveCanary, f: { init: { pid: number; startTime: bigint } }): Promise<Refusal | undefined>, exported
//    by src/node/process/proof.ts: step 5. It SIGKILLs the canary's outer alone (the spawned pid, or its group), never
//    the init or Node by pid, waits up to 1 s for the init to be gone by start time (a zombie is not gone), and gives
//    judgeReap's refusal, or undefined.
//  - prove with a launcher that has a preset probes the option set first (a refusal is bwrap-options and no canary
//    starts), checks each identity with judgeInit, ends each canary with endBubblewrap, and after step 3 starts one
//    idle reap canary for step 5. ContainmentProof gains preset?: { name: "bubblewrap"; version: string }, the version
//    being the first line of bwrap's --version as probeBubblewrap reports it.
test("6b.R04 W2, 1 canary under the preset: step 5 kills the outer alone and the init is gone within 1 s", {
  skip: WSKIP,
  timeout: 30_000,
}, async () => {
  // Bounds: class W2, 1 canary alive at once (1 in all), idle at about 100 MiB resident under a data limit of 896 MiB,
  // 3 processes plus Node's threads; timeout 30 s. guardedInitFirst ends it at the end of the test.
  const lives: Live[] = [];
  await guardedInitFirst(lives, async () => {
    const c = await startOne();
    lives.push(c);
    const hello = await readyPid(c);
    const { node, init } = await judge(c, hello, await scan([hello]));
    assert.ok(!("code" in init), "the init is identified before step 5: " + show(init));
    if ("code" in init) return;
    // --new-session: the outer's group holds the outer alone, so the kill below reaches nothing else by group.
    const initStat = parseStat(readFileSync("/proc/" + String(init.pid) + "/stat", "utf8"));
    assert.ok(initStat !== undefined, "the init's stat is readable");
    assert.notEqual(initStat?.pgrp, c.spawned.pid, "the init is outside the outer's process group");
    const spy = spyKills();
    let refusal: Refusal | undefined;
    const t0 = performance.now();
    try {
      refusal = await reapCanary(c, { init });
    } finally {
      spy.restore();
    }
    const took = performance.now() - t0;
    assert.equal(refusal, undefined, show(refusal));
    // The intercept fired: a SIGKILL went to the outer, by its pid or its group.
    const outer = spy.sent.filter(
      (k) => (k.pid === c.spawned.pid || k.pid === -c.spawned.pid) && k.signal === "SIGKILL",
    );
    assert.ok(outer.length >= 1, "no SIGKILL to the outer was seen: " + show(spy.sent));
    // Negative: the host never signals the init or Node; their end is the kernel's, through the outer's death.
    for (const pid of [init.pid, node.pid]) {
      const direct = spy.sent.filter((k) => k.pid === pid && k.signal !== 0);
      assert.deepEqual(direct, [], "a signal went to " + String(pid) + " directly");
    }
    // The test's own view, with none of the code under test: the init and Node are gone by start time within 1 s.
    await until(
      () => (startOf(init.pid) !== init.startTime ? true : undefined),
      1_000,
      "the init " + String(init.pid) + " to be gone",
    );
    await until(
      () => (startOf(node.pid) !== node.startTime ? true : undefined),
      1_000,
      "Node " + String(node.pid) + " to be gone",
    );
    assert.ok(took < 1_500, "step 5 took " + String(took) + " ms");
    assert.equal((await c.spawned.exited).signal, "SIGKILL");
  });
});

test("6b.R05 W0, prove with --no-such-option in the launcher rejects bwrap-options and calls onSpawn never", {
  skip: WSKIP,
  timeout: 30_000,
}, async () => {
  // Bounds: class W0, 0 canaries, one bwrap --version run by the option probe (one process, no namespace, under 4
  // MiB), a second run of --version for the version text; timeout 30 s. If the probe is missing, the proof would start
  // a canary: the finally group-kills whatever onSpawn saw.
  needBwrap();
  const spawns: Spawned[] = [];
  try {
    const host = await hostFacts();
    const checked = checkProcessOptions({});
    const { launcherFor } = await loadLaunchers();
    const real = launcherFor(checked, host, await layoutOf());
    assert.equal(real.prefix.at(-1), "--", "the preset's prefix ends in --");
    // The unknown option goes before the closing --, where bubblewrap parses options.
    const launcher = { ...real, prefix: [...real.prefix.slice(0, -1), "--no-such-option", "--"] };
    const { prove } = await loadProof();
    let caught: unknown;
    try {
      await prove({
        memoryLimitBytes: L,
        size: 2,
        maxProcesses: 3,
        maxQueuedBytes: 256 * MIB,
        reach: "test",
        ...(checked.taskLimit === undefined ? {} : { taskLimit: checked.taskLimit }),
        launcher,
        onSpawn: (s: Spawned) => {
          spawns.push(s);
        },
      });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof ProcessPoolRefusedError, "prove rejected: " + String(caught));
    const probe = caught.refusals.find((r) => r.code === "bwrap-options");
    assert.ok(probe !== undefined, "bwrap-options is among " + show(caught.refusals));
    const v = probe.values as Record<string, unknown>;
    assert.match(
      String(v["status"]),
      /^exit [1-9][0-9]*$/,
      "bubblewrap exits non-zero on an unknown option",
    );
    assert.notEqual(String(v["version"]), "", "the version is read from --version");
    assert.deepEqual(spawns, [], "no canary was started: the probe came first");
  } finally {
    for (const s of spawns) s.killGroup();
    await reapAll(spawns);
    for (const s of spawns) await killHolders(s.id);
  }
});

test("6b.R15 W3, 1 canary under the preset with no data limit: it reaches its stop of 1120 MiB, is granted the 64 MiB request and reports refused false", {
  skip: W3,
  timeout: 60_000,
}, async (t) => {
  // Bounds: class W3, 1 canary alive at once (1 in all), no data limit by design, stop 1120 MiB plus a granted 64 MiB
  // request: 1184 MiB, about 1.5 GiB resident with Node and the harness, in a 2 GiB scope; timeout 60 s (hello 10 s,
  // grow 30 s). The finally ends it init first.
  const lives: Live[] = [];
  await guardedInitFirst(lives, async () => {
    const { readProcEntries, awaitAnswer } = await loadProof();
    const c = await startOne({ dataBytes: "unlimited" });
    lives.push(c);
    const hello = await readyPid(c);
    const found = await find(readProcEntries([hello]), c, hello);
    const stop = 1120 * MIB;
    const t0 = performance.now();
    const answer = await awaitAnswer(c, { k: "grow", stopBytes: stop }, 30_000);
    const took = performance.now() - t0;
    assert.equal(answer.k, "report", show(answer));
    if (answer.k !== "report") return;
    const r = plain(answer.report) as { k: string; reachedBytes: number; refused: boolean };
    assert.equal(r.k, "grown");
    assert.equal(r.refused, false, "no limit held it, so nothing refused it");
    assert.equal(
      r.reachedBytes,
      stop + FINAL,
      "reached " +
        mib(r.reachedBytes) +
        ", the stop " +
        mib(stop) +
        " plus the granted 64 MiB request (1184 MiB)",
    );
    assert.ok(vmDataBytes(found.pid) >= r.reachedBytes);
    t.diagnostic("6b.R15 reached " + mib(r.reachedBytes) + " in " + took.toFixed(0) + " ms");
  });
});

test("6b.R16 W3, 2 canaries at once under the preset and 896 MiB: both are refused at the stop the host planned and both answer pong holding it", {
  skip: W3,
  timeout: 60_000,
}, async (t) => {
  // Bounds: class W3, 2 canaries alive at once (2 in all), a data limit of 896 MiB each, a stop that growerStop plans
  // from each canary's own VmData, then one 64 MiB request that the limit refuses; a failure (the request granted) is
  // about 2058 MiB resident plus a few MiB of bubblewrap processes, in a 3 GiB scope; timeout 60 s. The finally ends
  // both init first.
  const lives: Live[] = [];
  await guardedInitFirst(lives, async () => {
    const { readProcEntries, awaitAnswer } = await loadProof();
    const a = await startOne();
    lives.push(a);
    const b = await startOne();
    lives.push(b);
    const cs = [a, b] as const;
    const hellos = await Promise.all(cs.map((c) => readyPid(c)));
    const entries = readProcEntries(hellos);
    const found = await Promise.all(cs.map((c, i) => find(entries, c, hellos[i] as number)));
    // The state report comes first, as in prove: it starts the pool threads that count in VmData, so V0 is read
    // after it.
    const states = await Promise.all(
      cs.map((c) => awaitAnswer(c, { k: "report", fds: [EXTRA_FD] }, 10_000)),
    );
    for (const [i, st] of states.entries()) {
      assert.equal(
        st.k === "report" ? (plain(st.report) as { k?: unknown }).k : st.k,
        "state",
        "the canary answered the state probe before V0 was read: " + show(st),
      );
      const f = found[i] as { pid: number };
      const stack = /^Max stack size\s+(\S+)\s+(\S+)/m.exec(
        readFileSync("/proc/" + String(f.pid) + "/limits", "utf8"),
      );
      const threads = /^Threads:\s+(\d+)/m.exec(
        readFileSync("/proc/" + String(f.pid) + "/status", "utf8"),
      );
      t.diagnostic(
        "6b.R16 canary " +
          String(i) +
          " stack soft " +
          (stack?.[1] ?? "absent") +
          " hard " +
          (stack?.[2] ?? "absent") +
          ", Threads " +
          (threads?.[1] ?? "absent") +
          ", VmData after the state " +
          mib(vmDataBytes(f.pid)),
      );
    }
    const before = found.map((f) => vmDataBytes(f.pid));
    const stops = before.map((v0) => growerStop(L, v0));
    const answers = await Promise.all(
      cs.map((c, i) => awaitAnswer(c, { k: "grow", stopBytes: stops[i] as number }, 30_000)),
    );
    const low = Math.ceil((L - R) / 2);
    const reached: number[] = [];
    for (const [i, answer] of answers.entries()) {
      assert.equal(
        answer.k,
        "report",
        show(answer) + "; stderr: " + (cs[i] as (typeof cs)[number]).spawned.stderrHead(),
      );
      if (answer.k !== "report") return;
      const g = plain(answer.report) as { k: string; reachedBytes: number; refused: boolean };
      assert.equal(g.k, "grown");
      const v0 = before[i] as number;
      const stop = stops[i] as number;
      const v1 = vmDataBytes((found[i] as { pid: number }).pid);
      const drift = v1 - v0 - (stop / STEP) * STEP_COST;
      t.diagnostic(
        "6b.R16 grower " +
          String(i) +
          " stop " +
          mib(stop) +
          ", reached " +
          mib(g.reachedBytes) +
          ", V0 " +
          mib(v0) +
          ", V1 " +
          mib(v1) +
          ", L - V1 " +
          mib(L - v1) +
          ", drift " +
          mib(drift) +
          ", band " +
          mib(low) +
          " to " +
          mib(L),
      );
      assert.equal(
        g.refused,
        true,
        "the data limit has to refuse the 64 MiB request that follows the stop",
      );
      assert.equal(g.reachedBytes, stop, "a refused grower reports the stop the host planned");
      assert.ok(
        g.reachedBytes <= L,
        "reached " + mib(g.reachedBytes) + ", above the limit " + mib(L),
      );
      assert.ok(
        g.reachedBytes >= low,
        "reached " + mib(g.reachedBytes) + ", below the band's " + mib(low),
      );
      const vm = vmDataBytes((found[i] as { pid: number }).pid);
      assert.ok(vm >= g.reachedBytes && vm <= L, "VmData " + mib(vm));
      reached.push(g.reachedBytes);
    }
    const pongs = await Promise.all(cs.map((c) => awaitAnswer(c, { k: "ping" }, 10_000)));
    for (const [i, answer] of pongs.entries()) {
      assert.equal(answer.k, "report", show(answer));
      if (answer.k !== "report") return;
      const p = plain(answer.report) as { k: string; heldBytes: number };
      assert.equal(p.k, "pong");
      assert.ok(p.heldBytes >= (reached[i] as number), "holds " + mib(p.heldBytes));
    }
  });
});

test("6b.R17 W3, the whole proof under the preset at 896 MiB, size 2, maxProcesses 3: it resolves tested with the preset named, and leaves no process with any of its ids", {
  skip: W3,
  timeout: 120_000,
}, async () => {
  // Bounds: class W3, 7 canaries in all (the control, two growers, three end canaries, one reap canary), at most 3
  // alive at once (checked by onSpawn and each exit), the peak R16's (about 2.0 GiB resident plus a few MiB of
  // bubblewrap processes) in a 3 GiB scope; timeout 120 s. The finally ends every canary onSpawn saw, init first, and
  // waits at most 1 s for each.
  const spawns: Spawned[] = [];
  // Every write to a canary, by id: step 4 sends each canary one state report probe, the reap canary included.
  const writes = new Map<string, Uint8Array[]>();
  let alive = 0;
  let peak = 0;
  try {
    const { prove } = await loadProof();
    const host = await hostFacts();
    const checked = checkProcessOptions({ memoryLimitBytes: L });
    assert.equal(checked.taskLimit, 32);
    assert.equal(checked.reach, "test");
    const { launcherFor } = await loadLaunchers();
    const launcher = launcherFor(checked, host, await layoutOf());
    assert.ok(launcher.preset, "the default options give a preset launcher");
    const proof = await prove({
      memoryLimitBytes: L,
      taskLimit: 32,
      size: 2,
      maxProcesses: 3,
      maxQueuedBytes: 256 * MIB,
      reach: "test",
      launcher,
      onSpawn: (s: Spawned) => {
        spawns.push(s);
        const seen: Uint8Array[] = [];
        writes.set(s.id, seen);
        // Spawned's write is a plain property of the object the proof holds, so the wrapper sees every probe.
        const real = s.write.bind(s);
        (s as { write: Spawned["write"] }).write = (bytes) => {
          seen.push(bytes);
          real(bytes);
        };
        alive += 1;
        peak = Math.max(peak, alive);
        void s.exited.then(() => {
          alive -= 1;
        });
      },
    });
    // Right after prove resolves, before this test's own cleanup: a leak by prove would show here. A zombie's command
    // line is empty, so holders cannot see one; the init's stat is read by the child-pid the status stream named.
    for (const s of spawns) {
      assert.deepEqual(holders(s.id), [], "prove left a process holding " + s.id);
      const st = s.statusNow();
      if (st.k !== "ok" || st.childPid === undefined) continue;
      assert.equal(
        isZombie(st.childPid),
        false,
        "prove left the init " + String(st.childPid) + " a zombie",
      );
    }
    assert.equal(proof.reach, "tested");
    assert.equal(proof.dataLimitBytes, L);
    assert.equal(proof.taskLimit, 32);
    assert.equal(proof.preset?.name, "bubblewrap");
    assert.ok(
      typeof proof.preset?.version === "string" &&
        proof.preset.version !== "" &&
        proof.preset.version !== "unknown",
      "the preset's version is bwrap's own first line: " + show(proof.preset),
    );
    assert.ok(proof.control.reachedBytes >= 1120 * MIB, mib(proof.control.reachedBytes));
    for (const g of proof.growers) {
      assert.ok(
        g.reachedBytes >= Math.ceil((L - R) / 2) && g.reachedBytes <= L,
        mib(g.reachedBytes),
      );
    }
    assert.ok(
      proof.ended.slowestMs <= 1_000,
      "the slowest end took " + String(proof.ended.slowestMs) + " ms",
    );
    assert.equal(proof.host.pid, process.pid);
    assert.equal(proof.host.pidNamespace, readlinkSync("/proc/self/ns/pid"));
    // The interception fired: every canary of the plan went through the spawn, the reap canary included.
    assert.equal(spawns.length, 7, "1 control, 2 growers, 3 end canaries and 1 reap canary");
    // ADR 0024 section 6 step 4 holds for every canary: each got exactly one state report probe, the reap canary's
    // included. The wrapper fired for every canary, so a rename of the write path breaks this loudly.
    const encoded = encodeProbe({ k: "report", fds: [EXTRA_FD] });
    assert.ok(encoded.ok, "the report probe encodes");
    if (!encoded.ok) return;
    const want = Buffer.from(encoded.bytes);
    for (const s of spawns) {
      const seen = writes.get(s.id) ?? [];
      assert.ok(seen.length >= 1, "no write to " + s.id + " was seen");
      const n = seen.filter((b) => Buffer.from(b).equals(want)).length;
      assert.equal(n, 1, "canary " + s.id + " got " + String(n) + " state probes");
    }
    assert.ok(peak <= 3, "at most 3 canaries alive at once, saw " + String(peak));
  } finally {
    await guardedInitFirstSpawns(spawns);
  }
  // The check after the cleanup stays: the finally's own end must have left nothing either. It sees a live init or
  // outer by the id in its command line; a zombie has none, so only the check after prove sees one.
  for (const s of spawns) assert.deepEqual(holders(s.id), [], "a process still holds " + s.id);
});

// True when /proc/<pid>/stat is there and reads state Z: a dead process nothing has reaped.
function isZombie(pid: number): boolean {
  try {
    return parseStat(readFileSync("/proc/" + String(pid) + "/stat", "utf8"))?.state === "Z";
  } catch {
    return false;
  }
}

// The end of the canaries a proof started, seen only through onSpawn: the same init-first end as guardedInitFirst.
async function guardedInitFirstSpawns(spawns: readonly Spawned[]): Promise<void> {
  const left = await (await import("./process-bwrap-helpers.ts")).endInitFirst(
    spawns.map((spawned) => ({ spawned })),
  );
  if (left.length > 0) console.error("left after the end, signalled by pid:", left);
  for (const sp of spawns) await killHolders(sp.id);
}

// ============================== 6d.E15, 6d.E16: the proof under an operator's launcher ===============================
//
// session.sh runs each canary in a session of its own, outside the host's process group, so only `end` can end it.

// An operator's launcher over session.sh, whose end appends its arguments to `log` and then runs `end`.
async function sessionLauncher(end: string, log: string) {
  const record = join(dirname(log), "record.sh");
  writeFileSync(record, '#!/bin/sh\nlog=$1\nshift\necho "$*" >>"$log"\nexec "$@"\n', {
    mode: 0o755,
  });
  const checked = checkProcessOptions({
    launcher: { argv: [launcherPath("session.sh")], end: [record, log, launcherPath(end), "{id}"] },
    trustedLauncher: true,
  });
  return (await loadLaunchers()).launcherFor(checked, await hostFacts(), []);
}

async function operatorProof(
  end: string,
  body: (r: { run: () => Promise<unknown>; log: string; spawns: Spawned[] }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "restact-live-end-"));
  const spawns: Spawned[] = [];
  try {
    const log = join(dir, "log");
    const launcher = await sessionLauncher(end, log);
    const { prove } = await loadProof();
    const run = () =>
      prove({
        memoryLimitBytes: L,
        size: 2,
        maxProcesses: 3,
        maxQueuedBytes: 256 * MIB,
        reach: "skip",
        launcher,
        onSpawn: (s: Spawned) => {
          spawns.push(s);
        },
      });
    await body({ run, log, spawns });
  } finally {
    // The group kill reaches the setsid client alone; the signal by id reaches the child.
    for (const s of spawns) s.killGroup();
    await reapAll(spawns);
    for (const s of spawns) await killHolders(s.id);
    rmSync(dir, { recursive: true, force: true });
  }
  for (const s of spawns) assert.deepEqual(holders(s.id), [], `a process still holds ${s.id}`);
}

test("6d.E15 B3, the whole proof under session.sh with end-by-id.sh passes, and end ends every canary", {
  skip: GATE,
  timeout: 120_000,
}, async () => {
  // Bounds: as 6a.R17: at most 3 canaries alive at once (6 in all), about 2.0 GiB resident on Node 22 in a 3 GiB scope.
  await operatorProof("end-by-id.sh", async ({ run, log, spawns }) => {
    const proof = (await run()) as { ended: { count: number } };
    // operatorProof's size and maxProcesses; an operator's launcher has no step 5.
    const plan = planProof({ memoryLimitBytes: L, size: 2, maxProcesses: 3 });
    const canaries = 1 + plan.growers.length + plan.batches.flat().length;
    assert.equal(spawns.length, canaries, "1 control, 2 growers and 3 end canaries");
    assert.equal(proof.ended.count, canaries);
    // One end each: a canary whose end counted gets no second one from the clean-up.
    const runs = readFileSync(log, "utf8").split("\n").filter(Boolean);
    assert.equal(runs.length, canaries, show(runs));
    for (const s of spawns) assert.equal(runs.filter((r) => r.includes(s.id)).length, 1, s.id);
    for (const s of spawns)
      assert.deepEqual(holders(s.id), [], `prove left a process holding ${s.id}`);
  });
});

test("6d.E16 B3, the whole proof under session.sh with end-client.sh is refused proof-end (gone)", {
  skip: GATE,
  timeout: 120_000,
}, async () => {
  // Bounds: as 6d.E15; the proof stops at the first looping canary's end, so at most 2 canaries are alive at once (3 in
  // all). The idle control exits at the end of its stdin once the client is gone, so its end counts.
  await operatorProof("end-client.sh", async ({ run, log, spawns }) => {
    const err = await run().then(
      () => assert.fail("the proof passed"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof ProcessPoolRefusedError, String(err));
    assert.ok(readFileSync(log, "utf8").length > 0, "end ran");
    // A control refused as gone would have spawned one alone.
    assert.equal(spawns.length, 3, "the control and the 2 growers");
    assert.equal(err.refusals[0]?.code, "proof-end", show(err.refusals));
    const values = err.refusals[0]?.values as Record<string, unknown>;
    assert.equal(values["check"], "gone", show(err.refusals));
  });
});

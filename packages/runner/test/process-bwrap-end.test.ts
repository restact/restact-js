// Task 6b.4: the end of a sandbox by its init first (ADR 0024 section 8). Ids 6b.E01 to 6b.E07 name the cases of
// the first round and 6b.E08 to 6b.E16 the cases added by its review; each test name starts with its id and class.
// The signatures:
//   planEnd(e: { outerExited: boolean; initStartNow?: bigint; initStart: bigint }): "kill-init" | "wait"  (proof.ts)
//   judgeEnd's input gains initPid, initGoneAtMs, sent, and its check "init"             (src/process/proof.ts)
//   endBubblewrap(c, f: { node: Found; init: Found }, io?): Promise<{ refusal?; ms; fallback }>
//                                                                       (src/node/process/bubblewrap.ts)
//
// Seams the tests need and the implementation must provide (the tests carry local typed shapes for them):
//  - judgeEnd's input has sent?: boolean. Absent means the group kill of 6a; false means no signal was sent to the
//    sandbox, so the end is read against the call's own time (6b.E01 pure S1).
//  - Spawned.reaped(): boolean, true once the host has seen the outer's 'exit' (the flag behind killGroup).
//    endBubblewrap reads it synchronously, with no await before the init's start-time read and the SIGKILL.
//  - Spawned.killGroup(): boolean, true only when it signalled; endBubblewrap's fallback takes that value.
//  - endBubblewrap's third parameter io?: { readStat?: (pid: number) => string }, the reader of /proc/<pid>/stat
//    text. It throws as readFileSync does; only ENOENT and ESRCH mean a pid is gone, any other error reads as
//    unknown (6b.E13).
//
// Ungated: 6b.E01, 6b.E02 and 6b.E08 are pure (no process, no timer). 6b.E09 to 6b.E16 call endBubblewrap with a
// stand-in canary and a process.kill recorder that passes nothing through, so no signal leaves the test. 6a's judgeEnd
// cases stay in process-proof.test.ts and process-proof-trust.test.ts.
//
// Process counts and bounds of 6b.E09 to 6b.E16: at most one 'sleep 5' child each (6b.E09, E10, E12, E15 and the two outer-stat tests after E15 start one;
// the rest start none), started by the test with its pid and start time recorded, killed by the test in a finally after
// a start-time check, and awaited for at most 1 s. Each test's timeout is 5 s and its call under test takes at most
// 1.25 s (END_WAIT_MS plus the 250 ms exit grace). The recorder is restored in a finally on every path.
//
// W tests (6b.E03 to 6b.E07) start the real /usr/bin/bwrap. Every one is skipped unless RESTACT_BWRAP=1; with it
// set each FAILS, not skips, when /usr/bin/bwrap is absent or a user namespace is refused (the canary does not
// reach ready).
//  - W2: Node canaries under the preset that never grow (the only probe sent is 6b.E04's loop): at most 2 at once
//    in this file (only 6b.E05 starts 2, the rest 1), 3 processes each (outer, init, Node) plus Node's 11 to 15
//    threads, about 100 MiB resident each, RLIMIT_DATA 896 MiB, RLIMIT_CPU 300 s; timeout 30 s. 6b.E04's looping
//    canary burns one CPU until its end, which is the first thing the test does after a 300 ms check that it loops.
//    6b.E06 adds one stray, sh -c 'sleep 30; :' restact-stray-<token> and its one sleep: a fixed count of two
//    processes, bounded at 30 s.
//
// The W tests run in CI's ci and test-node24 jobs (RESTACT_BWRAP=1) and, on a development machine, only by the scope line below, after
// the lines of process-bwrap-start.test.ts passed. The scope line for this file, from packages/runner:
//   pnpm exec node -v    # must print v22.23.4; if not, put ~/.local/share/mise/shims first on PATH
//   RESTACT_BWRAP=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemorySwapMax=0 -p MemoryMax=2G -p RuntimeMaxSec=180 timeout -k 10 120 node --test test/process-bwrap-end.test.ts
//
// Bounds of the W tests, by construction:
//  - No loop starts a process: every count is written at its test. Every wait has a timeout.
//  - Each W test ends what it started in a finally, with none of the code under test: the init's SIGKILL by pid after
//    its start time is read again (when one is known), a SIGKILL by pid to anything still holding the stray's marker,
//    the group's SIGKILL, then a wait of at most 1 s by start time for every process whose command line held the
//    spawn's id. Each test then asserts nothing holding its id or marker is left.
//  - The marker is built inside the sandbox (stray.sh) and never appears whole on a command line but the stray's own,
//    so the search by marker cannot match the test's shell, the outer, the init or this process.
//  - What a leftover sandbox is bounded by: the scope line's RuntimeMaxSec ends the scope and every process in its
//    cgroup, MemoryMax with no swap bounds the memory, and the stray's sleep ends at 30 s.
//
// How the sends are seen in the W tests: process.kill is wrapped for the span of the call under test, passing every
// call through. A test that expects the init's SIGKILL asserts that the wrapper recorded it, so code that signals
// another way fails loudly instead of passing on an empty record.
//
// Choices where the ADR is silent (an implementer follows them, or changes the test with a reason):
//  - judgeEnd's init check runs only when initPid is given, so 6a's calls are unchanged. With initPid, an
//    initGoneAtMs absent or more than END_WAIT_MS (1,000 ms) after the kill is proof-end with check "init", pid the
//    init's, waitMs 1000.
//  - planEnd gives "wait" when the init's start time is unreadable (initStartNow absent): nothing is signalled blind.
//  - endBubblewrap with the outer exited before the call returns refusal proof-canary-lost, fallback false, and sends
//    no signal to the init, Node, the outer or its group (6b.E07).
//  - endBubblewrap's ms is the longest of the outer's exit, Node's gone and the init's gone, from the init's SIGKILL;
//    the test also times the call with its own clock and requires under 1,250 ms.
//  - 6b.E06's fixture is test/fixtures/process/sandbox/stray.sh, reached inside the sandbox through the package root's
//    bind. It runs sh -c 'sleep 30; :' rather than sh -c 'sleep 30': a shell given one command execs it, and the marker
//    would leave the command line.
//  - When the init was never signalled (sent false) and something outlives the end, the survivor order of 6a decides:
//    an init never gone is check "init" even after an early exit (6b.E08); a missing exit with everything else gone
//    is check "exit" (6b.E09, E12, E14).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { LiveCanary } from "../src/node/process/proof.ts";
import { INSIDE, insidePath } from "../src/process/bubblewrap.ts";
import { findChild } from "../src/process/proof.ts";
import type { Refusal } from "../src/process/refusals.ts";
import {
  endAll,
  guarded,
  judge,
  type Live,
  layoutOf,
  loadBwrapHost,
  loadLaunchers,
  loadProof,
  loadSpawn,
  readyPid,
  type Sent,
  scan,
  spyKills,
  startOf,
  startOne,
  until,
  W2,
} from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { holders, hostFacts, killHolders, LINUX, show, sleep } from "./process-proof-helpers.ts";

const UNGATED = { skip: LINUX };

type Found = { pid: number; startTime: bigint };
type EndResult = { refusal?: Refusal; ms: number; fallback: boolean };
// io is the read seam of 6b.E13: the reader of /proc/<pid>/stat text.
type EndIo = { readStat?: (pid: number) => string };
type EndFn = (c: LiveCanary, f: { node: Found; init: Found }, io?: EndIo) => Promise<EndResult>;
type EndInput = Parameters<typeof import("../src/process/proof.ts").judgeEnd>[0] & {
  initPid?: number;
  initGoneAtMs?: number;
  // false: no signal was sent to the sandbox; absent: the group kill of 6a.
  sent?: boolean;
};
type PlanEnd = (e: {
  outerExited: boolean;
  initStartNow?: bigint;
  initStart: bigint;
}) => "kill-init" | "wait";

// The exports under test are read from the module, so a missing one fails the test that needs it and not the file.
async function judgeEndX(e: EndInput): Promise<Refusal | undefined> {
  return (await import("../src/process/proof.ts")).judgeEnd(e);
}
async function planEndX(): Promise<PlanEnd> {
  const m = (await import("../src/process/proof.ts")) as unknown as { planEnd?: PlanEnd };
  if (typeof m.planEnd !== "function")
    assert.fail("planEnd is not exported by src/process/proof.ts");
  return m.planEnd;
}
async function endBubblewrapX(): Promise<EndFn> {
  const m = (await loadBwrapHost()) as unknown as { endBubblewrap?: EndFn };
  if (typeof m.endBubblewrap !== "function") {
    assert.fail("endBubblewrap is not exported by src/node/process/bubblewrap.ts");
  }
  return m.endBubblewrap;
}

const valuesOf = (r: Refusal | undefined): Record<string, unknown> => {
  assert.ok(r !== undefined, "a refusal was expected");
  return r.values as Record<string, unknown>;
};

// ---- 6b.E01 and 6b.E02: pure ----------------------------------------------------------------------------------------

const K = 50_000; // the kill's own clock reading: judgeEnd works in differences
const NODE_PID = 4242;
const INIT_PID = 4240;

test(
  "6b.E01 pure: judgeEnd passes the outer's exit at 400 ms, Node gone at 420 and the init gone at 430",
  UNGATED,
  async () => {
    const r = await judgeEndX({
      pid: NODE_PID,
      killedAtMs: K,
      exitedAtMs: K + 400,
      goneAtMs: K + 420,
      initPid: INIT_PID,
      initGoneAtMs: K + 430,
    });
    assert.equal(r, undefined, show(r));
  },
);

test(
  "6b.E01 pure: an init gone at 1,000 ms passes, at 1,001 ms it is proof-end (init) with its pid and waitMs 1000",
  UNGATED,
  async () => {
    const at = (initGoneAtMs: number) =>
      judgeEndX({
        pid: NODE_PID,
        killedAtMs: K,
        exitedAtMs: K + 400,
        goneAtMs: K + 420,
        initPid: INIT_PID,
        initGoneAtMs,
      });
    assert.equal(await at(K + 1000), undefined);
    const r = await at(K + 1001);
    assert.equal(r?.code, "proof-end", show(r));
    assert.equal(valuesOf(r)["check"], "init");
    assert.equal(String(valuesOf(r)["pid"]), String(INIT_PID));
    assert.equal(String(valuesOf(r)["waitMs"]), "1000");
  },
);

test(
  "6b.E01 pure: an init never gone (the same start time at its pid) is proof-end (init)",
  UNGATED,
  async () => {
    const r = await judgeEndX({
      pid: NODE_PID,
      killedAtMs: K,
      exitedAtMs: K + 400,
      goneAtMs: K + 420,
      initPid: INIT_PID,
    });
    assert.equal(r?.code, "proof-end", show(r));
    assert.equal(valuesOf(r)["check"], "init");
  },
);

test("6b.E01 pure: with no initPid judgeEnd reads as in 6a: no init check", UNGATED, async () => {
  assert.equal(
    await judgeEndX({ pid: NODE_PID, killedAtMs: K, exitedAtMs: K + 400, goneAtMs: K + 420 }),
    undefined,
  );
});

test(
  "6b.E02 pure: planEnd is kill-init only with the outer alive and the init's start time unchanged",
  UNGATED,
  async () => {
    const planEnd = await planEndX();
    assert.equal(planEnd({ outerExited: false, initStart: 900n, initStartNow: 900n }), "kill-init");
    assert.equal(planEnd({ outerExited: true, initStart: 900n, initStartNow: 900n }), "wait");
    // A reused pid has another start time: the host does not signal it.
    assert.equal(planEnd({ outerExited: false, initStart: 900n, initStartNow: 901n }), "wait");
    // An init already gone, or one whose start time cannot be read, is not signalled blind.
    assert.equal(planEnd({ outerExited: false, initStart: 900n }), "wait");
    assert.equal(planEnd({ outerExited: true, initStart: 900n, initStartNow: 901n }), "wait");
  },
);

// ---- the W tests ---------------------------------------------------------------------------------------

const kills = (sent: readonly Sent[]) => sent.filter((s) => s.signal !== 0);

// One canary that reached ready: Node's entry and the init's, from one scan of the host's own /proc.
async function identified(c: Live, scanHello: readonly number[], hello: number) {
  const j = await judge(c, hello, await scan(scanHello));
  assert.ok(!("code" in j.init), "judgeInit passes: " + show(j.init));
  if ("code" in j.init) throw new Error("unreachable");
  return {
    node: { pid: j.node.pid, startTime: j.node.startTime },
    init: { pid: j.init.pid, startTime: j.init.startTime },
  };
}

const gone = (f: Found): boolean => startOf(f.pid) !== f.startTime;

async function exitedWithin(c: LiveCanary, ms: number): Promise<boolean> {
  return (await Promise.race([
    c.spawned.exited.then(() => true),
    sleep(ms).then(() => false),
  ])) as boolean;
}

// What every ended canary must show, from the test's own reads and clock: the call returned with no refusal and no
// fallback
// within the second, the outer exited, and the init and Node are gone by start time. The kills recorded are the init's
// SIGKILL once and nothing else: no group kill, no signal to Node or to the outer.
async function endAndCheck(
  cs: readonly { c: Live; f: { node: Found; init: Found } }[],
): Promise<void> {
  const end = await endBubblewrapX();
  const spy = spyKills();
  let results: EndResult[];
  let wallMs: number;
  try {
    const t0 = performance.now();
    results = await Promise.all(cs.map((x) => end(x.c, x.f)));
    wallMs = performance.now() - t0;
  } finally {
    spy.restore();
  }
  assert.ok(wallMs < 1_250, "the end took " + String(wallMs) + " ms by the test's clock");
  for (const [i, x] of cs.entries()) {
    const r = results[i];
    assert.equal(r?.refusal, undefined, "the end of canary " + String(i) + ": " + show(r));
    assert.equal(r?.fallback, false, "no group kill was needed: " + show(r));
    assert.ok((r?.ms ?? Number.POSITIVE_INFINITY) <= 1_000, "ms within the second: " + show(r));
    assert.ok(await exitedWithin(x.c, 0), "the outer exited");
    assert.ok(gone(x.f.init), "the init is gone by start time");
    assert.ok(gone(x.f.node), "Node is gone by start time");
  }
  const sent = kills(spy.sent);
  const want = cs
    .map((x) => ({ pid: x.f.init.pid, signal: "SIGKILL" }))
    .sort((a, b) => a.pid - b.pid);
  assert.deepEqual(
    [...sent].sort((a, b) => a.pid - b.pid),
    want,
    "the init is sent SIGKILL once, first, and nothing else is signalled (a negative pid is a group kill): " +
      show(sent),
  );
}

// The test's own end, with none of the code under test: the init's SIGKILL by pid when its start time still matches,
// the
// stray's marker, then endAll's snapshot, group SIGKILL and 1 s wait. Asserts nothing with the id or marker is left.
async function endedBy(
  live: Live[],
  known: Found[],
  markers: string[],
  body: () => Promise<void>,
): Promise<void> {
  let ok = false;
  try {
    await body();
    ok = true;
  } finally {
    for (const f of known) {
      if (startOf(f.pid) === f.startTime) {
        try {
          process.kill(f.pid, "SIGKILL");
        } catch {
          // Gone between the check and the signal.
        }
      }
    }
    for (const m of markers) await killHolders(m);
    const left = await endAll(live);
    const marked = markers.flatMap((m) => holders(m));
    if (ok) {
      assert.deepEqual(
        left,
        [],
        "processes holding a spawn id outlived the group SIGKILL by more than 1 s",
      );
      assert.deepEqual(marked, [], "a process still holds a marker");
    } else if (left.length > 0 || marked.length > 0) {
      console.error("left after the kill, signalled by pid:", left, marked);
    }
  }
}

const cpuTicks = (pid: number): number => {
  const s = readFileSync("/proc/" + String(pid) + "/stat", "utf8");
  const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
  return Number(f[11]) + Number(f[12]); // utime and stime
};

test(
  "6b.E03 W2, 1 idle canary: ended by its init, the outer exited, the init and Node gone within 1 s, fallback false",
  W2,
  async () => {
    const live: Live[] = [];
    const known: Found[] = [];
    await endedBy(live, known, [], async () => {
      const c = await startOne();
      live.push(c);
      const hello = await readyPid(c);
      const f = await identified(c, [hello], hello);
      known.push(f.init);
      await endAndCheck([{ c, f }]);
      assert.deepEqual(
        holders(c.spawned.id),
        [],
        "no command line holds the spawn's id after the end",
      );
    });
  },
);

test(
  "6b.E04 W2, 1 looping canary: ended by its init, the outer exited, the init and Node gone within 1 s, fallback false",
  W2,
  async () => {
    const live: Live[] = [];
    const known: Found[] = [];
    await endedBy(live, known, [], async () => {
      const c = await startOne();
      live.push(c);
      const hello = await readyPid(c);
      const f = await identified(c, [hello], hello);
      known.push(f.init);
      const e = c.started.channel.probe({ k: "loop" });
      assert.ok(e.ok, "the loop probe encodes");
      if (!e.ok) return;
      c.spawned.write(e.bytes);
      // 300 ms is 30 ticks at 100 Hz: a spinning Node adds at least 10 of them, an idle one adds none.
      await sleep(100);
      const t0 = cpuTicks(f.node.pid);
      await sleep(300);
      assert.ok(cpuTicks(f.node.pid) - t0 >= 10, "the canary spins before its end");
      await endAndCheck([{ c, f }]);
      assert.deepEqual(
        holders(c.spawned.id),
        [],
        "no command line holds the spawn's id after the end",
      );
    });
  },
);

test(
  "6b.E05 W2, 2 canaries ended at once: each by its own init, both within 1 s, fallback false",
  W2,
  async () => {
    const live: Live[] = [];
    const known: Found[] = [];
    await endedBy(live, known, [], async () => {
      // Exactly 2 canaries, started one after the other and both alive before either is ended.
      const a = await startOne();
      live.push(a);
      const b = await startOne();
      live.push(b);
      const hellos = [await readyPid(a), await readyPid(b)];
      const fa = await identified(a, hellos, hellos[0] as number);
      const fb = await identified(b, hellos, hellos[1] as number);
      known.push(fa.init, fb.init);
      assert.notEqual(fa.init.pid, fb.init.pid, "two sandboxes, two inits");
      await endAndCheck([
        { c: a, f: fa },
        { c: b, f: fb },
      ]);
      for (const c of [a, b]) {
        assert.deepEqual(
          holders(c.spawned.id),
          [],
          "no command line holds a spawn id after the end",
        );
      }
    });
  },
);

test(
  "6b.E06 W2, 1 canary and 1 stray: after the init's end no command line holds the stray's marker",
  W2,
  async () => {
    const token = randomBytes(8).toString("hex");
    const marker = "restact-stray-" + token;
    const live: Live[] = [];
    const known: Found[] = [];
    await endedBy(live, known, [marker], async () => {
      // The fixture sits between bwrap's "--" and /bin/sh; the package root's bind makes it reachable inside.
      const facts = await hostFacts();
      const onHost = join(facts.root, "test", "fixtures", "process", "sandbox", "stray.sh");
      assert.ok(existsSync(onHost), "the fixture exists: " + onHost);
      const inside = insidePath(onHost, facts.root, INSIDE.root);
      const c = await startOne({ afterDashes: ["/bin/sh", inside, token] });
      live.push(c);
      const hello = await readyPid(c);
      const f = await identified(c, [hello], hello);
      known.push(f.init);
      // The stray is there before the end (a fixed count of one), so an empty search afterwards is not an empty
      // search of a stray that never started.
      const before = await until(
        () => {
          const h = holders(marker);
          return h.length > 0 ? h : undefined;
        },
        2_000,
        "the stray's command line",
      );
      assert.equal(
        before.length,
        1,
        "exactly one process holds the marker before the end: " + show(before),
      );
      await endAndCheck([{ c, f }]);
      assert.deepEqual(
        holders(marker),
        [],
        "no command line holds the marker after the init's end",
      );
      assert.deepEqual(
        holders(c.spawned.id),
        [],
        "no command line holds the spawn's id after the end",
      );
    });
  },
);

test(
  "6b.E07 W2, 1 canary: the test kills the outer alone, nothing is sent to the init, which is gone within 1 s",
  W2,
  async () => {
    const live: Live[] = [];
    const known: Found[] = [];
    await endedBy(live, known, [], async () => {
      const c = await startOne();
      live.push(c);
      const hello = await readyPid(c);
      const f = await identified(c, [hello], hello);
      known.push(f.init);
      const outer: Found = { pid: c.spawned.pid, startTime: startOf(c.spawned.pid) as bigint };
      assert.ok(outer.startTime > 0n, "the outer has a start time");
      // The only signal of the test: SIGKILL to the outer's pid, after its start time was read again just now.
      assert.equal(startOf(outer.pid), outer.startTime);
      process.kill(outer.pid, "SIGKILL");
      await until(
        () => (gone(f.init) && gone(f.node) && gone(outer) ? true : undefined),
        1_000,
        "the outer, the init and Node gone",
      );
      assert.ok(await exitedWithin(c, 1_000), "the outer's exit reached the host");

      // The end after an outer that exited first sends nothing blind: not to the init, Node, the outer or its group.
      const end = await endBubblewrapX();
      const spy = spyKills();
      let r: EndResult;
      try {
        r = await end(c, { node: f.node, init: f.init });
      } finally {
        spy.restore();
      }
      assert.equal(r.refusal?.code, "proof-canary-lost", show(r));
      assert.equal(r.fallback, false, "no group kill: " + show(r));
      assert.deepEqual(kills(spy.sent), [], "nothing was signalled: " + show(spy.sent));
    });
  },
);

// ---- 6b.E08: pure, the end read against the call's own time (review S1, S5) ------------------------------------------

test(
  "6b.E08 pure S1: sent false, exit at +20 ms, Node gone at +5 and the init gone at -1 is proof-canary-lost",
  UNGATED,
  async () => {
    // Nothing was signalled, so an end whose parts all fall inside the window is a canary that ended by itself.
    const r = await judgeEndX({
      pid: NODE_PID,
      killedAtMs: K,
      exitedAtMs: K + 20,
      goneAtMs: K + 5,
      initPid: INIT_PID,
      initGoneAtMs: K - 1,
      sent: false,
    });
    assert.equal(r?.code, "proof-canary-lost", show(r));
  },
);

test(
  "6b.E08 pure S5: exit at -5 ms, Node gone at +20 and the init gone at +30 is proof-canary-lost",
  UNGATED,
  async () => {
    const r = await judgeEndX({
      pid: NODE_PID,
      killedAtMs: K,
      exitedAtMs: K - 5,
      goneAtMs: K + 20,
      initPid: INIT_PID,
      initGoneAtMs: K + 30,
    });
    assert.equal(r?.code, "proof-canary-lost", show(r));
  },
);

test(
  "6b.E08 pure S5: exit at -5 ms, Node gone at +20 and the init never gone is proof-end (init), not proof-canary-lost",
  UNGATED,
  async () => {
    // Something that outlives the end is the worse fact; proof-canary-lost covers only an end where everything is gone.
    const r = await judgeEndX({
      pid: NODE_PID,
      killedAtMs: K,
      exitedAtMs: K - 5,
      goneAtMs: K + 20,
      initPid: INIT_PID,
    });
    assert.equal(r?.code, "proof-end", show(r));
    assert.equal(valuesOf(r)["check"], "init");
    assert.equal(String(valuesOf(r)["pid"]), String(INIT_PID));
  },
);

test(
  "6b.E08 pure S5: exit at +1,001 ms with the init never gone is proof-end (exit)",
  UNGATED,
  async () => {
    const r = await judgeEndX({
      pid: NODE_PID,
      killedAtMs: K,
      exitedAtMs: K + 1001,
      goneAtMs: K + 20,
      initPid: INIT_PID,
    });
    assert.equal(r?.code, "proof-end", show(r));
    assert.equal(valuesOf(r)["check"], "exit");
  },
);

// ---- 6b.E09 to 6b.E16: endBubblewrap with a stand-in canary (review X1, S2, S4, N2) ------------------------------------

// A pid above the kernel's largest pid_max (2^22): its /proc entry is absent, so a read of it is "gone".
const ABSENT_PID = 2 ** 22 + 7;
const ABSENT: Found = { pid: ABSENT_PID, startTime: 1n };

// Kept before any recorder is installed: the test's own signals to its sleeper never go through a recorder.
const REAL_KILL = process.kill.bind(process);

type Exit = { code: number | null; signal: NodeJS.Signals | null; atMs: number };
const exitedAt = (atMs: number): Promise<Exit> =>
  Promise.resolve({ code: null, signal: "SIGKILL", atMs });
const NEVER: Promise<Exit> = new Promise<Exit>(() => undefined);

// What endBubblewrap reads of a canary: the outer's pid (a live process of this test, so its /proc state is not Z), its
// exit, whether the host reaped it, and the group kill, which records the time of each call and never signals.
function standIn(o: { exited: Promise<Exit>; reaped: () => boolean; killGroupSends: boolean }): {
  c: LiveCanary;
  groupKillsAt: number[];
} {
  const groupKillsAt: number[] = [];
  const spawned = {
    id: "stand-in",
    pid: process.pid,
    exited: o.exited,
    reaped: o.reaped,
    killGroup(): boolean {
      groupKillsAt.push(Date.now());
      return o.killGroupSends;
    },
  };
  return { c: { spawned, started: {} } as unknown as LiveCanary, groupKillsAt };
}

// Passes NOTHING through: no signal leaves the test. onKill may react to a recorded call. The self-check proves the
// recorder is the one in place, and a failed check restores process.kill.
function recordKills(onKill?: (s: Sent) => void): { sent: Sent[]; restore: () => void } {
  const real = process.kill;
  const sent: Sent[] = [];
  process.kill = ((pid: number, signal?: string | number) => {
    const s = { pid, signal };
    sent.push(s);
    onKill?.(s);
    return true;
  }) as typeof process.kill;
  const restore = () => {
    process.kill = real;
  };
  try {
    process.kill(process.pid, 0);
    assert.deepEqual(
      sent,
      [{ pid: process.pid, signal: 0 }],
      "the recorder on process.kill is in place",
    );
  } catch (e) {
    restore();
    throw e;
  }
  sent.length = 0;
  return { sent, restore };
}

// One 'sleep 5' child, started here with its pid and start time recorded. The finally kills it only when its start time
// still matches, waits at most 1 s for its exit, and asserts it is gone.
async function withSleeper(body: (s: Found, killNow: () => void) => Promise<void>): Promise<void> {
  const child = spawn("sleep", ["5"], { stdio: "ignore" });
  const closed = new Promise<void>((r) => child.once("exit", () => r()));
  const pid = child.pid;
  assert.ok(pid !== undefined, "the sleeper started");
  const startTime = startOf(pid);
  assert.ok(startTime !== undefined && startTime > 0n, "the sleeper has a start time");
  const me: Found = { pid, startTime };
  const killNow = (): void => {
    if (startOf(pid) !== startTime) return;
    try {
      REAL_KILL(pid, "SIGKILL");
    } catch {
      // Gone between the check and the signal.
    }
  };
  try {
    await body(me, killNow);
  } finally {
    killNow();
    await Promise.race([closed, sleep(1_000)]);
  }
  assert.ok(gone(me), "the sleeper is gone after the test's own end");
}

async function endWith(
  c: LiveCanary,
  f: { node: Found; init: Found },
  io?: EndIo,
  onKill?: (s: Sent) => void,
): Promise<{ r: EndResult; sent: Sent[] }> {
  const end = await endBubblewrapX();
  const rec = recordKills(onKill);
  try {
    const r = await end(c, f, io);
    return { r, sent: kills(rec.sent) };
  } finally {
    rec.restore();
  }
}

const STAND_IN = { skip: LINUX, timeout: 5_000 };

test(
  "6b.E09 stand-in (a): outer alive, the init's start time differs by 1: it is not signalled, proof-end (exit)",
  STAND_IN,
  async () => {
    await withSleeper(async (sleeper) => {
      const s = standIn({ exited: NEVER, reaped: () => false, killGroupSends: true });
      // A start time one tick off is a reused pid: nothing may be sent to it.
      const init = { pid: sleeper.pid, startTime: sleeper.startTime + 1n };
      const { r, sent } = await endWith(s.c, { node: ABSENT, init });
      assert.deepEqual(sent, [], "nothing was signalled: " + show(sent));
      assert.equal(startOf(sleeper.pid), sleeper.startTime, "the sleeper was not touched");
      assert.equal(r.refusal?.code, "proof-end", show(r));
      assert.equal(valuesOf(r.refusal)["check"], "exit");
    });
  },
);

test(
  "6b.E10 stand-in (b): the outer already exited and reaped, the init is live at its real start time: nothing is sent, proof-canary-lost",
  STAND_IN,
  async () => {
    await withSleeper(async (sleeper, killNow) => {
      const s = standIn({
        exited: exitedAt(Date.now() - 50),
        reaped: () => true,
        killGroupSends: false,
      });
      // The test ends the sleeper 300 ms in, so the init reads as gone within the window with nothing sent by the host.
      const timer = setTimeout(killNow, 300);
      try {
        const { r, sent } = await endWith(s.c, { node: ABSENT, init: sleeper });
        assert.deepEqual(sent, [], "an exited outer means no signal at all: " + show(sent));
        assert.equal(r.refusal?.code, "proof-canary-lost", show(r));
        assert.equal(r.fallback, false);
        assert.deepEqual(s.groupKillsAt, [], "no group kill after the outer exited");
      } finally {
        clearTimeout(timer);
      }
    });
  },
);

test(
  "6b.E11 stand-in (c): exit never resolves, Node and the init read as gone: proof-end (exit), one group kill by 1,100 ms, fallback true",
  STAND_IN,
  async () => {
    const s = standIn({ exited: NEVER, reaped: () => false, killGroupSends: true });
    const t0 = Date.now();
    const { r, sent } = await endWith(s.c, { node: ABSENT, init: ABSENT });
    assert.equal(r.refusal?.code, "proof-end", show(r));
    assert.equal(valuesOf(r.refusal)["check"], "exit");
    assert.equal(r.fallback, true, show(r));
    assert.equal(s.groupKillsAt.length, 1, "the group kill was sent once");
    // END_WAIT_MS is 1,000 ms; the other 100 ms is timer and event-loop lateness on a loaded machine. The 250 ms exit
    // grace only extends how long the exit is awaited for the report: it must not delay the group kill.
    const lateBy = (s.groupKillsAt[0] as number) - t0;
    assert.ok(
      lateBy <= 1_100,
      "the group kill was recorded " + String(lateBy) + " ms after the call",
    );
    assert.deepEqual(sent, [], "no pid was signalled: " + show(sent));
  },
);

test(
  "6b.E12 stand-in (d): outer alive, the init live and the SIGKILL not delivered: one SIGKILL for it, then proof-end (init)",
  STAND_IN,
  async () => {
    await withSleeper(async (sleeper) => {
      let exitedNow = false;
      let resolveExit: (x: Exit) => void = () => undefined;
      const exited = new Promise<Exit>((r) => {
        resolveExit = r;
      });
      const s = standIn({ exited, reaped: () => exitedNow, killGroupSends: true });
      // The outer exits as the init's SIGKILL is recorded, as a real one would; the recorder delivers nothing.
      const onKill = (k: Sent): void => {
        if (k.pid === sleeper.pid && k.signal === "SIGKILL") {
          exitedNow = true;
          resolveExit({ code: null, signal: "SIGKILL", atMs: Date.now() });
        }
      };
      const { r, sent } = await endWith(s.c, { node: ABSENT, init: sleeper }, undefined, onKill);
      assert.deepEqual(
        sent,
        [{ pid: sleeper.pid, signal: "SIGKILL" }],
        "one SIGKILL, to the init: " + show(sent),
      );
      assert.equal(r.refusal?.code, "proof-end", show(r));
      assert.equal(valuesOf(r.refusal)["check"], "init");
      assert.equal(String(valuesOf(r.refusal)["pid"]), String(sleeper.pid));
      assert.equal(startOf(sleeper.pid), sleeper.startTime, "the recorder delivered nothing");
    });
  },
);

test(
  "6b.E13 stand-in (e): an exit dated 100 ms after the call, Node and the init gone: proof-canary-lost",
  STAND_IN,
  async () => {
    const s = standIn({
      exited: exitedAt(Date.now() + 100),
      reaped: () => true,
      killGroupSends: false,
    });
    const { r, sent } = await endWith(s.c, { node: ABSENT, init: ABSENT });
    assert.equal(r.refusal?.code, "proof-canary-lost", show(r));
    assert.deepEqual(sent, [], show(sent));
  },
);

test(
  "6b.E14 stand-in (f): a read of the init that fails with EIO is not gone: proof-end (init), nothing signalled",
  STAND_IN,
  async () => {
    const err = (code: string): Error => Object.assign(new Error(code), { code });
    // Node's entry is absent (ENOENT); the init's cannot be read. Any other pid reads the real /proc.
    const readStat = (pid: number): string => {
      if (pid === INIT_PID) throw err("EIO");
      if (pid === NODE_PID) throw err("ENOENT");
      return readFileSync("/proc/" + String(pid) + "/stat", "utf8");
    };
    const s = standIn({
      exited: exitedAt(Date.now() - 10),
      reaped: () => true,
      killGroupSends: false,
    });
    const node = { pid: NODE_PID, startTime: 1n };
    const init = { pid: INIT_PID, startTime: 1n };
    const { r, sent } = await endWith(s.c, { node, init }, { readStat });
    assert.deepEqual(sent, [], show(sent));
    assert.equal(
      r.refusal?.code,
      "proof-end",
      "an unreadable entry is not proof of absence: " + show(r),
    );
    assert.equal(valuesOf(r.refusal)["check"], "init");
  },
);

test(
  "6b.E14 stand-in (f, control): a read of the init that fails with ENOENT is gone: proof-canary-lost",
  STAND_IN,
  async () => {
    const err = (code: string): Error => Object.assign(new Error(code), { code });
    const readStat = (pid: number): string => {
      if (pid === INIT_PID || pid === NODE_PID) throw err("ENOENT");
      return readFileSync("/proc/" + String(pid) + "/stat", "utf8");
    };
    const s = standIn({
      exited: exitedAt(Date.now() - 10),
      reaped: () => true,
      killGroupSends: false,
    });
    const node = { pid: NODE_PID, startTime: 1n };
    const init = { pid: INIT_PID, startTime: 1n };
    const { r, sent } = await endWith(s.c, { node, init }, { readStat });
    assert.deepEqual(sent, [], show(sent));
    assert.equal(r.refusal?.code, "proof-canary-lost", show(r));
  },
);

test(
  "6b.E15 stand-in S2: the outer is reaped but its exit has not resolved: nothing is sent, proof-canary-lost",
  STAND_IN,
  async () => {
    await withSleeper(async (sleeper, killNow) => {
      // Spawned.exited resolves up to 200 ms after the outer's 'exit'. In that window the outer is gone and its init
      // may be an orphan or a reused pid: the host must not signal it. The exit resolves 150 ms in, dated before it.
      const dated = Date.now() - 20;
      const exited = sleep(150).then((): Exit => ({ code: null, signal: "SIGKILL", atMs: dated }));
      const s = standIn({ exited, reaped: () => true, killGroupSends: false });
      const timer = setTimeout(killNow, 300);
      try {
        const { r, sent } = await endWith(s.c, { node: ABSENT, init: sleeper });
        assert.deepEqual(sent, [], "a reaped outer means no signal: " + show(sent));
        assert.equal(r.refusal?.code, "proof-canary-lost", show(r));
        assert.deepEqual(s.groupKillsAt, [], "no group kill after the outer was reaped");
      } finally {
        clearTimeout(timer);
      }
    });
  },
);

// The outer's own stat is the second guard behind reaped(): a zombie or an absent outer is not alive even while the host
// has not seen its 'exit'. The outer here is this process, so its stat is edited or withheld by pid.
function outerStatTest(name: string, readOuter: (real: string) => string): void {
  test(name, STAND_IN, async () => {
    await withSleeper(async (sleeper, killNow) => {
      const readStat = (pid: number): string => {
        const real = readFileSync("/proc/" + String(pid) + "/stat", "utf8");
        return pid === process.pid ? readOuter(real) : real;
      };
      const s = standIn({ exited: NEVER, reaped: () => false, killGroupSends: false });
      const timer = setTimeout(killNow, 300);
      try {
        const { sent } = await endWith(s.c, { node: ABSENT, init: sleeper }, { readStat });
        assert.deepEqual(sent, [], "an outer that reads as gone means no signal: " + show(sent));
      } finally {
        clearTimeout(timer);
      }
    });
  });
}

outerStatTest(
  "6b.E15 stand-in S2 (outer stat Z): the outer is a zombie though not reaped: nothing is sent",
  // The state is the first field after the last ')' of the comm; Z marks a zombie.
  (real) => real.slice(0, real.lastIndexOf(")") + 1) + " Z" + real.slice(real.lastIndexOf(")") + 3),
);

outerStatTest(
  "6b.E15 stand-in S2 (outer stat ENOENT): the outer's entry is absent though not reaped: nothing is sent",
  () => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  },
);

test("6b.E16 stand-in S4: a group kill that sent nothing is not a fallback", STAND_IN, async () => {
  const s = standIn({ exited: NEVER, reaped: () => false, killGroupSends: false });
  const { r } = await endWith(s.c, { node: ABSENT, init: ABSENT });
  assert.equal(r.refusal?.code, "proof-end", show(r));
  assert.equal(s.groupKillsAt.length, 1, "the group kill was attempted once");
  assert.equal(r.fallback, false, "killGroup() returned false, so no fallback ran: " + show(r));
});

// ---- 6d.W02: a control ----------------------------------------------------------------------------------------------

test(
  "6d.W02 W, 2 children: the bubblewrap argv as an operator's, with no end: the group kill ends both and their inits within 1 s",
  W2,
  async () => {
    const host = await hostFacts();
    const { bwrapArgv } = await import("../src/process/bubblewrap.ts");
    // The preset's argv without its status stream, which an operator's launcher has no descriptor for.
    const whole = bwrapArgv({ node: host.node, root: host.root, layout: await layoutOf() });
    const at = whole.indexOf("--json-status-fd");
    assert.ok(at > 0, "the status flag is where it was");
    const argv = [...whole.slice(0, at), ...whole.slice(at + 2)];
    const { checkProcessOptions } = await import("../src/process/options.ts");
    const launcher = (await loadLaunchers()).launcherFor(
      checkProcessOptions({
        launcher: { argv: [...argv], node: INSIDE.node, root: INSIDE.root },
        trustedLauncher: true,
      }),
      host,
      [],
    );
    const { spawnChild, awaitStart } = await loadSpawn();
    const { endCanary, readProcEntries } = await loadProof();
    const live: Live[] = [];
    await guarded(live, async () => {
      const ended: { id: string; c: LiveCanary; f: Found }[] = [];
      for (let n = 0; n < 2; n++) {
        const spawned = spawnChild({
          launcher,
          host,
          mode: "test",
          dataBytes: CANARY_DATA,
          extraDescriptor: false,
        });
        // startOne builds the preset's launcher alone, so the Live is built here.
        const spec = {
          launcher,
          host,
          mode: "test",
          dataBytes: CANARY_DATA,
          extraDescriptor: false,
        } as const;
        const c: Live = { spawned, started: awaitStart(spawned, host), host, spec, taken: 0 };
        live.push(c);
        const hello = await readyPid(c);
        const f = findChild(readProcEntries([hello]), spawned.argv, hello);
        assert.equal(f.k, "one", show(f));
        if (f.k !== "one") return;
        // The outer, the init and Node each carry the id.
        assert.ok(
          holders(spawned.id).length >= 3,
          "a sandbox with its init: " + show(holders(spawned.id)),
        );
        ended.push({ id: spawned.id, c, f: { pid: f.pid, startTime: f.startTime } });
      }
      const t0 = performance.now();
      const refusals = await Promise.all(ended.map((e) => endCanary(e.c, e.f)));
      assert.deepEqual(refusals, [undefined, undefined], show(refusals));
      for (const e of ended)
        assert.deepEqual(holders(e.id), [], "the outer, the init and Node are gone");
      const took = performance.now() - t0;
      assert.ok(took < 1_000, "gone after " + String(took) + " ms");
    });
  },
);

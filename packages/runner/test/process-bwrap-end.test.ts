// Task 6b.4: the end of a sandbox by its init first (ADR 0024 section 8; design note, "Task 6b.4"). Ids 6b.E01 to 6b.E07 are
// the note's; each name starts with its id and class. The note's signatures:
//   planEnd(e: { outerExited: boolean; initStartNow?: bigint; initStart: bigint }): "kill-init" | "wait"      src/process/proof.ts
//   judgeEnd's input gains initPid and initGoneAtMs, and its check "init"                                       src/process/proof.ts
//   endBubblewrap(c: LiveCanary, f: { node: Found; init: Found }): Promise<{ refusal?; ms; fallback }>        src/node/process/bubblewrap.ts
//
// Ungated: 6b.E01 and 6b.E02 are pure (no process, no timer). 6a's judgeEnd cases stay where they are, in
// process-proof.test.ts and process-proof-trust.test.ts; the new cases sit here.
//
// W tests (6b.E03 to 6b.E07) start the real /usr/bin/bwrap. Every one is skipped unless RESTACT_BWRAP=1; with it set each
// FAILS, not skips, when /usr/bin/bwrap is absent or a user namespace is refused (the canary does not reach ready).
//  - W2: Node canaries under the preset that never grow (the only probe sent is 6b.E04's loop): at most 2 at once in this
//    file (only 6b.E05 starts 2, the rest 1), 3 processes each (outer, init, Node) plus Node's 11 to 15 threads, about
//    100 MiB resident each, RLIMIT_DATA 896 MiB, RLIMIT_CPU 300 s; timeout 30 s. 6b.E04's looping canary burns one CPU
//    until its end, which is the first thing the test does after a 300 ms check that it loops. 6b.E06 adds one stray,
//    sh -c 'sleep 30; :' restact-stray-<token> and its one sleep: a fixed count of two processes, bounded at 30 s.
//
// The W tests run in CI's ci job (RESTACT_BWRAP=1) and, on a development machine, only by the scope line below, after the
// lines of process-bwrap-start.test.ts passed. The scope line of the design note's section 5 for this file, from
// packages/runner:
//   pnpm exec node -v    # must print v22.23.4; if not, put ~/.local/share/mise/shims first on PATH
//   RESTACT_BWRAP=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemorySwapMax=0 -p MemoryMax=2G -p RuntimeMaxSec=180 timeout -k 10 120 node --test test/process-bwrap-end.test.ts
//
// Bounds, by construction:
//  - No loop starts a process: every count is written at its test. Every wait has a timeout.
//  - Each W test ends what it started in a finally, with none of the code under test: the init's SIGKILL by pid after its
//    start time is read again (when one is known), a SIGKILL by pid to anything still holding the stray's marker, the group's
//    SIGKILL, then a wait of at most 1 s by start time for every process whose command line held the spawn's id. Each test
//    then asserts nothing holding its id or marker is left.
//  - The marker is built inside the sandbox (stray.sh) and never appears whole on a command line but the stray's own, so the
//    search by marker cannot match the test's shell, the outer, the init or this process.
//  - What a leftover sandbox is bounded by: the scope line's RuntimeMaxSec ends the scope and every process in its cgroup,
//    MemoryMax with no swap bounds the memory, and the stray's sleep ends at 30 s.
//
// How the sends are seen: process.kill is wrapped for the span of the call under test, passing every call through. A test
// that expects the init's SIGKILL asserts that the wrapper recorded it, so code that signals another way fails loudly
// instead of passing on an empty record.
//
// Choices where the note is silent (an implementer follows them, or changes the test with a reason):
//  - judgeEnd's init check runs only when initPid is given, so 6a's calls are unchanged. With initPid, an initGoneAtMs absent
//    or more than END_WAIT_MS (1,000 ms) after the kill is proof-end with check "init", pid the init's, waitMs 1000.
//  - planEnd gives "wait" when the init's start time is unreadable (initStartNow absent): nothing is signalled blind.
//  - endBubblewrap with the outer exited before the call returns refusal proof-canary-lost, fallback false, and sends no signal
//    to the init, Node, the outer or its group (6b.E07).
//  - endBubblewrap's ms is the longest of the outer's exit, Node's gone and the init's gone, from the init's SIGKILL; the test
//    also times the call with its own clock and requires under 1,250 ms.
//  - 6b.E06's fixture is test/fixtures/process/sandbox/stray.sh, reached inside the sandbox through the package root's bind. It
//    runs sh -c 'sleep 30; :' where the note says sh -c 'sleep 30': a shell given one command execs it, and the marker would
//    leave the command line.
//  - The helpers (gate, loaders, startOne, readyPid, judge, endAll, ...) moved from process-bwrap-start.test.ts to
//    test/process-bwrap-helpers.ts; startOne gained afterDashes, the arguments placed after bwrap's "--".
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { LiveCanary } from "../src/node/process/proof.ts";
import { INSIDE, insidePath } from "../src/process/bubblewrap.ts";
import type { Refusal } from "../src/process/refusals.ts";
import {
  endAll,
  judge,
  type Live,
  loadBwrapHost,
  readyPid,
  scan,
  startOf,
  startOne,
  until,
  W2,
} from "./process-bwrap-helpers.ts";
import { holders, hostFacts, killHolders, LINUX, show, sleep } from "./process-proof-helpers.ts";

const UNGATED = { skip: LINUX };

type Found = { pid: number; startTime: bigint };
type EndResult = { refusal?: Refusal; ms: number; fallback: boolean };
type EndFn = (c: LiveCanary, f: { node: Found; init: Found }) => Promise<EndResult>;
type EndInput = Parameters<typeof import("../src/process/proof.ts").judgeEnd>[0] & {
  initPid?: number;
  initGoneAtMs?: number;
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
  "6b.E01 pure: an init gone at 1,000 ms passes and at 1,001 ms is proof-end (init) with the init's pid and the 1000 ms wait",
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

// ---- the W tests ------------------------------------------------------------------------------------------------------

type Sent = { pid: number; signal: string | number | undefined };

// Wraps process.kill and passes every call through. The self-check proves the wrapper is the one in place.
function spyKills(): { sent: Sent[]; restore: () => void } {
  const real = process.kill;
  const sent: Sent[] = [];
  process.kill = ((pid: number, signal?: string | number) => {
    sent.push({ pid, signal });
    return real.call(process, pid, signal);
  }) as typeof process.kill;
  const restore = () => {
    process.kill = real;
  };
  process.kill(process.pid, 0);
  assert.deepEqual(
    sent,
    [{ pid: process.pid, signal: 0 }],
    "the wrapper on process.kill records calls",
  );
  sent.length = 0;
  return { sent, restore };
}

// The signals that can end something; signal 0 only asks whether a process is there.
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

// What every ended canary must show, from the test's own reads and clock: the call returned with no refusal and no fallback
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

// The test's own end, with none of the code under test: the init's SIGKILL by pid when its start time still matches, the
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
      // The stray is there before the end (a fixed count of one), so an empty search afterwards is not an empty search of a stray
      // that never started.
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

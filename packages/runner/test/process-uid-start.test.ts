// Task 6c.4: a start under a slot uid (ADR 0024 sections 4, 7 and 8, slice 6c). Ids 6c.C01 to 6c.C08 name the cases; each
// test name starts with its id and class.
//
// SAFETY. The K tests start slot processes under other uids and the helper, whose program calls kill(-1, SIGKILL). Each
// skips unless RESTACT_UID=1, and with it set calls needUid() first, which FAILS where a kill(-1) is not contained. The
// ungated run never sets RESTACT_UID. The K tests run by the orchestrator, by the lines of the design note's
// section 5 (pattern '^6c\.C0[46] ' for C04 and C06, '^6c\.C0[57] ' for C05 and C07), and in CI's uid job (sudo, ubuntu-26.04).
//
// Ungated (6c.C01 to 6c.C03, pure): no process starts. These tests replace node:child_process's spawn for their own
// duration (mock.method on the module's default export, then syncBuiltinESMExports so spawn.ts's import sees it) and read
// the call: the file, the arguments and the stdio. The stand-in returns a fake child (a few streams and an event emitter)
// whose pid, 4194305, is above Linux's largest pid_max, so a signal sent to it by mistake finds no process. Every such
// test asserts that the intercept fired, once, and that no signal was sent (a spy on process.kill that passes none).
//
// K tests (6c.C04 to 6c.C07), at fixed counts:
//  - 6c.C04 K3: 1 canary, slot 0, mode test, the helper's pid passed. 6c.C05 K3: 2 canaries, slots 0 and 1. 6c.C07 K3:
//    1 canary at a time, 5 runs one after another (task limits 8 to 12), slot 0, mode skip, hello wait 2.5 s. Each canary
//    is about 100 MiB resident, RLIMIT_DATA 896 MiB, RLIMIT_CPU 300 s; at most 4 at once, here at most 2. Each K3 test adds
//    one helper (one Node, about 50 MiB). 30 s a test.
//  - 6c.C06 K1: 1 shell (the limit shell with the reporter fixture as its command, no Node) under the slot argv, 4
//    processes at most (setpriv, sh, readlink, od), under 16 MiB; one helper. 20 s a test.
//  - The range is 4 slots and the spare; every wait has a timeout.
//  - Each K test ends in a finally: the helper's kill of each slot used, its close, the group SIGKILL of each spawned
//    process still unreaped, the wait of process-leaving.ts, and the test's own scan (holdersOfRange, zombies included) finding no
//    process of the range. Until task 6c.5 a canary ends by that group SIGKILL (a canary does not fork) and the uid is
//    checked clear after.
//
// 6c.C08 K0 (#693): one Node at a time, started as uid 0 by setpriv, that reads its own status and exits; no helper, no
// slot. It also runs without RESTACT_UID under RESTACT_UNSHARE=1, as the root of a user namespace.
//
// Choices where the note leaves room:
//  - launcherFor(o, host, layout, maxProcesses): a fourth argument, the number of slots, which the pool passes
//    from the checked options' maxProcesses; the note makes range.slots the proof's maxProcesses. Under uid a missing,
//    non-integer or above-MAX_PROCESSES maxProcesses throws a TypeError whose message starts "restact: " and names
//    maxProcesses; under none and bubblewrap the argument is not read.
//  - launcherFor with uid gives { prefix: [], node: host.node, root: host.root, preset: { k: "uid", range: { uidBase,
//    slots }, slotPrefix } } and nothing else in preset (no layout, no statusFd). slotPrefix(uid) is the argv before
//    "/bin/sh": slotArgv(uid) as given. Under uid the launcher's node and root are the host's own paths.
//  - SpawnSpec.slot is the slot's index from 0 (optional in the type, required under uid). The slot's id is range.uidBase
//    + slot, and spawnChild calls slotPrefix once with it. A spawn under uid whose slot is missing, not a whole number, or
//    not below range.slots (slot === slots is the helper's own id) throws an Error whose message starts "restact: internal
//    error: " and names the slot; no process starts, no descriptor stays open, and slotPrefix is not called. The other
//    internal errors of spawn.ts are plain Errors, so the test does not require a TypeError.
//  - Under uid spawn gives the child stdio ["pipe", "pipe", "pipe"] and, when extraDescriptor is set, the proof's
//    descriptor 100 as a number; nothing else sits above index 2. Spawned.status() and statusNow() read {k: "ok"} with no
//    child-pid or exit-code, as for no preset.
//  - The canary is found as in 6a (command line, NSpid) with the hello's pid. The slot's ids and capability sets are read
//    from the host's /proc/<pid>/status and judged by judgeIdState with caps 0 and ppid the host's pid: setpriv, the
//    limit shell and Node are one process by exec, so the canary is the spawned process. The limits are the rows of
//    /proc/<pid>/limits, soft and hard: cpu 300, core 0, processes 32 (the default task limit), data 896 MiB, stack 8 MiB.
//  - 6c.C07 pins ready at each task limit from 8 to 12, with no refusal from classifyStart (the uid row of issue 506),
//    records each outcome in a t.diagnostic line, and checks that no process of the range is left.
//  - Not checked here: NSS sources beyond files (issue 557) and setpriv's file chain (issue 558).
//  - 6a.C04's uid half ("a canary under the uid preset reaches ready with the report's descriptors and environment
//    matching /proc") is 6c.C04, which takes descriptor 100 and the environment from the canary's own report, and 6c.R08
//    (the host's reads made as the slot, task 6c.6), in process-uid-proof.test.ts.
//  - The proof's kind checks in src/node/process/proof.ts (no init, no endBubblewrap under uid) are observed by task
//    6c.6's tests (6c.R11 in process-proof.test.ts), which drive prove() under the preset; here 6c.C03 covers the spawn side of the same rule.

import assert from "node:assert/strict";
import cp, { type SpawnOptions, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { mock, test } from "node:test";
import type { HostFacts } from "../src/node/process/host.ts";
import type { Spawned, SpawnSpec } from "../src/node/process/spawn.ts";
import { INSIDE } from "../src/process/bubblewrap.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { parseLimits } from "../src/process/procfs.ts";
import { type ShellInput, shellArgs, spawnArgv } from "../src/process/shell.ts";
import { classifyStart, type StartOutcome } from "../src/process/start.ts";
import { judgeIdState, SETPRIV, slotArgv } from "../src/process/uid.ts";
import {
  ask,
  type Live,
  limitShell,
  loadLaunchers,
  loadSpawn,
  readyPid,
  scan,
  spyKills,
  startOf,
} from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { LINUX, plain, show } from "./process-proof-helpers.ts";
import { shellLines } from "./process-reach-helpers.ts";
import {
  found,
  holdersOfRange,
  inRange,
  K1,
  K3,
  killGroup,
  NO_LAYOUT,
  needUid,
  noneOf,
  ownCapEff,
  SLOTS,
  statusOf,
  UID_BASE,
  uidOptions,
  until,
} from "./process-uid-helpers.ts";

const UNGATED = { skip: LINUX };

const FAKE_HOST: HostFacts = {
  pid: 4242,
  pidNamespace: "pid:[4026531836]",
  pin: "a".repeat(64),
  integrity: "b".repeat(64),
  node: "/opt/hostnode/bin/node",
  root: "/srv/pkg",
  entry: "/srv/pkg/src/node/process/child.ts",
  code: "src",
  packageFiles: ["/srv/pkg/gen/integrity.js", "/srv/pkg/package.json", "/srv/pkg/src/a.ts"],
  userNamespace: false,
};

// ---- the intercept of spawn (pure tests) --------------------------------------------------------------------------------

// Above Linux's largest pid_max (2^22 = 4194304), so a signal to it, or to its group, finds nothing.
const FAKE_PID = 4_194_305;
type Call = { file: string; args: readonly string[]; options: SpawnOptions };
type Fake = EventEmitter & {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  stdio: unknown[];
};

function interceptSpawn(): { calls: Call[]; fakes: Fake[]; restore: () => Promise<void> } {
  const calls: Call[] = [];
  const fakes: Fake[] = [];
  const m = mock.method(cp, "spawn", (file: string, args: string[], options: SpawnOptions) => {
    calls.push({ file, args, options });
    const f = Object.assign(new EventEmitter(), {
      pid: FAKE_PID,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdio: [],
    });
    fakes.push(f);
    return f;
  });
  syncBuiltinESMExports();
  return {
    calls,
    fakes,
    restore: async () => {
      m.mock.restore();
      syncBuiltinESMExports();
    },
  };
}

// Runs body with spawn replaced and every signal blocked. The namespace's spawn is checked to be the stand-in before the
// body can reach the real one, and the signals the body sent are returned.
async function intercepted(
  body: (i: ReturnType<typeof interceptSpawn>) => Promise<void>,
): Promise<void> {
  const i = interceptSpawn();
  const ns = (await import("node:child_process")) as { spawn: unknown };
  assert.equal(ns.spawn, cp.spawn, "the ESM binding of spawn is the stand-in");
  const kills = spyKills(() => false);
  try {
    await body(i);
    assert.deepEqual(kills.sent, [], "a uid spawn signals nothing");
  } finally {
    kills.restore();
    await i.restore();
  }
}

const exitFake = (f: Fake): void => {
  f.emit("exit", 0, null);
  f.emit("close", 0, null);
};

const openFds = (): number => readdirSync("/proc/self/fd").length;

function uidSpec(over: Partial<SpawnSpec> & { launcher: SpawnSpec["launcher"] }): SpawnSpec {
  return {
    host: FAKE_HOST,
    mode: "test",
    dataBytes: CANARY_DATA,
    taskLimit: 32,
    helperPid: 777,
    slot: 3,
    extraDescriptor: true,
    ...over,
  } as SpawnSpec;
}

// ---- 6c.C01: the argv a uid spawn gives spawn() --------------------------------------------------------------------------

test(
  "6c.C01 pure: under uid spawnArgv is slotArgv(uidBase + slot), /bin/sh -c, the shell's arguments and the child argv, host paths only, no descriptor 4",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    const real = launcherFor(uidOptions(), FAKE_HOST, NO_LAYOUT, SLOTS);
    // slotPrefix is wrapped, not skipped: the wrapper records its argument and returns the real argv.
    const seen: number[] = [];
    const slotPrefix = (uid: number): readonly string[] => {
      seen.push(uid);
      return (real.preset as { slotPrefix(uid: number): readonly string[] }).slotPrefix(uid);
    };
    const launcher = { ...real, preset: { ...real.preset, slotPrefix } } as typeof real;
    const spec = uidSpec({ launcher });
    const input: ShellInput = {
      mode: "test",
      dataBytes: CANARY_DATA,
      taskLimit: 32,
      hostPid: FAKE_HOST.pid,
      hostPidNamespace: FAKE_HOST.pidNamespace,
      helperPid: 777,
      slotId: UID_BASE + 3, // 6c.N02: the shell is told the id setpriv is given
      node: FAKE_HOST.node,
      root: FAKE_HOST.root,
      packageFiles: FAKE_HOST.packageFiles,
    };
    const { shellInputOf } = await loadSpawn();
    assert.deepEqual(plain(shellInputOf(spec)), plain(input), "the shell is told host paths");

    await intercepted(async (i) => {
      const sp = await (await loadSpawn()).spawnChild(spec);
      assert.equal(i.calls.length, 1, "the intercept fired once");
      assert.deepEqual(seen, [UID_BASE + 3], "slotPrefix got the slot's id, once");
      const call = i.calls[0] as Call;
      const want = spawnArgv(slotArgv(UID_BASE + 3), limitShell(), shellArgs(input), sp.argv);
      assert.deepEqual(
        [call.file, ...call.args],
        [...want],
        "the argv is setpriv's, then the shell",
      );
      assert.equal(call.file, "/usr/bin/setpriv");
      for (const a of call.args.slice(slotArgv(UID_BASE + 3).length - 1)) {
        assert.equal(a.includes(INSIDE.root), false, "no bubblewrap inside path: " + a);
        assert.equal(a.includes(INSIDE.node), false, "no bubblewrap inside path: " + a);
      }
      assert.ok(sp.argv.includes(FAKE_HOST.entry), "the child runs the host's entry path");
      assert.equal(sp.argv[0], FAKE_HOST.node, "and the host's Node");
      const stdio = call.options.stdio as unknown[];
      assert.deepEqual(stdio, [
        ...["pipe", "pipe", "pipe"],
        ...Array.from({ length: 97 }, () => "ignore"),
        stdio[100],
      ]);
      assert.equal(typeof stdio[100], "number", "descriptor 100 is the proof's");
      assert.equal(call.options.detached, true, "a process group of its own");
      assert.equal(call.options.cwd, "/");
      const env = call.options.env as NodeJS.ProcessEnv;
      // Node copies inherited names into a child's environment, so the object has no prototype (slice 6d).
      assert.equal(Object.getPrototypeOf(env), null, "the environment has no prototype");
      assert.deepEqual(
        Object.entries(env),
        [["NODE_V8_COVERAGE", undefined]],
        "the environment is the one key set to undefined, as the code gives it",
      );
    });
  },
);

test("6c.C01 pure: the preset's slotPrefix is slotArgv", UNGATED, async () => {
  const { launcherFor } = await loadLaunchers();
  const l = launcherFor(uidOptions(), FAKE_HOST, NO_LAYOUT, SLOTS);
  const preset = l.preset as unknown as { slotPrefix(uid: number): readonly string[] };
  for (const uid of [UID_BASE, UID_BASE + 3, UID_BASE + SLOTS - 1]) {
    assert.deepEqual([...preset.slotPrefix(uid)], [...slotArgv(uid)]);
  }
});

// ---- 6c.N02: the slot id the shell is told is the id setpriv is given --------------------------------------------------------

test(
  "6c.N02 pure: under uid slotPrefix gets uidBase + slot once and argument 8 of the shell is that id; no preset and bubblewrap pass -",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    const { spawnChild, shellInputOf } = await loadSpawn();
    const real = launcherFor(uidOptions(), FAKE_HOST, NO_LAYOUT, SLOTS);
    const seen: number[] = [];
    const slotPrefix = (uid: number): readonly string[] => {
      seen.push(uid);
      return (real.preset as { slotPrefix(uid: number): readonly string[] }).slotPrefix(uid);
    };
    const launcher = { ...real, preset: { ...real.preset, slotPrefix } } as typeof real;
    // The shell's own name is its $0, and the id is its 8th word after the contract version: index 8 of shellArgs.
    const slotWord = (c: Call): string | undefined => {
      const at = c.args.indexOf("restact-limit");
      assert.ok(at > 0, "the shell's arguments are in the argv");
      return c.args[at + 8];
    };
    await intercepted(async (i) => {
      for (const [slot, mode] of [
        [0, "test"],
        [3, "skip"],
      ] as const) {
        spawnChild(uidSpec({ launcher, slot, mode }));
      }
      assert.equal(i.calls.length, 2, "the intercept fired twice");
      assert.deepEqual(seen, [UID_BASE, UID_BASE + 3], "slotPrefix got each slot's id, once");
      for (const [n, id] of [UID_BASE, UID_BASE + 3].entries()) {
        const c = i.calls[n] as Call;
        assert.equal(slotWord(c), String(id), "the shell is told the id");
        // The same id is what setpriv is given, so the shell checks what was asked for.
        assert.ok(c.args.includes("--reuid=" + String(id)), "setpriv --reuid");
        assert.ok(c.args.includes("--regid=" + String(id)), "setpriv --regid");
      }
      // No preset: the shell is told no id, even though the spec names a slot.
      const none = launcherFor(checkProcessOptions({ uncontained: true }), FAKE_HOST, NO_LAYOUT);
      spawnChild(uidSpec({ launcher: none, slot: 3 }));
      assert.equal(i.calls.length, 3, "the intercept fired for the third spawn");
      assert.equal(slotWord(i.calls[2] as Call), "-");
    });
    // Bubblewrap is not spawned here (its status descriptor needs a real stdio): its input and argument list are read.
    const bw = launcherFor(checkProcessOptions({}), FAKE_HOST, [
      { path: "/usr/bin", kind: "dir" },
      { path: "/usr/lib", kind: "dir" },
      { path: "/usr/lib64", kind: "absent" },
      { path: "/bin", kind: { link: "usr/bin" } },
      { path: "/lib", kind: { link: "usr/lib" } },
      { path: "/lib64", kind: { link: "usr/lib" } },
    ]);
    const bwInput = shellInputOf(uidSpec({ launcher: bw, slot: 3 }));
    assert.equal((bwInput as { slotId?: number }).slotId, undefined, "bubblewrap has no slot id");
    assert.equal(shellArgs(bwInput)[8], "-");
    const uidInput = shellInputOf(uidSpec({ launcher }));
    assert.equal((uidInput as { slotId?: number }).slotId, UID_BASE + 3);
  },
);

// ---- 6c.C02: launcherFor and the spawn's internal errors -----------------------------------------------------------------

test(
  "6c.C02 pure: launcherFor gives uid its preset, operator its argv, and a uid spawn without a slot in range is an internal error",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    const none = launcherFor(checkProcessOptions({ uncontained: true }), FAKE_HOST, NO_LAYOUT);
    assert.deepEqual(plain(none), { prefix: [], node: FAKE_HOST.node, root: FAKE_HOST.root });

    const l = launcherFor(uidOptions(), FAKE_HOST, NO_LAYOUT, SLOTS);
    assert.deepEqual(plain(l.prefix), []);
    assert.equal(l.node, FAKE_HOST.node, "a slot runs on the host's real Node");
    assert.equal(l.root, FAKE_HOST.root, "and the host's real package root");
    assert.ok(Object.isFrozen(l), "the launcher is frozen");
    const preset = l.preset as unknown as Record<string, unknown> | undefined;
    assert.ok(preset, "uid has a preset");
    assert.deepEqual(Object.keys(preset ?? {}).sort(), ["k", "range", "setpriv", "slotPrefix"]);
    assert.equal(preset?.k, "uid");
    assert.deepEqual(plain(preset?.range), { uidBase: UID_BASE, slots: SLOTS });
    assert.equal(typeof preset?.slotPrefix, "function");

    const skip = launcherFor(uidOptions({ uncontained: true }), FAKE_HOST, NO_LAYOUT, SLOTS);
    assert.equal(
      (skip.preset as { k?: string } | undefined)?.k,
      "uid",
      "skip mode keeps the preset",
    );

    for (const bad of [undefined, 1.5]) {
      assert.throws(
        () =>
          (launcherFor as (...a: unknown[]) => unknown)(uidOptions(), FAKE_HOST, NO_LAYOUT, bad),
        (e: unknown) => e instanceof TypeError && /^restact: .*maxProcesses/.test(e.message),
        "a range needs a whole number of slots: " + String(bad),
      );
    }
    // A slot count does not make an operator's launcher a uid one.
    const op = launcherFor(
      checkProcessOptions({ launcher: { argv: ["/usr/bin/true"] }, trustedLauncher: true }),
      FAKE_HOST,
      NO_LAYOUT,
      SLOTS,
    );
    assert.deepEqual(plain(op), {
      prefix: ["/usr/bin/true"],
      node: FAKE_HOST.node,
      root: FAKE_HOST.root,
      preset: { k: "operator", env: {} },
    });

    // A slot that is missing, fractional, negative or the spare's own id starts nothing: the spare is the helper's, and
    // slotPrefix is not called for any of them.
    const asked: number[] = [];
    const guarded = {
      ...l,
      preset: {
        ...(l.preset as object),
        slotPrefix: (uid: number): readonly string[] => {
          asked.push(uid);
          return [];
        },
      },
    } as unknown as typeof l;
    await intercepted(async (i) => {
      const { spawnChild } = await loadSpawn();
      const before = openFds();
      const cases: [string, number | undefined][] = [
        ["missing", undefined],
        ["the spare", SLOTS],
        ["above the spare", SLOTS + 5],
        ["negative", -1],
        ["fractional", 1.5],
        ["not a number", Number.NaN],
      ];
      for (const [name, slot] of cases) {
        const spec = uidSpec({ launcher: guarded, ...(slot === undefined ? {} : { slot }) });
        const bare = slot === undefined ? ({ ...spec, slot: undefined } as SpawnSpec) : spec;
        assert.throws(
          () => spawnChild(bare),
          (e: unknown) => e instanceof Error && /^restact: internal error: .*slot/.test(e.message),
          name,
        );
      }
      assert.deepEqual(asked, [], "slotPrefix saw nothing for a bad slot");
      assert.equal(i.calls.length, 0, "no process was started by a refused spec");
      assert.equal(openFds(), before, "no descriptor is left open");
    });
  },
);

// A refused spec or proof starts nothing: no spawn call and no descriptor left open.
test(
  "6c.C02 pure: a launcher whose preset kind is unknown throws and starts nothing, and a range above MAX_PROCESSES is a TypeError naming maxProcesses",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    const l = launcherFor(uidOptions(), FAKE_HOST, NO_LAYOUT, SLOTS);
    const other = { ...l, preset: { k: "other" } } as unknown as typeof l;
    await intercepted(async (i) => {
      const { spawnChild } = await loadSpawn();
      const before = openFds();
      assert.throws(
        () => spawnChild(uidSpec({ launcher: other })),
        /unknown launcher preset/,
        "an unknown kind never falls back to the launcher's own prefix",
      );
      assert.equal(i.calls.length, 0, "no process was started");
      assert.equal(openFds(), before, "no descriptor is left open");
    });
    const { MAX_PROCESSES } = await import("../src/process/uid.ts");
    assert.doesNotThrow(() => launcherFor(uidOptions(), FAKE_HOST, NO_LAYOUT, MAX_PROCESSES));
    assert.throws(
      () => launcherFor(uidOptions(), FAKE_HOST, NO_LAYOUT, MAX_PROCESSES + 1),
      (e: unknown) => e instanceof TypeError && /^restact: .*maxProcesses/.test(e.message),
    );
  },
);

test(
  "6c.C02 pure: fewer than 2 slots under uid is a TypeError naming maxProcesses; 2 is taken (#857)",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    for (const few of [1, 0]) {
      assert.throws(
        () => launcherFor(uidOptions(), FAKE_HOST, NO_LAYOUT, few),
        (e: unknown) => e instanceof TypeError && /^restact: .*maxProcesses.*\b2\b/.test(e.message),
        "slots: " + String(few),
      );
    }
    const p = launcherFor(uidOptions(), FAKE_HOST, NO_LAYOUT, 2).preset;
    assert.ok(p?.k === "uid");
    assert.equal(p.range.slots, 2);
  },
);

// ---- 6c.C03: no bubblewrap step under uid ---------------------------------------------------------------------------------

test(
  "6c.C03 pure: under uid there is no status descriptor, no inside path and no signal, and the status reads as no preset's",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    const l = launcherFor(uidOptions(), FAKE_HOST, NO_LAYOUT, SLOTS);
    await intercepted(async (i) => {
      const { spawnChild } = await loadSpawn();
      const withExtra = spawnChild(uidSpec({ launcher: l, extraDescriptor: true }));
      const without = spawnChild(uidSpec({ launcher: l, extraDescriptor: false }));
      assert.equal(i.calls.length, 2, "the intercept fired twice");
      const a = (i.calls[0] as Call).options.stdio as unknown[];
      const b = (i.calls[1] as Call).options.stdio as unknown[];
      // The status stream is descriptor 4 under bubblewrap; nothing sits there or above under uid.
      assert.ok(a.length === 101 && typeof a[100] === "number", "descriptor 100: " + show(a));
      assert.ok(
        a.slice(3, 100).every((s) => s === "ignore"),
        "and no other: " + show(a),
      );
      assert.equal(b.length, 3, "no descriptor by the proof: " + show(b));
      for (const s of [a, b]) {
        assert.deepEqual(s.slice(0, 3), ["pipe", "pipe", "pipe"]);
        assert.notEqual(s[4], "pipe", "no status descriptor");
      }
      // insidePath: every package file and the entry stay host paths on the command line.
      const args = (i.calls[0] as Call).args;
      for (const f of [...FAKE_HOST.packageFiles, FAKE_HOST.entry, FAKE_HOST.node]) {
        assert.ok(
          args.some((x) => x === f || x.endsWith("=" + f)),
          "a host path stays: " + f,
        );
      }
      assert.equal(
        args.some((x) => x.startsWith(INSIDE.root) || x.includes("=" + INSIDE.root)),
        false,
      );
      // The status reads as it does with no preset: ok, with nothing in it.
      for (const [sp, fake] of [
        [withExtra, i.fakes[0]],
        [without, i.fakes[1]],
      ] as [Spawned, Fake][]) {
        assert.deepEqual(plain(sp.statusNow()), { k: "ok" });
        exitFake(fake);
        assert.deepEqual(plain(await sp.status()), { k: "ok" });
      }
    });
  },
);

function idState(c: Live & { slot: number }, base: number, pid: number) {
  const s = statusOf(pid);
  assert.ok(s, "the host reads the canary's status");
  if (s === undefined) throw new Error("unreachable");
  // setpriv, the limit shell and Node are one process by exec, so the canary is the spawned pid and its parent is this host.
  assert.equal(pid, c.spawned.pid, "the canary is the spawned process");
  const r = judgeIdState(s, { id: base + c.slot, caps: 0n, ppid: process.pid }, "canary");
  assert.equal(r, undefined, "judgeIdState passes for slot " + String(c.slot) + ": " + show(r));
  return s;
}

// ---- 6c.C04 -----------------------------------------------------------------------------------------------------------

test(
  "6c.C04 K3, 1 canary in slot 0, reach mode, the helper's pid passed: ready, judgeIdState passes, descriptor 100 closed, the environment empty, limits cpu 300, core 0, processes 32, stack 8 MiB, data 896 MiB",
  K3,
  async () => {
    await inRange(async (r) => {
      const c = await r.start(0);
      const hello = await readyPid(c);
      const node = await found(c, hello, await scan([hello]));
      idState(c, r.base, node.pid);
      const p = "/proc/" + String(node.pid);
      const limits = parseLimits(readFileSync(p + "/limits", "utf8"));
      assert.ok(limits, "the host's read of the limits parses");
      assert.deepEqual(limits?.cpu, { soft: 300n, hard: 300n });
      assert.deepEqual(limits?.core, { soft: 0n, hard: 0n });
      assert.deepEqual(limits?.processes, { soft: 32n, hard: 32n });
      assert.deepEqual(limits?.stack, { soft: 8_388_608n, hard: 8_388_608n });
      assert.deepEqual(limits?.data, { soft: BigInt(CANARY_DATA), hard: BigInt(CANARY_DATA) });
      // A host without CAP_SYS_PTRACE (bit 19) is refused both reads with EACCES. A host with it (CI's job runs as
      // full root) gets ENOENT for the descriptor link and an empty environ, as the canary has neither. The canary's
      // own report below is the evidence for descriptor 100 and the environment either way.
      const ptrace = (ownCapEff() & (1n << 19n)) !== 0n;
      if (ptrace) {
        assert.throws(
          () => readlinkSync(p + "/fd/100"),
          { code: "ENOENT" },
          "descriptor 100 is not open",
        );
        assert.equal(readFileSync(p + "/environ", "latin1"), "", "the environment is empty");
      } else {
        assert.throws(
          () => readlinkSync(p + "/fd/100"),
          { code: "EACCES" },
          "the host cannot read a slot's descriptors",
        );
        assert.throws(
          () => readFileSync(p + "/environ", "latin1"),
          { code: "EACCES" },
          "the host cannot read a slot's environment",
        );
      }
      assert.equal(
        startOf(node.pid),
        node.startTime,
        "the reads are of the process that was found",
      );
      const rep = await ask(c, { k: "report", fds: [100] });
      assert.equal(rep.k, "state");
      if (rep.k !== "state") return;
      assert.deepEqual(rep.env, []);
      assert.deepEqual(plain(rep.fds), [{ fd: 100, open: false }]);
    });
  },
);

// ---- 6c.C05 -----------------------------------------------------------------------------------------------------------

test(
  "6c.C05 K3, 2 canaries in slots 0 and 1: each found once, the uids differ, both answer",
  K3,
  async () => {
    await inRange(async (r) => {
      // Exactly 2 canaries, started one after the other and alive together.
      const a = await r.start(0);
      const b = await r.start(1);
      const helloA = await readyPid(a);
      const helloB = await readyPid(b);
      const entries = await scan([helloA, helloB]);
      const na = await found(a, helloA, entries);
      const nb = await found(b, helloB, entries);
      assert.notEqual(na.pid, nb.pid);
      const sa = idState(a, r.base, na.pid);
      const sb = idState(b, r.base, nb.pid);
      assert.notEqual(sa.uid[0], sb.uid[0], "two slots, two uids");
      assert.deepEqual(plain(await ask(a, { k: "ping" })), { k: "pong", heldBytes: 0 });
      assert.deepEqual(plain(await ask(b, { k: "ping" })), { k: "pong", heldBytes: 0 });
    });
  },
);

// ---- 6c.C06 -----------------------------------------------------------------------------------------------------------

test(
  "6c.C06 K1: the reporter under the slot argv in reach mode with the helper's pid: no shell line, exit 0",
  K1,
  async () => {
    await inRange(async (r) => {
      const reporter = join(r.host.root, "test/fixtures/process/reporter.sh");
      assert.ok(existsSync(reporter), "the fixture is on the host's path");
      const input: ShellInput = {
        mode: "test",
        dataBytes: CANARY_DATA,
        taskLimit: r.checked.taskLimit as number,
        hostPid: r.host.pid,
        hostPidNamespace: r.host.pidNamespace,
        helperPid: r.helperPid,
        slotId: r.base,
        node: r.host.node,
        root: r.host.root,
        packageFiles: r.host.packageFiles,
      };
      const argv = spawnArgv(slotArgv(r.base), limitShell(), shellArgs(input), [
        "/bin/sh",
        reporter,
        "a b",
      ]);
      const [cmd, ...args] = argv;
      assert.ok(cmd);
      const child = r.raw(
        spawn(cmd, args, { cwd: "/", env: {}, detached: true, stdio: ["ignore", "pipe", "pipe"] }),
        0,
      );
      let out = "";
      let err = "";
      const cap = 65_536;
      child.stdout?.on("data", (d: Buffer) => {
        if (out.length < cap) out += d.toString("utf8");
      });
      child.stderr?.on("data", (d: Buffer) => {
        if (err.length < cap) err += d.toString("utf8");
      });
      const code = await new Promise<number | null>((resolve) => {
        const t = setTimeout(() => {
          killGroup(child.pid);
          resolve(null);
        }, 8_000);
        child.on("close", (c) => {
          clearTimeout(t);
          resolve(c);
        });
      });
      assert.deepEqual(
        shellLines(err),
        [],
        "every reach attempt fails, so the shell refuses nothing: " + err,
      );
      assert.equal(code, 0, err);
      assert.equal(out, "", "descriptor 1 stays empty");
      const rows = err.split("\n").filter((l) => l.startsWith("reporter "));
      assert.ok(rows.includes("reporter arg=a b"), "the reporter ran with its argument");
      assert.ok(rows.includes("reporter cwd=/"), "from /");
    });
  },
);

// ---- 6c.C07 -----------------------------------------------------------------------------------------------------------

test(
  "6c.C07 K3, 1 canary a run at task limits 8 to 12 (an internal spec): each gives ready, and the run leaves no process of the range",
  K3,
  async (t) => {
    await inRange(async (r) => {
      // 5 runs, one after another in slot 0; the hello wait is 2.5 s so the whole test stays under 30 s. Measured under
      // the uid preset in the container (the uid row of issue 506): 8 to 12 give ready.
      const lines: string[] = [];
      for (const limit of [8, 9, 10, 11, 12]) {
        const c = await r.start(0, { taskLimit: limit, mode: "skip", helloMs: 2_500 });
        const o: StartOutcome = await c.started.outcome;
        const rs = classifyStart(o, {
          shell: (await loadSpawn()).shellInputOf(c.spec),
          userNamespace: r.host.userNamespace,
        });
        lines.push(
          "task limit " + String(limit) + ": " + show(o) + " -> " + show(rs.map((x) => x.code)),
        );
        assert.equal(o.k, "ready", "task limit " + String(limit) + ": " + show(o));
        assert.deepEqual(rs, [], "task limit " + String(limit));
        // The end of this run: the helper's kill of the slot, the group SIGKILL, and the uid clear within 1 s.
        await r.killSlot(0);
        c.spawned.killGroup();
        await until(
          noneOf(r.base, SLOTS),
          1_000,
          "slot ids " + String(r.base) + " to " + String(r.base + SLOTS - 1) + " to clear",
        );
        assert.deepEqual(
          holdersOfRange(r.base, SLOTS),
          [],
          "no process of the slots after the run at " + String(limit),
        );
      }
      t.diagnostic(lines.join("\n"));
    });
  },
);

// ---- 6c.N14 to 6c.N17: the shell refuses a slot whose ids are not the slot's (#557) -----------------------------------------
// K1, gated like C06: the limit shell with the reporter fixture as its command (no Node) under an edited or real slotArgv.
// The edited argv is the only way to make setpriv give another id than the one asked for without an account source. Each
// test starts at most 2 shells, one at a time, each ending by itself within 8 s at 3 processes (setpriv, sh, readlink);
// the process of base + 1 is slot 1's id, which no slot holds, and inRange's finally kills it by the helper.

type Ran = { code: number | null; out: string; err: string };

async function runShell(
  r: { raw(c: ReturnType<typeof spawn>, slot: number): ReturnType<typeof spawn> },
  argv: readonly string[],
  slot: number,
): Promise<Ran> {
  const [cmd, ...args] = argv;
  assert.ok(cmd);
  const child = r.raw(
    spawn(cmd, args, { cwd: "/", env: {}, detached: true, stdio: ["ignore", "pipe", "pipe"] }),
    slot,
  );
  let out = "";
  let err = "";
  const cap = 65_536;
  child.stdout?.on("data", (d: Buffer) => {
    if (out.length < cap) out += d.toString("utf8");
  });
  child.stderr?.on("data", (d: Buffer) => {
    if (err.length < cap) err += d.toString("utf8");
  });
  const code = await new Promise<number | null>((resolve) => {
    const t = setTimeout(() => {
      killGroup(child.pid);
      resolve(null);
    }, 8_000);
    child.on("close", (c) => {
      clearTimeout(t);
      resolve(c);
    });
  });
  return { code, out, err };
}

type RangeCtx = Parameters<Parameters<typeof inRange>[0]>[0];
function reporterOf(r: RangeCtx): string {
  const reporter = join(r.host.root, "test/fixtures/process/reporter.sh");
  assert.ok(existsSync(reporter), "the fixture is on the host's path");
  return reporter;
}
function inputFor(r: RangeCtx, mode: "test" | "skip", slotId: number): ShellInput {
  return {
    mode,
    dataBytes: CANARY_DATA,
    taskLimit: r.checked.taskLimit as number,
    hostPid: r.host.pid,
    hostPidNamespace: r.host.pidNamespace,
    helperPid: r.helperPid,
    slotId,
    node: r.host.node,
    root: r.host.root,
    packageFiles: r.host.packageFiles,
  };
}
const four = (n: number): string => [n, n, n, n].join(",");
const refusedAt = (r: Ran, want: string): void => {
  assert.deepEqual(shellLines(r.err), [want, "restact-limit/1 end 1"], r.err);
  assert.equal(r.code, 3, r.err);
  assert.equal(r.out, "", "descriptor 1 stays empty");
  assert.equal(
    r.err.split("\n").some((l) => l.startsWith("reporter ")),
    false,
    "the child never started",
  );
};
// The argv of slotArgv(base) with the named options given another id.
const edited = (base: number, to: number, which: readonly ("reuid" | "regid")[]): string[] =>
  slotArgv(base).map((a) => {
    for (const w of which)
      if (a === "--" + w + "=" + String(base)) return "--" + w + "=" + String(to);
    return a;
  });

test(
  "6c.N14 K1 --reuid and --regid edited to base + 1, the shell told base: the refusal names both ids, in reach and skip mode",
  K1,
  async () => {
    await inRange(async (r) => {
      const other = r.base + 1;
      const argvOf = (mode: "test" | "skip") => {
        const a = edited(r.base, other, ["reuid", "regid"]);
        // The edit took: without this the shell would be told base and given base, and the test would pass for nothing.
        assert.ok(a.includes("--reuid=" + String(other)) && a.includes("--regid=" + String(other)));
        return spawnArgv(a, limitShell(), shellArgs(inputFor(r, mode, r.base)), [
          "/bin/sh",
          reporterOf(r),
          "a b",
        ]);
      };
      for (const mode of ["test", "skip"] as const) {
        const ran = await runShell(r, argvOf(mode), 1);
        refusedAt(
          ran,
          "restact-limit/1 refuse uid-slot-ids want=" +
            String(r.base) +
            " uid=" +
            four(other) +
            " gid=" +
            four(other),
        );
      }
    });
  },
);

test(
  "6c.N15 K1 --regid alone edited to base + 1: only the gid differs, and the refusal says so",
  K1,
  async () => {
    await inRange(async (r) => {
      const other = r.base + 1;
      const a = edited(r.base, other, ["regid"]);
      assert.ok(a.includes("--regid=" + String(other)) && a.includes("--reuid=" + String(r.base)));
      const argv = spawnArgv(a, limitShell(), shellArgs(inputFor(r, "test", r.base)), [
        "/bin/sh",
        reporterOf(r),
        "a b",
      ]);
      const ran = await runShell(r, argv, 0);
      refusedAt(
        ran,
        "restact-limit/1 refuse uid-slot-ids want=" +
          String(r.base) +
          " uid=" +
          four(r.base) +
          " gid=" +
          four(other),
      );
    });
  },
);

test(
  "6c.N16 K1 the real slotArgv(base), the shell told base, reach mode with the helper's pid: no shell line and exit 0",
  K1,
  async () => {
    await inRange(async (r) => {
      const argv = spawnArgv(
        slotArgv(r.base),
        limitShell(),
        shellArgs(inputFor(r, "test", r.base)),
        ["/bin/sh", reporterOf(r), "a b"],
      );
      const ran = await runShell(r, argv, 0);
      assert.deepEqual(shellLines(ran.err), [], "all eight ids are base: " + ran.err);
      assert.equal(ran.code, 0, ran.err);
      assert.ok(ran.err.split("\n").includes("reporter arg=a b"), "the reporter ran");
    });
  },
);

// N17 needs its own container line: a read-only passwd bound over /etc/passwd (the orchestrator adds
//   -v <worktree>/packages/runner/test/fixtures/process/uid/passwd-name-2000:/etc/passwd:ro
// and -e RESTACT_UID_BASE=2000 -e RESTACT_UID_PASSWD_FIXTURE=1). The account is named by the base id and has the uid
// base + 1, so setpriv, which reads --reuid as a name before a number, runs the slot as base + 1.
const N17 =
  process.env.RESTACT_UID_PASSWD_FIXTURE === "1"
    ? K1
    : { ...K1, skip: "needs the passwd fixture bind of 6c.N17" };
test(
  "6c.N17 K1 an account named base whose uid is base + 1: the real slotArgv(base) runs the shell as base + 1 and it refuses",
  N17,
  async () => {
    await inRange(async (r) => {
      assert.equal(r.base, 2000, "the fixture names the account 2000: RESTACT_UID_BASE=2000");
      const fixture = readFileSync(
        join(r.host.root, "test/fixtures/process/uid/passwd-name-2000"),
        "utf8",
      );
      // The bind fired: this container's /etc/passwd is the fixture, so the name lookup has something to find.
      assert.equal(
        readFileSync("/etc/passwd", "utf8"),
        fixture,
        "/etc/passwd is the bound fixture",
      );
      const argv = spawnArgv(
        slotArgv(r.base),
        limitShell(),
        shellArgs(inputFor(r, "test", r.base)),
        ["/bin/sh", reporterOf(r), "a b"],
      );
      const ran = await runShell(r, argv, 1);
      // The name-first lookup moved the uid only: no group is named 2000, so --regid stays numeric.
      refusedAt(
        ran,
        "restact-limit/1 refuse uid-slot-ids want=" +
          String(r.base) +
          " uid=" +
          four(r.base + 1) +
          " gid=" +
          four(r.base),
      );
    });
  },
);

// ---- 6c.C08: a uid 0 host whose own start left it without the capabilities (#693) ------------------------------------------

// The uid job's host holds the four capabilities, so setpriv starts a uid 0 host from it; elsewhere a user namespace gives
// the uid 0. The gate is process-reach-bwrap.test.ts's: Ubuntu refuses unshare's uid map.
const IN_UID_JOB = process.env.RESTACT_UID === "1";
const K0 = {
  skip:
    process.platform !== "linux"
      ? LINUX
      : IN_UID_JOB || process.env.RESTACT_UNSHARE === "1"
        ? false
        : "set RESTACT_UID=1 (CI's uid job) or RESTACT_UNSHARE=1: this test starts a host as uid 0",
  timeout: 15_000,
};
const JUDGE_SELF = `
import { readStatic } from ${JSON.stringify(new URL("../src/node/process/readings.ts", import.meta.url).href)};
import { judgeUidHost } from ${JSON.stringify(new URL("../src/process/uid.ts", import.meta.url).href)};
const { status } = readStatic();
if (status.k !== "ok") throw new Error("the status is " + status.k);
const { uid, capBnd } = status.v;
console.log(JSON.stringify({ uid, capBnd: capBnd.toString(16), refusal: judgeUidHost(status.v) ?? null }));
`;
type Judged = {
  uid: number[];
  capBnd: string;
  refusal: { code: string; values: { missing: string } } | null;
};

// Starts Node as uid 0 with setpriv's options and gives what that host reads and judges of itself. The inheritable and
// ambient sets are emptied first: the job's non-root leg holds the four in both.
function judgedAsRoot(options: readonly string[]): Judged {
  if (IN_UID_JOB) needUid();
  const toRoot = IN_UID_JOB
    ? [SETPRIV, "--reuid=0", "--regid=0", "--clear-groups"]
    : ["/usr/bin/unshare", "--user", "--map-root-user", SETPRIV];
  const [program = "", ...args] = [
    ...toRoot,
    "--inh-caps=-all",
    "--ambient-caps=-all",
    ...options,
    process.execPath,
    "--input-type=module",
    "-e",
    JUDGE_SELF,
  ];
  const r = cp.spawnSync(program, args, { env: {}, timeout: 10_000, encoding: "utf8" });
  assert.equal(r.status, 0, "the uid 0 host ran: " + String(r.error ?? r.stderr));
  const judged = JSON.parse(r.stdout) as Judged;
  assert.deepEqual(judged.uid, [0, 0, 0, 0]);
  return judged;
}
const FOUR = 0x1e0n;

test(
  "6c.C08 K0 a uid 0 host whose bounding set is the four capabilities is not refused",
  K0,
  () => {
    const j = judgedAsRoot(["--bounding-set=-all,+setuid,+setgid,+kill,+setpcap"]);
    assert.equal(j.capBnd, "1e0");
    assert.equal(j.refusal, null);
  },
);

test(
  "6c.C08 K0 a uid 0 host started with no CAP_KILL in its bounding set is refused uid-capabilities",
  K0,
  () => {
    const j = judgedAsRoot(["--bounding-set=-kill"]);
    assert.equal(BigInt("0x" + j.capBnd) & FOUR, 0x1c0n, "the bounding set lacks CAP_KILL alone");
    assert.equal(j.refusal?.code, "uid-capabilities");
    assert.equal(j.refusal?.values.missing, "CAP_KILL");
  },
);

test(
  "6c.C08 K0 a uid 0 host started under SECBIT_NOROOT with nothing ambient is refused uid-capabilities",
  K0,
  () => {
    const j = judgedAsRoot(["--securebits=+noroot"]);
    assert.equal(BigInt("0x" + j.capBnd) & FOUR, FOUR, "the bounding set still holds the four");
    assert.equal(j.refusal?.code, "uid-capabilities");
    assert.equal(j.refusal?.values.missing, "CAP_KILL,CAP_SETGID,CAP_SETUID,CAP_SETPCAP");
  },
);

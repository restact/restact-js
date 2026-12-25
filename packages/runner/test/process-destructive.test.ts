// Slice 8 Tasks 5a and 5b: hostile children, a killed host and a soak against both presets (ADR 0024 "What slice 8
// checks"). These tests run only on a GitHub-hosted runner, by the lines of
// .github/workflows/slow.yml's job destructive. Without RESTACT_DESTRUCTIVE=1 every test skips. With it, the guard
// below runs first and fails the file anywhere else. Never set it on a developer's machine: killers.py signals every
// process its uid may signal, and host.ts starts a real pool that is meant to be killed.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import type { Readable } from "node:stream";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { PARENT_ENDED } from "../src/call.ts";
import type { ProcessPool } from "../src/node/process/pool.ts";
import type { Helper } from "../src/node/process/uid.ts";
import { INSIDE, insidePath, parseStatusStream } from "../src/process/bubblewrap.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { shellArgs, spawnArgv } from "../src/process/shell.ts";
import { SETPRIV, slotArgv } from "../src/process/uid.ts";
import { COMPOSE_STALLED_MESSAGE } from "../src/scheduler.ts";
import {
  layoutOf,
  limitShell,
  loadLaunchers,
  needBwrap,
  startOf,
} from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { hostFacts, LINUX, show, sleep } from "./process-proof-helpers.ts";
import { holdersOfRange, killGroup, loadUid, needUid, until } from "./process-uid-helpers.ts";

const ON = process.env.RESTACT_DESTRUCTIVE === "1";

const CGROUP = "/sys/fs/cgroup";
const ownGroup = (): string => {
  const path = /^0::(\/.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
  assert.ok(path, "no cgroup v2 path; nothing was run");
  return CGROUP + path;
};
// "max" and an unreadable file both fail: only a number is a limit.
const limitOf = (name: string): number => {
  const text = readFileSync(`${ownGroup()}/${name}`, "utf8").trim();
  assert.match(text, /^[0-9]+$/, `${name} is ${text}; nothing was run`);
  return Number(text);
};

// Before any test, and before any process but the script: a hosted virtual machine, inside a bounded scope.
if (ON) {
  const script = fileURLToPath(new URL("../../../scripts/ci-hosted-only.sh", import.meta.url));
  const r = spawnSync("/bin/sh", [script, "ubuntu-26.04"], {
    env: { RUNNER_ENVIRONMENT: process.env.RUNNER_ENVIRONMENT ?? "" },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(r.status, 0, `ci-hosted-only refused: ${r.stderr}`);
  assert.ok(limitOf("pids.max") <= 512, "pids.max is over 512; nothing was run");
  assert.ok(limitOf("memory.max") <= 4 * 1024 ** 3, "memory.max is over 4 GiB; nothing was run");
  assert.equal(limitOf("memory.swap.max"), 0, "memory.swap.max is not 0; nothing was run");
}

const skipFor = (preset: "RESTACT_UID" | "RESTACT_BWRAP"): string | false => {
  if (process.platform !== "linux") return LINUX;
  if (!ON) return "set RESTACT_DESTRUCTIVE=1: hostile children, on a GitHub-hosted runner only";
  return process.env[preset] === "1" ? false : `set ${preset}=1: this test needs that preset`;
};
const UID = { skip: skipFor("RESTACT_UID"), timeout: 30_000 };
const BWRAP = { skip: skipFor("RESTACT_BWRAP"), timeout: 30_000 };

const PYTHON = "/usr/bin/python3";
const fixture = (name: string): string => `test/fixtures/process/destructive/${name}`;
const SECOND_NS = 1_000_000_000n;
// CLOCK_MONOTONIC, which the fixtures read too.
const deadlineIn = (ms: number): string =>
  String(process.hrtime.bigint() + BigInt(ms) * 1_000_000n);

// ---- one child under the real limit shell -----------------------------------------------------------------------------

type Child = {
  proc: ChildProcess;
  send(line: string): void;
  out(): string;
  // When the end of stdout was read, on the deadline's clock: every process that held the pipe is gone.
  closedAt(): bigint | undefined;
  // The first line of stdout with one of these starts; fails with what the child wrote.
  line(prefix: string | readonly string[], ms?: number): Promise<string>;
};

function start(argv: readonly string[], into: ChildProcess[], status?: Buffer[]): Child {
  const proc = spawn(argv[0] as string, argv.slice(1), {
    cwd: "/",
    env: { NODE_V8_COVERAGE: undefined },
    detached: true,
    stdio: status ? ["pipe", "pipe", "pipe", "ignore", "pipe"] : ["pipe", "pipe", "pipe"],
  });
  into.push(proc);
  proc.on("error", () => {});
  let out = "";
  let err = "";
  proc.stdout?.on("data", (d: Buffer) => {
    out += d.toString("latin1").slice(0, 4096 - out.length);
  });
  proc.stderr?.on("data", (d: Buffer) => {
    err += d.toString("latin1").slice(0, 4096 - err.length);
  });
  let closed: bigint | undefined;
  proc.stdout?.once("end", () => {
    closed = process.hrtime.bigint();
  });
  (proc.stdio[4] as Readable | null | undefined)?.on("data", (d: Buffer) => status?.push(d));
  proc.stdin?.on("error", () => {});
  return {
    proc,
    out: () => out,
    closedAt: () => closed,
    send: (line) => {
      proc.stdin?.write(`${line}\n`);
    },
    async line(prefix, ms = 10_000) {
      try {
        return await until(
          () =>
            out
              .split("\n")
              .slice(0, -1)
              .find((l) => [prefix].flat().some((p) => l.startsWith(p))),
          ms,
          `a line starting "${prefix}"`,
        );
      } catch (e) {
        assert.fail(`${String(e)}; stdout ${show(out)}; stderr ${show(err)}`);
      }
    },
  };
}

// ---- uid: the helper and a slot ---------------------------------------------------------------------------------------

const BASE = 300000;
const SLOTS = 4;

// The range the fixtures name, and the slots and the spare empty before anything starts.
async function needRange(): Promise<void> {
  assert.equal(needUid(), BASE, "the fixtures accept the slots of RESTACT_UID_BASE=300000 only");
  assert.ok(existsSync(PYTHON), `the fixtures need ${PYTHON}`);
  // Polled: an exiting process can show a status that does not parse, which this scan counts as a holder.
  const left = () => holdersOfRange(BASE, SLOTS + 1);
  await until(() => (left().length === 0 ? true : undefined), 1_000, "a clear range").catch((e) =>
    assert.fail(`${String(e)}; held ${show(left())}`),
  );
}

async function startOneHelper(): Promise<Helper> {
  const host = await hostFacts();
  const { startHelper } = await loadUid();
  const helper = await startHelper({
    node: host.node,
    root: host.root,
    range: { uidBase: BASE, slots: SLOTS },
    id: randomBytes(16).toString("hex"),
    setpriv: SETPRIV,
  });
  assert.ok(!("code" in helper), show(helper));
  return helper;
}

async function slotChild(
  o: { slot: number; taskLimit: number; name: string; lifeMs: number; helperPid: number },
  into: ChildProcess[],
): Promise<Child & { deadline: bigint }> {
  const host = await hostFacts();
  const uid = BASE + o.slot;
  const shell = shellArgs({
    mode: "test",
    dataBytes: CANARY_DATA,
    taskLimit: o.taskLimit,
    hostPid: host.pid,
    hostPidNamespace: host.pidNamespace,
    helperPid: o.helperPid,
    slotId: uid,
    node: host.node,
    root: host.root,
    packageFiles: host.packageFiles,
  });
  const deadline = deadlineIn(o.lifeMs);
  const command = [PYTHON, "-I", "-B", `${host.root}/${fixture(o.name)}`, "uid", "-", deadline];
  const child = start(spawnArgv(slotArgv(uid), limitShell(), shell, command), into);
  return { ...child, deadline: BigInt(deadline) };
}

// Zombies included, by the test's own scan.
const held = (slot: number) => holdersOfRange(BASE + slot, 1);
const inUse = (slot: number): Promise<unknown> =>
  until(
    () => (held(slot).some((h) => h.ids.includes(BASE + slot)) ? true : undefined),
    1_000,
    `a process of slot ${slot}`,
  );

// The helper's kill, then no process of any of the slots' uids within 1 s of the request.
async function clears(helper: Helper, slots: readonly number[]): Promise<void> {
  const at = Date.now();
  const answers = await Promise.all(slots.map((s) => helper.kill(s)));
  for (const a of answers) assert.ok(!("code" in a), show(a));
  await until(
    () => (slots.every((s) => held(s).length === 0) ? true : undefined),
    Math.max(0, at + 1_000 - Date.now()),
    `slots ${slots.join(",")} to clear; held ${show(slots.map(held))}`,
  );
}

// The fixtures end by their own deadlines; this is the end for a test that failed half way.
async function sweep(helper: Helper, children: readonly ChildProcess[]): Promise<void> {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) killGroup(c.pid);
  await helper.close();
}

// ---- bubblewrap: one sandbox ------------------------------------------------------------------------------------------

async function sandbox(
  o: { taskLimit: number; name: string; lifeMs: number },
  into: ChildProcess[],
) {
  const host = await hostFacts();
  const { launcherFor } = await loadLaunchers();
  const launcher = launcherFor(checkProcessOptions({}), host, await layoutOf());
  assert.equal(launcher.preset?.k, "bubblewrap");
  const shell = shellArgs({
    mode: "test",
    dataBytes: CANARY_DATA,
    taskLimit: o.taskLimit,
    hostPid: host.pid,
    hostPidNamespace: host.pidNamespace,
    node: launcher.node,
    root: launcher.root,
    packageFiles: host.packageFiles.map((f) => insidePath(f, host.root, INSIDE.root)),
  });
  const deadline = deadlineIn(o.lifeMs);
  const command = [
    PYTHON,
    "-I",
    "-B",
    `${INSIDE.root}/${fixture(o.name)}`,
    "bubblewrap",
    host.pidNamespace,
    deadline,
  ];
  const status: Buffer[] = [];
  const child = start(spawnArgv(launcher.prefix, limitShell(), shell, command), into, status);
  // The sandbox's init, on the host's /proc. Only a process that is pid 1 of a namespace of its own is returned.
  const init = (): number => {
    const s = parseStatusStream(Buffer.concat(status).toString("utf8"));
    assert.ok(s.k === "ok" && s.childPid !== undefined, show(s));
    assert.match(readFileSync(`/proc/${s.childPid}/status`, "utf8"), /^NSpid:.*\s1$/m);
    assert.notEqual(readlinkSync(`/proc/${s.childPid}/ns/pid`), host.pidNamespace);
    return s.childPid;
  };
  return { ...child, host, deadline, init };
}

// ---- the processes of this test's own scope ---------------------------------------------------------------------------

type Proc = { pid: number; ppid: number; state: string; ticks: number; startTime: bigint };

const procOf = (pid: number): Proc | undefined => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return {
      pid,
      state: f[0] ?? "?",
      ppid: Number(f[1]),
      ticks: Number(f[11]) + Number(f[12]),
      startTime: BigInt(f[19] ?? "0"),
    };
  } catch {
    return undefined; // ended between the listing and the read
  }
};

const processes = (): Proc[] =>
  readdirSync("/proc")
    .filter((n) => /^[1-9][0-9]*$/.test(n))
    .flatMap((n) => procOf(Number(n)) ?? []);

// Zombies and orphans included: a process keeps its cgroup when its parent goes.
function scoped(): Proc[] {
  const own = readFileSync("/proc/self/cgroup", "utf8");
  return processes().filter((p) => {
    try {
      return readFileSync(`/proc/${p.pid}/cgroup`, "utf8") === own;
    } catch {
      return false;
    }
  });
}

const idOf = (p: Proc): string => `${p.pid}:${p.startTime}`;

function descendants(root: number): Proc[] {
  const all = processes();
  const found = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of all)
      if (!found.has(p.pid) && found.has(p.ppid)) {
        found.add(p.pid);
        grew = true;
      }
  }
  return all.filter((p) => p.pid !== root && found.has(p.pid));
}

// ---- a killed host ----------------------------------------------------------------------------------------------------

async function killedHost(preset: "uid" | "bubblewrap"): Promise<void> {
  const before = new Set(scoped().map(idOf));
  const file = fileURLToPath(new URL("./fixtures/process/destructive/host.ts", import.meta.url));
  const host = spawn(process.execPath, [file, preset, deadlineIn(50_000)], {
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined },
    stdio: ["ignore", "pipe", "pipe"],
  });
  host.on("error", () => {});
  let out = "";
  let err = "";
  host.stdout.on("data", (d: Buffer) => {
    out += d.toString("latin1").slice(0, 4096 - out.length);
  });
  host.stderr.on("data", (d: Buffer) => {
    err += d.toString("latin1").slice(0, 4096 - err.length);
  });
  const said = () => `stdout ${show(out)}; stderr ${show(err)}`;
  try {
    const pid = host.pid;
    assert.ok(pid !== undefined, "host.ts did not start");
    // A verb's log line says that it runs: the pool passes it on while the verb still loops.
    const lines = () => out.split("\n").filter(Boolean).sort();
    await until(
      () => (lines().length >= 3 || host.exitCode !== null ? true : undefined),
      30_000,
      "host.ts to start its pool and both verbs to log",
    ).catch((e) => assert.fail(`${String(e)}; ${said()}`));
    assert.deepEqual(lines(), ["log 0", "log 1", "up"], said());
    const running = out;

    // Both looping verbs run: two processes of the pool gain 1 s of CPU time in 2 s. Both verbs have logged, so no
    // start is counted here.
    let busy: Proc[] = [];
    for (let i = 0; i < 5 && busy.length < 2; i++) {
      const was = new Map(descendants(pid).map((p) => [idOf(p), p.ticks]));
      await sleep(2_000);
      busy = descendants(pid).filter((p) => p.ticks - (was.get(idOf(p)) ?? p.ticks) >= 100);
    }
    assert.ok(busy.length >= 2, `no two children loop: ${show(descendants(pid))}; ${said()}`);
    const pool = descendants(pid);
    assert.equal(out, running, `a looping call ended before the kill; ${said()}`);
    assert.equal(host.exitCode, null, said());

    assert.ok(host.kill("SIGKILL"), "the kill was not sent");
    // By start time for what was seen, and by the scope for anything started since.
    const left = () => [
      ...pool.filter((p) => procOf(p.pid)?.startTime === p.startTime),
      ...scoped().filter((p) => p.pid !== pid && !before.has(idOf(p))),
    ];
    await until(
      () => (left().length === 0 ? true : undefined),
      5_000,
      "no process of the pool",
    ).catch((e) => assert.fail(`${String(e)}; left ${show(left())}`));
    await until(
      () => (host.signalCode === "SIGKILL" ? true : undefined),
      1_000,
      "the host to be reaped",
    );
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
  }
}

// ---- three minutes of load --------------------------------------------------------------------------------------------

const LOAD_MS = 180_000;
const PARENT = "function invoke(input) { return compose('v', ''); }";
const PARENT_LOOPS = "function invoke(input) { compose('v', ''); for (;;) {} }";
const CHILD = "function invoke(input) { return 'ok'; }";

const counts = (pool: ProcessPool) => {
  const all = scoped();
  return {
    descriptors: readdirSync("/proc/self/fd").length,
    zombies: all.filter((p) => p.state === "Z").length,
    processes: all.filter((p) => p.state !== "Z").length,
    executors: { ...pool.executors },
  };
};

// Two spares and two equal reads: no replacement is starting and no end is under way.
async function atRest(pool: ProcessPool, want?: ReturnType<typeof counts>) {
  let last = "";
  let seen = counts(pool);
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(500)) {
    seen = counts(pool);
    const now = show(seen);
    const { live, spare } = seen.executors;
    if (now === last && live === 2 && spare === 2 && (want === undefined || now === show(want)))
      return seen;
    last = now;
  }
  if (want === undefined) assert.fail(`the pool did not come to rest: ${show(seen)}`);
  return seen;
}

// The counter sees a descriptor and a zombie made here, so an equal count afterwards says something.
async function provesCounter(pool: ProcessPool): Promise<void> {
  const before = await atRest(pool);
  const fd = openSync("/dev/null", "r");
  try {
    assert.equal(
      counts(pool).descriptors,
      before.descriptors + 1,
      "an open descriptor is not seen",
    );
  } finally {
    closeSync(fd);
  }
  // The shell becomes a sleep, which never waits for the child it was given.
  const parent = spawn("/bin/sh", ["-c", "sleep 1 & exec sleep 10"], { stdio: "ignore" });
  parent.on("error", () => {});
  try {
    await until(
      () => (counts(pool).zombies === before.zombies + 1 ? true : undefined),
      5_000,
      "the zombie to be counted",
    );
  } finally {
    parent.kill("SIGKILL");
  }
}

// What a healthy pool does not say under this load: a deadline ends a child, the end is observed, and no slot is lost.
const FATAL_EVENTS = [
  "executor-lost",
  "protocol-breach",
  "helper-died",
  "start-failed",
  "slot-lost",
  "slot-recovered",
  "backoff-entered",
  "reach-failed",
  "all-slots-lost",
];

async function soak(preset: "uid" | "bubblewrap", t: TestContext): Promise<void> {
  const { createProcessPool } = await import("../src/node/process/pool.ts");
  const events: string[] = [];
  const reruns: string[] = [];
  const fatal = () => events.filter((k) => FATAL_EVENTS.includes(k));
  const pool = await createProcessPool({
    ...(preset === "uid" ? { launcher: "uid", uidBase: BASE } : {}),
    size: 2,
    maxProcesses: 3,
    memoryLimitBytes: 896 * 1024 ** 2,
    onEvent: (e: { kind: string; classification: string }) => {
      events.push(e.kind);
      if (e.kind === "end-rerun") reruns.push(e.classification);
    },
  });
  try {
    assert.equal(pool.containment.preset, preset);
    const bytes = new Uint8Array();
    let submitted = 0;
    const settled: number[] = [];
    const childCodes: string[] = [];
    const wrong: string[] = [];
    let composed = 0;
    let answered = 0;
    let timedOut = 0;

    const call = async (): Promise<void> => {
      const n = ++submitted;
      const timed = n % 10 === 0;
      let composes = 0;
      settled[n] = 0;
      const outcome = pool
        .invoke(timed ? PARENT_LOOPS : PARENT, bytes, {
          deadlineMs: timed ? 3_000 : 20_000,
          tree: { token: `c${n}` },
          imports: {
            compose: {
              invoke: async (_verb: string, _input: Uint8Array, o: { remainingMs: number }) => {
                composes++;
                composed++;
                const child = await pool.invoke(CHILD, bytes, {
                  deadlineMs: Math.min(o.remainingMs, 10_000),
                  tree: { token: `c${n}`, nested: true },
                });
                if (child.ok) childCodes.push("ok");
                else if (timed && child.error.code === "timeout") childCodes.push("ok-timed");
                // The two refusals a healthy pool makes are told by their messages; any other fails the test by name.
                else if (
                  child.error.code === "unavailable" &&
                  child.error.message === COMPOSE_STALLED_MESSAGE
                )
                  childCodes.push("stalled");
                // A timed parent's deadline can pass while its child is still queued.
                else if (
                  timed &&
                  child.error.code === "unavailable" &&
                  child.error.message === PARENT_ENDED
                )
                  childCodes.push("ended-timed");
                else childCodes.push(`${child.error.code}: ${child.error.message}`);
                return child.ok ? child.value : bytes;
              },
            },
          },
        })
        .then((o) => {
          settled[n] = (settled[n] ?? 0) + 1;
          return o.ok ? "ok" : o.error.code;
        });
      let timer: NodeJS.Timeout | undefined;
      const code = await Promise.race([
        outcome,
        new Promise<string>((r) => {
          timer = setTimeout(() => r("never settled"), 30_000);
        }),
      ]);
      clearTimeout(timer);
      if (code !== (timed ? "timeout" : "ok") || composes > 1 || (!timed && composes !== 1))
        wrong.push(`call ${n}: ${code}, composed ${composes} times`);
      else if (!timed) answered++;
      // A call that reached its deadline before its verb composed does not count: its verb may never have run.
      else if (composes === 1) timedOut++;
    };

    // One call of each kind first: what the pool opens once is open before the count.
    await call();
    while (submitted % 10 !== 0) await call();
    await provesCounter(pool);
    const before = await atRest(pool);

    const start = performance.now();
    await Promise.all(
      [1, 2, 3].map(async () => {
        while (performance.now() - start < LOAD_MS && wrong.length < 5) await call();
      }),
    );
    t.diagnostic(`end-rerun events: ${reruns.length} ${show([...new Set(reruns)])}`);
    // Before the calls' own results: an event names the cause of a wrong one.
    assert.deepEqual(fatal(), []);
    assert.deepEqual(wrong, []);
    assert.ok(performance.now() - start >= LOAD_MS, "the load ran its whole time");
    // A nested call can outlive the parent its deadline ended.
    await until(
      () => (childCodes.length === composed ? true : undefined),
      15_000,
      `${composed} composed calls to settle; settled ${childCodes.length}`,
    );
    const after = await atRest(pool, before);
    assert.deepEqual(after, before, "the counts did not return to where they began");
    assert.deepEqual(
      settled.slice(1).filter((n) => n !== 1),
      [],
      "a call did not settle",
    );

    // The load took place: calls answered, children composed, deadlines ran out.
    const ok = childCodes.filter((c) => c === "ok").length;
    t.diagnostic(`load: ${show({ answered, ok, timedOut })}`);
    assert.ok(answered >= 50 && ok >= 30 && timedOut >= 5, show({ answered, ok, timedOut }));
    // With three callers on three processes the pool may refuse a child to free its parent, and says so.
    const other = childCodes.filter((c) => !["ok", "ok-timed", "ended-timed"].includes(c));
    assert.deepEqual(
      other.filter((c) => c !== "stalled"),
      [],
    );
    assert.ok(other.length === 0 || events.includes("compose-stalled"), show(other.length));
  } finally {
    await pool.close();
  }
  // Events from after the load, the close's among them.
  assert.deepEqual(fatal(), [], "after the close");
}

// ---- the tests --------------------------------------------------------------------------------------------------------

test(
  "8.X01 bubblewrap: a tracer of pid 1 at scope 0 keeps at most the init and itself, until its own end",
  BWRAP,
  async (t) => {
    needBwrap();
    const scope = readFileSync("/proc/sys/kernel/yama/ptrace_scope", "utf8").trim();
    t.diagnostic(`kernel.yama.ptrace_scope: ${scope}`);
    // Line D1 sets 0. Under another value the attach is refused, and there is nothing to measure.
    assert.equal(scope, "0", "kernel.yama.ptrace_scope is not 0");
    assert.ok(existsSync(PYTHON), `the fixtures need ${PYTHON}`);
    const children: ChildProcess[] = [];
    try {
      const child = await sandbox(
        { taskLimit: 32, name: "trace-init.py", lifeMs: 10_000 },
        children,
      );
      const { deadline } = child;
      assert.equal(
        await child.line("control "),
        "control allowed",
        "the program cannot trace at all",
      );
      const attach = await child.line(["init ", "control stuck"]);
      assert.notEqual(attach, "control stuck", "control stuck");
      t.diagnostic(`attach to pid 1: ${attach.slice("init ".length)}`);

      const init = child.init();
      const namespace = readlinkSync(`/proc/${init}/ns/pid`);
      const inside = () =>
        readdirSync("/proc")
          .filter((n) => /^[1-9][0-9]*$/.test(n))
          .map(Number)
          .filter((pid) => {
            try {
              return readlinkSync(`/proc/${pid}/ns/pid`) === namespace;
            } catch {
              return false;
            }
          });
      // A zombie has no namespace link, so each member is also followed by its start time.
      const members = inside().map((pid) => ({ pid, startTime: startOf(pid) }));
      // The init and the tracer: the fixture's control child is reaped before it attaches.
      assert.equal(members.length, 2, show(members.map((m) => m.pid)));
      // A refused attach would leave nothing to measure.
      assert.equal(attach, "init allowed", "the attach to pid 1 was refused at scope 0");
      const tracer = Number(
        /^TracerPid:\s*([0-9]+)$/m.exec(readFileSync(`/proc/${init}/status`, "utf8"))?.[1],
      );
      assert.ok(
        tracer !== init && members.some((m) => m.pid === tracer),
        `the init's tracer is ${tracer}`,
      );
      assert.ok(members.some((m) => m.pid === init));
      const alive = () => members.filter((m) => startOf(m.pid) === m.startTime);
      // A pid that is gone before its start time is read is not a new member.
      const strangers = () =>
        inside().filter((pid) => {
          const startTime = startOf(pid);
          return (
            startTime !== undefined &&
            !members.some((m) => m.pid === pid && m.startTime === startTime)
          );
        });
      const empty = () => inside().length === 0 && alive().length === 0;

      // An init that exited by itself would make the kill below prove nothing.
      assert.equal(children[0]?.exitCode, null);
      const killed = Date.now();
      process.kill(init, "SIGKILL");
      // The whole second is watched, unless nothing is left: "only these two" holds at once, so it cannot end the wait.
      while (!empty() && Date.now() - killed < 1_000) {
        assert.deepEqual(strangers(), [], "a new member after the kill");
        await sleep(20);
      }
      assert.deepEqual(strangers(), [], "a new member after the kill");
      t.diagnostic(
        empty()
          ? "after the kill: the namespace is empty"
          : `after the kill: the init and the tracer are left: ${show(alive().map((m) => m.pid))}`,
      );

      // The tracer ends itself at the deadline, and nothing may outlast it.
      const left = Number((BigInt(deadline) - process.hrtime.bigint()) / 1_000_000n);
      await sleep(Math.max(0, left));
      const outer = children[0] as ChildProcess;
      await until(
        () =>
          empty() && (outer.exitCode !== null || outer.signalCode !== null) ? true : undefined,
        1_000,
        "the namespace to be empty and the outer process gone, after the tracer's end",
      );
    } finally {
      for (const c of children) if (c.exitCode === null && c.signalCode === null) killGroup(c.pid);
    }
  },
);

test("8.X02 uid: zombies count against taskLimit", UID, async () => {
  await needRange();
  const helper = await startOneHelper();
  const children: ChildProcess[] = [];
  try {
    for (const taskLimit of [32, 64]) {
      const o = { slot: 0, taskLimit, name: "zombies.py", lifeMs: 10_000, helperPid: helper.pid };
      const child = await slotChild(o, children);
      const said = await child.line("forks ");
      const [, forks, last] = said.split(" ");
      const n = Number(forks);
      // A fork returns before its child has exited.
      const zombies = () => held(0).filter((h) => h.state === "Z");
      await until(
        () => (zombies().length === n ? true : undefined),
        1_000,
        `${n} zombies after "${said}"; held ${show(held(0))}`,
      );
      if (taskLimit === 32) {
        assert.equal(last, "EAGAIN", said);
        // The fixture itself is one of the 32.
        assert.ok(n >= 1 && n + 1 <= 32, said);
      } else {
        assert.equal(said, "forks 40 ok");
      }
      await clears(helper, [0]);
    }
  } finally {
    await sweep(helper, children);
  }
});

test("8.X02 bubblewrap: zombies count against taskLimit", BWRAP, async () => {
  needBwrap();
  assert.ok(existsSync(PYTHON), `the fixtures need ${PYTHON}`);
  const children: ChildProcess[] = [];
  try {
    for (const taskLimit of [32, 64]) {
      const child = await sandbox({ taskLimit, name: "zombies.py", lifeMs: 10_000 }, children);
      const said = await child.line("forks ");
      const [, forks, last] = said.split(" ");
      const n = Number(forks);
      // A zombie has no namespace link, so the zombies are found as the children of the init's one child.
      const init = child.init();
      const [program, ...others] = processes().filter((p) => p.ppid === init);
      assert.ok(program !== undefined && others.length === 0, `one program under the init ${init}`);
      const zombies = () => processes().filter((p) => p.ppid === program.pid && p.state === "Z");
      await until(
        () => (zombies().length === n ? true : undefined),
        1_000,
        `${n} zombies after "${said}"; found ${show(zombies())}`,
      );
      if (taskLimit === 32) {
        assert.equal(last, "EAGAIN", said);
        // The fixture itself is one of the 32.
        assert.ok(n >= 1 && n + 1 <= 32, said);
      } else {
        assert.equal(said, "forks 40 ok");
      }
      child.proc.stdin?.end();
      await until(
        () => (child.proc.exitCode === 0 ? true : undefined),
        2_000,
        "the sandbox to end",
      );
    }
  } finally {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) killGroup(c.pid);
  }
});

test(
  "8.X03 uid: the helper's kill ends a fork chain, in one slot and then in four",
  UID,
  async () => {
    await needRange();
    const helper = await startOneHelper();
    const children: ChildProcess[] = [];
    try {
      for (const slots of [[0], [0, 1, 2, 3]]) {
        const chains = await Promise.all(
          slots.map((slot) =>
            slotChild(
              { slot, taskLimit: 32, name: "chain.py", lifeMs: 3_000, helperPid: helper.pid },
              children,
            ),
          ),
        );
        await Promise.all(chains.map((c) => c.line("up")));
        await Promise.all(slots.map(inUse));
        // A scan can miss a running chain, so it is made while each chain waits. From "go" the verdict is the pipe: every
        // member holds stdout.
        for (const c of chains) c.send("go");
        // A timer, so that an exit and an end of the pipe that have already happened are read before the checks.
        await sleep(100);
        const killAt = process.hrtime.bigint();
        for (const c of chains) {
          // The first process is gone and the pipe is still held, so a successor lives.
          assert.equal(
            c.proc.exitCode,
            0,
            `the first process did not fork and exit: ${show(c.out())}`,
          );
          assert.doesNotMatch(c.out(), /^end /m, "the chain ended by itself before the kill");
          assert.equal(c.closedAt(), undefined, `no chain before the kill: ${show(c.out())}`);
          // Or its own deadline could close the pipe inside the second the kill is given.
          assert.ok(c.deadline - killAt > SECOND_NS, "the kill came too near the chain's deadline");
        }
        await clears(helper, slots);
        await until(
          () => (chains.every((c) => c.closedAt() !== undefined) ? true : undefined),
          1_000,
          "every chain's stdout to close after the kill",
        );
        for (const c of chains) {
          assert.doesNotMatch(c.out(), /^end /m, "the chain ended by itself, not by the kill");
          const after = (c.closedAt() as bigint) - killAt;
          assert.ok(after <= SECOND_NS, `the pipe closed ${after} ns after the kill`);
        }
      }
    } finally {
      await sweep(helper, children);
    }
  },
);

// 8.X04's body, which 8.X08 runs under a pid limit: every slot forks, then every slot's children start to kill.
async function killers(
  helper: Helper,
  slots: readonly number[],
  children: ChildProcess[],
): Promise<string[]> {
  const parents = await Promise.all(
    slots.map((slot) =>
      slotChild(
        { slot, taskLimit: 32, name: "killers.py", lifeMs: 10_000, helperPid: helper.pid },
        children,
      ),
    ),
  );
  await Promise.all(parents.map((p) => p.line("up")));
  for (const p of parents) p.send("fork");
  const said = await Promise.all(parents.map((p) => p.line("forks ")));
  const forks = said.map((s) => Number(s.split(" ")[1]));
  for (const [i, slot] of slots.entries()) {
    const n = forks[i] as number;
    assert.ok(n <= 31, said[i]);
    // Polled, for a status that does not parse.
    await until(
      () => (held(slot).length === n + 1 ? true : undefined),
      1_000,
      `${n + 1} processes of slot ${slot} before the go`,
    ).catch((e) => assert.fail(`${String(e)}; held ${show(held(slot))}`));
  }
  // Under a pid limit a slot may get no fork, but with none anywhere nothing would be signalled.
  assert.ok(
    forks.some((n) => n >= 1),
    `no slot forked: ${show(said)}`,
  );
  for (const p of parents) p.send("go");
  // The kills go on for 3 s. Before the helper is asked, each slot that forked shows that they are sent: a child's
  // kill(-1) ended the parent, which nothing else does before its deadline, and spared its caller.
  await Promise.all(
    slots.map(async (slot, i) => {
      if (forks[i] === 0) return inUse(slot);
      const parent = parents[i] as Child;
      await until(
        () => (parent.proc.signalCode === "SIGKILL" ? true : undefined),
        1_000,
        `the parent of slot ${slot} to end by SIGKILL`,
      );
      return until(
        () =>
          held(slot).some((h) => h.ids.includes(BASE + slot) && !/^[XZ]/.test(h.state))
            ? true
            : undefined,
        1_000,
        `a live process of slot ${slot}`,
      );
    }),
  );
  await clears(helper, slots);
  // The children signalled everything their uid reaches: the helper is the same process and still answers.
  assert.equal(startOf(helper.pid), helper.startTime, "the helper is gone");
  const again = await helper.kill(0);
  assert.ok(!("code" in again), show(again));
  return said;
}

test(
  "8.X04 uid: children that signal their uid do not stop the helper, in one slot and then in four",
  UID,
  async () => {
    await needRange();
    const helper = await startOneHelper();
    const children: ChildProcess[] = [];
    try {
      for (const slots of [[0], [0, 1, 2, 3]]) {
        const said = await killers(helper, slots, children);
        for (const s of said)
          assert.match(s, /^forks [1-9][0-9]* EAGAIN$/, "a fork was to fail at taskLimit");
      }
    } finally {
      await sweep(helper, children);
    }
  },
);

// The count of refused starts at this scope's pid limit.
const refusedStarts = (): number => {
  const n = /^max ([0-9]+)$/m.exec(readFileSync(`${ownGroup()}/pids.events`, "utf8"))?.[1];
  assert.ok(n !== undefined, "pids.events has a max line");
  return Number(n);
};

// Line D4's scope: the two tests below are sized to fill it.
function needSmallScope(): void {
  assert.ok(limitOf("pids.max") <= 96, "this test runs in a scope of at most 96 tasks");
}

const IDLE_MAX = 96;

// Idle sleeps until the scope refuses one. Each ends by itself after 20 s, whatever happens to the test.
async function fill(into: ChildProcess[]): Promise<void> {
  while (into.length < IDLE_MAX) {
    let child: ChildProcess;
    try {
      child = spawn("/bin/sleep", ["20"], { stdio: "ignore" });
    } catch {
      return;
    }
    child.on("error", () => {});
    if (child.pid === undefined) return;
    into.push(child);
  }
}

test("8.X05 uid: at the scope's task limit a dead helper blocks the pool until tasks are free", {
  ...UID,
  timeout: 40_000,
}, async () => {
  await needRange();
  needSmallScope();
  const host = await hostFacts();
  const { startRuntimeHelper } = await import("../src/node/process/helperRuntime.ts");
  const { uidRuntime } = await import("../src/node/process/uidRun.ts");
  const events: string[] = [];
  const helper = await startRuntimeHelper({
    node: host.node,
    root: host.root,
    range: { uidBase: BASE, slots: SLOTS },
    id: randomBytes(16).toString("hex"),
    setpriv: SETPRIV,
    emit: (e) => events.push(e.kind),
  });
  const rt = uidRuntime({ range: { uidBase: BASE, slots: SLOTS }, helper });
  const sleeps: ChildProcess[] = [];
  try {
    const h = helper.current();
    assert.ok(h !== undefined, "the helper is up");
    const before = refusedStarts();
    await fill(sleeps);
    assert.ok(refusedStarts() > before, `${sleeps.length} sleeps did not fill the scope`);
    assert.equal(startOf(h.pid), h.startTime, "the pid is still the helper that was started");
    process.kill(-h.pid, "SIGKILL");
    await until(() => (events.includes("helper-died") ? true : undefined), 2_000, "helper-died");
    // The helper's own tasks are free now, and are taken before its restart is due, 1 s on.
    await fill(sleeps);
    const full = refusedStarts();
    assert.match(rt.blocked?.()?.message ?? "", /helper is down/);
    await until(() => (refusedStarts() > full ? true : undefined), 3_000, "a refused restart");
    assert.equal(helper.current(), undefined);
    assert.match(rt.blocked?.()?.message ?? "", /helper is down/);
    assert.ok(!events.includes("helper-restarted"), show(events));

    for (const s of sleeps) s.kill("SIGKILL");
    await until(
      () => (helper.blocked() === undefined ? true : undefined),
      5_000,
      "the helper to be back",
    );
    assert.equal(events.filter((k) => k === "helper-restarted").length, 1, show(events));
  } finally {
    for (const s of sleeps) s.kill("SIGKILL");
    await helper.close();
  }
});

test(
  "8.X08 uid: the pid limit stops the forks of four slots before taskLimit does",
  UID,
  async () => {
    await needRange();
    needSmallScope();
    const helper = await startOneHelper();
    const children: ChildProcess[] = [];
    try {
      const before = refusedStarts();
      await killers(helper, [0, 1, 2, 3], children);
      assert.ok(refusedStarts() > before, "the pid limit refused no start");
    } finally {
      await sweep(helper, children);
    }
  },
);

const HOST = { timeout: 60_000 };
const SOAK = { timeout: 280_000 };

test("8.X06 bubblewrap: a killed host leaves no process of its pool", {
  ...BWRAP,
  ...HOST,
}, async () => {
  needBwrap();
  await killedHost("bubblewrap");
});

test("8.X06 uid: a killed host leaves no process of its pool", { ...UID, ...HOST }, async () => {
  await needRange();
  await killedHost("uid");
});

test("8.X07 bubblewrap: three minutes of load leave the counts where they began", {
  ...BWRAP,
  ...SOAK,
}, async (t) => {
  needBwrap();
  await soak("bubblewrap", t);
});

test("8.X07 uid: three minutes of load leave the counts where they began", {
  ...UID,
  ...SOAK,
}, async (t) => {
  await needRange();
  await soak("uid", t);
});

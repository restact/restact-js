// Slice 8 Task 5a: hostile children against both presets (ADR 0024 "What slice 8 checks"). These tests run only on a
// GitHub-hosted runner, by the lines of .github/workflows/slow.yml's job destructive. Without RESTACT_DESTRUCTIVE=1
// every test skips. With it, the guard below runs first and fails the file anywhere else. Never set it on a developer's
// machine: killers.py signals every process its uid may signal.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import type { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Helper } from "../src/node/process/uid.ts";
import { INSIDE, insidePath, parseStatusStream } from "../src/process/bubblewrap.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { shellArgs, spawnArgv } from "../src/process/shell.ts";
import { SETPRIV, slotArgv } from "../src/process/uid.ts";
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
// CLOCK_MONOTONIC, which the fixtures read too.
const deadlineIn = (ms: number): string =>
  String(process.hrtime.bigint() + BigInt(ms) * 1_000_000n);

// ---- one child under the real limit shell -----------------------------------------------------------------------------

type Child = {
  proc: ChildProcess;
  send(line: string): void;
  // The first line of stdout with this start; fails with what the child wrote.
  line(prefix: string, ms?: number): Promise<string>;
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
  (proc.stdio[4] as Readable | null | undefined)?.on("data", (d: Buffer) => status?.push(d));
  proc.stdin?.on("error", () => {});
  return {
    proc,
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
              .find((l) => l.startsWith(prefix)),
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
function needRange(): void {
  assert.equal(needUid(), BASE, "the fixtures accept the slots of RESTACT_UID_BASE=300000 only");
  assert.ok(existsSync(PYTHON), `the fixtures need ${PYTHON}`);
  assert.deepEqual(holdersOfRange(BASE, SLOTS + 1), [], "the range is not clear");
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
): Promise<Child> {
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
  const command = [
    PYTHON,
    "-I",
    "-B",
    `${host.root}/${fixture(o.name)}`,
    "uid",
    "-",
    deadlineIn(o.lifeMs),
  ];
  return start(spawnArgv(slotArgv(uid), limitShell(), shell, command), into);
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

// ---- the tests --------------------------------------------------------------------------------------------------------

test(
  "8.X01 bubblewrap: a child that traces pid 1 does not outlive the init's kill",
  BWRAP,
  async (t) => {
    needBwrap();
    assert.ok(existsSync(PYTHON), `the fixtures need ${PYTHON}`);
    const host = await hostFacts();
    const { launcherFor } = await loadLaunchers();
    const launcher = launcherFor(checkProcessOptions({}), host, await layoutOf());
    assert.equal(launcher.preset?.k, "bubblewrap");
    const shell = shellArgs({
      mode: "test",
      dataBytes: CANARY_DATA,
      taskLimit: 32,
      hostPid: host.pid,
      hostPidNamespace: host.pidNamespace,
      node: launcher.node,
      root: launcher.root,
      packageFiles: host.packageFiles.map((f) => insidePath(f, host.root, INSIDE.root)),
    });
    const command = [
      PYTHON,
      "-I",
      "-B",
      `${INSIDE.root}/${fixture("trace-init.py")}`,
      "bubblewrap",
      host.pidNamespace,
      deadlineIn(10_000),
    ];
    const children: ChildProcess[] = [];
    const status: Buffer[] = [];
    try {
      const child = start(
        spawnArgv(launcher.prefix, limitShell(), shell, command),
        children,
        status,
      );
      assert.equal(
        await child.line("control "),
        "control allowed",
        "the program cannot trace at all",
      );
      const attach = await child.line("init ");
      t.diagnostic(`attach to pid 1: ${attach.slice("init ".length)}`);

      const s = parseStatusStream(Buffer.concat(status).toString("utf8"));
      assert.ok(s.k === "ok" && s.childPid !== undefined, show(s));
      const init = s.childPid;
      // Only a process that is pid 1 of a namespace of its own is signalled.
      assert.match(readFileSync(`/proc/${init}/status`, "utf8"), /^NSpid:.*\s1$/m);
      const namespace = readlinkSync(`/proc/${init}/ns/pid`);
      assert.notEqual(namespace, host.pidNamespace);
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
      assert.ok(members.length >= 2, `the init and the tracer: ${show(members.map((m) => m.pid))}`);

      // An init that exited by itself would make the kill below prove nothing.
      assert.equal(children[0]?.exitCode, null);
      process.kill(init, "SIGKILL");
      if (attach !== "init allowed") {
        t.diagnostic(
          "the attach was refused: nothing here says whether a tracer can keep a survivor",
        );
        return;
      }
      await until(
        () =>
          inside().length === 0 && members.every((m) => startOf(m.pid) !== m.startTime)
            ? true
            : undefined,
        1_000,
        "the namespace to be empty",
      );
    } finally {
      for (const c of children) if (c.exitCode === null && c.signalCode === null) killGroup(c.pid);
    }
  },
);

test("8.X02 uid: zombies count against taskLimit", UID, async () => {
  needRange();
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

test(
  "8.X03 uid: the helper's kill ends a fork chain, in one slot and then in four",
  UID,
  async () => {
    needRange();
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
        for (const slot of slots) await inUse(slot);
        await clears(helper, slots);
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
  for (const [i, slot] of slots.entries()) {
    const forks = Number(said[i]?.split(" ")[1]);
    assert.ok(forks <= 31, said[i]);
    assert.equal(held(slot).length, forks + 1, `slot ${slot} before the go: ${show(held(slot))}`);
  }
  for (const p of parents) p.send("go");
  // Time for the kills to start; they go on for 3 s.
  await sleep(200);
  for (const slot of slots) await inUse(slot);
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
    needRange();
    const helper = await startOneHelper();
    const children: ChildProcess[] = [];
    try {
      for (const slots of [[0], [0, 1, 2, 3]]) {
        const said = await killers(helper, slots, children);
        for (const s of said) assert.match(s, / EAGAIN$/, "a fork was to fail at taskLimit");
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
  needRange();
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
    needRange();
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

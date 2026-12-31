// An operator's launcher on real engines (ADR 0024 slice 6d, task 6): rootless podman (line O1), and a root systemd
// service, an added capability and a user scope (line O2). The tests run on a GitHub-hosted runner only, under those
// approved lines: without RESTACT_OPERATOR every one skips and this file starts nothing. Each ends what it started by the
// ids of its own children, and prints what is needed to diagnose a failure from the log alone.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PendingEvent } from "../src/events.ts";
import { readFloorHost } from "../src/node/process/operator.ts";
import { type ProcessPool, startPool } from "../src/node/process/pool.ts";
import { ProcessPoolRefusedError, type Refusal } from "../src/process/refusals.ts";
import { bytes, text, verb } from "./invoke-helpers.ts";
import {
  containers,
  MIN_MEMORY,
  ownContainers,
  recorded,
  removeOwnContainers,
  run,
} from "./process-operator-helpers.ts";
import {
  addedLauncher,
  type Launch,
  podmanLauncher,
  scopeLauncher,
  serviceLauncher,
} from "./process-operator-launchers.ts";
import { holders, show, sleep } from "./process-proof-helpers.ts";

const WHICH = process.env.RESTACT_OPERATOR;
const ON = WHICH === "podman" || WHICH === "systemd";

const ownGroup = (): string => {
  const path = /^0::(\/.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
  assert.ok(path, "no cgroup v2 path; nothing was run");
  return `/sys/fs/cgroup${path}`;
};
// "max" and an unreadable file both fail: only a number is a limit.
const limitOf = (name: string): number => {
  const figure = readFileSync(`${ownGroup()}/${name}`, "utf8").trim();
  assert.match(figure, /^[0-9]+$/, `${name} is ${figure}; nothing was run`);
  return Number(figure);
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

const skipFor = (want: "podman" | "systemd"): string | false =>
  WHICH === want
    ? false
    : `set RESTACT_OPERATOR=${want}: a real launcher, on a GitHub-hosted runner only`;
const PODMAN = skipFor("podman");
const SYSTEMD = skipFor("systemd");

// With the gate set, what a test needs and does not find is a failure.
function need(...paths: string[]): void {
  for (const path of paths) assert.ok(existsSync(path), `${path} is missing`);
}
function env(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} is not set`);
  return value;
}

const PACKAGE = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const podmanInput = () => ({
  image: env("RESTACT_OPERATOR_IMAGE"),
  nodeDir: dirname(dirname(process.execPath)),
  packageDir: PACKAGE,
  home: env("HOME"),
  user: env("USER"),
  runtimeDir: env("XDG_RUNTIME_DIR"),
});

// A test's own deadline, below node:test's, so that its finally still runs inside the line's seconds.
async function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: not done within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

type Extra = Record<string, unknown>;
function start(launcher: Launch, r: ReturnType<typeof recorded>, extra: Extra) {
  const events: PendingEvent[] = [];
  const pool = startPool(
    {
      trustedLauncher: true,
      memoryLimitBytes: MIN_MEMORY,
      size: 1,
      maxProcesses: 2,
      launcher,
      onEvent: (e: PendingEvent) => void events.push(e),
      ...extra,
    },
    { extraReachTargets: [] },
    r.deps,
    "plain",
  );
  return { pool, events };
}

const shut = async (pool: ProcessPool | undefined): Promise<void> => {
  if (pool) await within(20_000, pool.close(), "close()");
};
// A pool that resolves after its test gave up is closed too.
const closeLate = (p: Promise<ProcessPool>): void =>
  void p.then(
    (pool) => pool.close(),
    () => {},
  );

// The refusals of a start that has to be refused.
async function refusalsOf(
  t: TestContext,
  s: ReturnType<typeof start>,
  ms: number,
): Promise<readonly Refusal[]> {
  let pool: ProcessPool;
  try {
    pool = await within(ms, s.pool, "the start");
  } catch (e) {
    closeLate(s.pool);
    t.diagnostic(`events: ${show(s.events)}`);
    if (!(e instanceof ProcessPoolRefusedError)) throw e;
    t.diagnostic(`refusals: ${show(e.refusals)}`);
    return e.refusals;
  }
  await shut(pool);
  assert.fail(`the pool started: ${show(pool.containment)}`);
}

// ---- O1: one rootless podman container per child ------------------------------------------------------------------

const O1_OPTIONS = { size: 2, maxProcesses: 3 };

// The host pid of the Node process of one of these ids, inside its container.
function childPid(ids: readonly string[]): number | undefined {
  for (const name of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    let argv: string[];
    try {
      argv = readFileSync(`/proc/${name}/cmdline`, "latin1").split("\0");
    } catch {
      continue;
    }
    // The podman client's argv holds the id too, under another program.
    if (argv[0] !== "/opt/node/bin/node") continue;
    if (ids.some((id) => argv.includes(`--restact-id=${id}`))) return Number(name);
  }
  return undefined;
}

async function until(f: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!f()) {
    assert.ok(Date.now() < deadline, `${what} within ${ms} ms`);
    await sleep(100);
  }
}

test("6d.P01 podman: a pool runs JS and wasm in containers of the line's own scope, ends a loop and leaves none", {
  skip: PODMAN,
  timeout: 150_000,
}, async (t) => {
  need("/usr/bin/podman");
  const launcher = podmanLauncher(podmanInput());
  const r = recorded();
  const s = start(launcher, r, O1_OPTIONS);
  let pool: ProcessPool | undefined;
  try {
    await within(
      125_000,
      (async () => {
        pool = await s.pool;
        assert.ok(r.proofs.calls === 1 && r.proofs.passed, "the proof seam fired");
        t.diagnostic(`slowest end of the proof: ${r.proofs.passed.ended.slowestMs} ms`);
        assert.equal(pool.containment.preset, "operator");
        assert.equal(pool.containment.reach, "test");

        const waiting = () => r.children.filter((c) => c.writes === 0).map((c) => c.id);
        await until(() => childPid(waiting()) !== undefined, 15_000, "a waiting child");
        const cgroup = readFileSync(`/proc/${childPid(waiting())}/cgroup`, "utf8");
        assert.equal(cgroup, readFileSync("/proc/self/cgroup", "utf8"), "the child left the scope");

        const js = await pool.invoke(verb("return input"), bytes("x"), { deadlineMs: 20_000 });
        assert.ok(js.ok, show(js));
        assert.equal(text(js.value), "x");
        const component = readFileSync(new URL("./fixtures/wasm/identity.wasm", import.meta.url));
        const built = await pool.wasmVerbs.compile(component, { recompile: false });
        assert.ok(built.ok, show(built));
        const wasm = await pool.wasmVerbs.invoke(built.value.artifact, bytes("y"), {
          expectedSha256: built.value.artifactSha256,
          fuel: 1_000_000,
          memoryBytes: 16 * 1_048_576,
          deadlineMs: 20_000,
          imports: { identity: { subject: () => "bob" } },
        });
        assert.ok(wasm.ok, show(wasm));

        const before = new Set(r.children.filter((c) => c.writes > 0).map((c) => c.id));
        const serving = () => r.children.filter((c) => c.writes > 0 && !before.has(c.id));
        const pending = pool.invoke(verb("for (;;) {}"), bytes("x"), { deadlineMs: 5_000 });
        await until(() => serving().length > 0, 4_000, "a child has the loop");
        const looping = serving().map((c) => c.id);
        // Seen first under this name, so that "gone" below is about a container that was there.
        await until(() => ownContainers(launcher, looping).length > 0, 3_000, "its container");
        const out = await pending;
        assert.ok(!out.ok && out.error.code === "timeout", show(out));
        await until(() => ownContainers(launcher, looping).length === 0, 2_000, "it is gone");

        await pool.close();
        assert.deepEqual(
          containers(launcher).filter((n) => n.startsWith("restact-")),
          [],
          "containers after close()",
        );
      })(),
      "6d.P01",
    );
  } finally {
    closeLate(s.pool);
    await shut(pool).catch((e) => t.diagnostic(String(e)));
    t.diagnostic(`events: ${show(s.events)}`);
    const end = removeOwnContainers(launcher, r.ids);
    t.diagnostic(`cleanup: ${show(end)}`);
  }
  assert.deepEqual(ownContainers(launcher, r.ids), []);
});

test("6d.P02 podman: with no end, or one for another name, the proof refuses with proof-end", {
  skip: PODMAN,
  timeout: 120_000,
}, async (t) => {
  need("/usr/bin/podman");
  const good = podmanLauncher(podmanInput());
  const { end, ...without } = good;
  assert.ok(end);
  const other = { ...good, end: [...end.slice(0, -1), "restact-other-{id}"] };
  const all: string[] = [];
  for (const [name, launcher] of [
    ["no end", without],
    ["an end for another name", other],
  ] as const) {
    const r = recorded();
    try {
      const refusals = await refusalsOf(t, start(launcher, r, O1_OPTIONS), 45_000);
      assert.equal(r.proofs.calls, 1, "the proof seam fired");
      assert.ok(r.ids.length > 0, "no child was spawned");
      assert.ok(
        refusals.some((x) => x.code === "proof-end"),
        `${name}: ${show(refusals)}`,
      );
    } finally {
      all.push(...r.ids);
      t.diagnostic(`${name}: ${show(removeOwnContainers(good, r.ids))}`);
    }
  }
  assert.deepEqual(ownContainers(good, all), []);
});

test("6d.P03 podman: what an idle pool's containers do after its host is killed is recorded", {
  skip: PODMAN,
  timeout: 90_000,
}, async (t) => {
  need("/usr/bin/podman");
  const input = podmanInput();
  const launcher = podmanLauncher(input);
  const fixture = fileURLToPath(new URL("./fixtures/process/operator-host.ts", import.meta.url));
  const host = spawn(process.execPath, [fixture, JSON.stringify(input)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  host.stdout.on("data", (d) => {
    out += String(d);
  });
  host.stderr.on("data", (d) => {
    err = (err + String(d)).slice(-4_096);
  });
  const ids = () => [...out.matchAll(/^child ([0-9a-f]+)$/gm)].map((m) => m[1] as string);
  const exited = new Promise<void>((done) => host.once("close", () => done()));
  try {
    const gone = () => host.exitCode !== null || host.signalCode !== null;
    const idle = () => /^idle ([0-9a-f]+)$/m.exec(out)?.[1];
    await until(() => idle() !== undefined || gone(), 40_000, `an idle pool; stderr: ${err}`);
    assert.ok(idle() !== undefined && !gone(), `the host never got an idle pool: ${err}`);
    const waiting = `restact-${idle()}`;
    const running = ownContainers(launcher, ids(), "running");
    assert.ok(running.includes(waiting), `${waiting} was not running before the kill: ${running}`);

    const killed = Date.now();
    host.kill("SIGKILL");
    await within(5_000, exited, "the host's exit");
    let left = ownContainers(launcher, ids());
    while (left.length > 0 && Date.now() - killed < 30_000) {
      await sleep(500);
      left = ownContainers(launcher, ids());
    }
    // Either outcome passes: the guide says which it was.
    const others = left.filter((n) => n !== waiting);
    t.diagnostic(
      left.includes(waiting)
        ? `the idle container ${waiting} was left after 30 s`
        : `the idle container ${waiting} was gone within ${Date.now() - killed} ms`,
    );
    t.diagnostic(`other containers of this host left: ${others.join(" ") || "none"}`);
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
    await within(5_000, exited, "the host's exit").catch((e) => t.diagnostic(String(e)));
    t.diagnostic(`host stderr: ${err}`);
    t.diagnostic(`cleanup: ${show(removeOwnContainers(launcher, ids()))}`);
  }
  assert.deepEqual(ownContainers(launcher, ids()), []);
});

// ---- O2: systemd and setpriv --------------------------------------------------------------------------------------

const SYSTEMCTL = "/usr/bin/systemctl";
type Manager = { args: string[]; env: Record<string, string>; kind: "service" | "scope" };
const system: Manager = { args: [], env: {}, kind: "service" };
const user = (): Manager => ({
  args: ["--user"],
  env: { XDG_RUNTIME_DIR: env("XDG_RUNTIME_DIR") },
  kind: "scope",
});

// The units of these ids that systemd still has. A failed listing throws: it never reads as "none".
function ownUnits(m: Manager, ids: readonly string[]): string[] {
  const list = [SYSTEMCTL, ...m.args, "list-units", "--all", "--plain", "--no-legend", "restact-*"];
  const r = run(list, m.env);
  assert.equal(r.status, 0, `systemctl list-units: ${r.stderr}`);
  const names = new Set(ids.map((id) => `restact-${id}.${m.kind}`));
  return r.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((name) => names.has(name));
}

// systemd collects a unit, and the kernel a process, shortly after it ends: up to 2 s for that. The caller asserts on
// what is still there, before any cleanup.
async function leftAfterCollect<T>(read: () => T[]): Promise<T[]> {
  const deadline = Date.now() + 2_000;
  let left = read();
  while (left.length > 0 && Date.now() < deadline) {
    await sleep(100);
    left = read();
  }
  return left;
}

function stopOwnUnits(m: Manager, ids: readonly string[]) {
  const left = ownUnits(m, ids);
  const sudo = m.kind === "service" ? ["/usr/bin/sudo", "-n"] : [];
  const stopped =
    left.length === 0 ? undefined : run([...sudo, SYSTEMCTL, ...m.args, "stop", ...left], m.env);
  return { left, stderr: stopped?.stderr ?? "" };
}

test("6d.P04 systemd: a root service under uncontained is refused by the shell for core_pattern, then /dev/null", {
  skip: SYSTEMD,
  timeout: 70_000,
}, async (t) => {
  need("/usr/bin/sudo", "/usr/bin/systemd-run", SYSTEMCTL);
  let reads = 0;
  // The second attempt drops the first check through the proof's own reading of the host.
  const skipCorePattern = () => {
    reads++;
    const real = readFloorHost();
    assert.ok(!("code" in real), show(real));
    return { own: real.own, skips: ["core-pattern" as const] };
  };
  for (const [check, got, io] of [
    ["core-pattern", "opened", undefined],
    ["dev-null-owner", "0", { readFloorHost: skipCorePattern }],
  ] as const) {
    const r = recorded(io === undefined ? {} : { io });
    try {
      const s = start(serviceLauncher(), r, { uncontained: true });
      const [first] = await refusalsOf(t, s, 25_000);
      assert.ok(r.ids.length > 0, "no child was spawned");
      // These checks are the shell's alone: the host's own judgement names none of them.
      assert.deepEqual(
        [first?.code, show(first?.values)],
        ["launcher-floor", show({ check, got, host: "refused" })],
      );
      assert.deepEqual(await leftAfterCollect(() => ownUnits(system, r.ids)), [], "units left");
    } finally {
      t.diagnostic(`${check}: ${show(stopOwnUnits(system, r.ids))}`);
    }
  }
  assert.ok(reads >= 1, "the host was not read through the seam");
});

test("6d.P05 setpriv: an added capability under uncontained is launcher-floor with check cap-prm", {
  skip: SYSTEMD,
  timeout: 40_000,
}, async (t) => {
  need("/usr/bin/sudo", "/usr/bin/setpriv");
  const uid = process.getuid?.() as number;
  const gid = process.getgid?.() as number;
  const launcher = addedLauncher({ uid, gid, packageDir: PACKAGE });
  const r = recorded();
  const left = () => r.ids.filter((id) => holders(id).length > 0);
  try {
    const s = start(launcher, r, { uncontained: true });
    const [first] = await refusalsOf(t, s, 25_000);
    assert.ok(r.ids.length > 0, "no child was spawned");
    assert.equal(first?.code, "launcher-floor", show(first));
    assert.equal((first.values as { check?: unknown }).check, "cap-prm", show(first));
    assert.deepEqual(await leftAfterCollect(left), [], "processes left with a child's id");
  } finally {
    for (const id of left()) {
      t.diagnostic(`left ${id}: ${holders(id).join(" ")}`);
      const end = launcher.end?.map((w) => w.replaceAll("{id}", id)) as string[];
      t.diagnostic(show(run(end)));
    }
  }
});

test("6d.P06 systemd: a user scope under uncontained starts under the floor and runs a verb", {
  skip: SYSTEMD,
  timeout: 100_000,
}, async (t) => {
  need("/usr/bin/systemd-run", SYSTEMCTL);
  const manager = user();
  const r = recorded();
  const s = start(scopeLauncher({ runtimeDir: env("XDG_RUNTIME_DIR") }), r, { uncontained: true });
  let pool: ProcessPool | undefined;
  try {
    await within(
      75_000,
      (async () => {
        pool = await s.pool;
        assert.equal(r.proofs.calls, 1, "the proof seam fired");
        t.diagnostic(`slowest end of the proof: ${r.proofs.passed?.ended.slowestMs} ms`);
        assert.equal(pool.containment.preset, "operator");
        assert.equal(pool.containment.reach, "floor");
        const out = await pool.invoke(verb("return input"), bytes("x"), { deadlineMs: 20_000 });
        assert.ok(out.ok, show(out));
        // Without a scope seen here, an empty listing after close() would say nothing.
        const children = () => r.children.map((c) => c.id);
        await until(
          () => ownUnits(manager, children()).length > 0,
          5_000,
          "a child's scope listed",
        );
        await pool.close();
        const left = await leftAfterCollect(() => ownUnits(manager, r.ids));
        assert.deepEqual(left, [], "scopes left after close()");
      })(),
      "6d.P06",
    );
  } finally {
    closeLate(s.pool);
    await shut(pool).catch((e) => t.diagnostic(String(e)));
    t.diagnostic(`events: ${show(s.events)}`);
    t.diagnostic(`cleanup: ${show(stopOwnUnits(manager, r.ids))}`);
  }
});

test("6d.P07 systemd: a user scope without uncontained is refused by the reach test", {
  skip: SYSTEMD,
  timeout: 40_000,
}, async (t) => {
  need("/usr/bin/systemd-run", SYSTEMCTL);
  const manager = user();
  const r = recorded();
  try {
    const s = start(scopeLauncher({ runtimeDir: env("XDG_RUNTIME_DIR") }), r, {});
    const [first] = await refusalsOf(t, s, 25_000);
    assert.ok(r.ids.length > 0, "no child was spawned");
    assert.match(String(first?.code), /^reach-/, show(first));
    assert.deepEqual(await leftAfterCollect(() => ownUnits(manager, r.ids)), [], "scopes left");
  } finally {
    t.diagnostic(`cleanup: ${show(stopOwnUnits(manager, r.ids))}`);
  }
});

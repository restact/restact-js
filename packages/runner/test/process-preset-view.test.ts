// What a verb sees in each preset (ADR 0024 slice 8, tasks 2 and 3; the Test matrix's first bubblewrap row and its uid
// row's /tmp, /dev/shm and IPC). test/fixtures/process/view.mjs is the command that looks, run under the preset's real argv
// behind the limit shell, as 6b.C08 runs reporter.sh.
//
// Gates: 8.W the real bubblewrap (RESTACT_BWRAP=1); 8.L a real pool (RESTACT_PROOF_LIVE=1 too); 8.K the uid preset
// (RESTACT_UID=1 and RESTACT_UID_BASE, in a container or a CI job only).
//
// Bounds: the W and K01 runs start one sandbox or slot at a time, but 8.K01's slot 0 stays while slot 1 looks; the
// pools have one child; every connect has a 1 s limit; every listener binds port 0 (the abstract one a random name) and
// is closed in finally.
//
// Scope line for the 8.W tests on a development machine, from packages/runner:
//   RESTACT_BWRAP=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemorySwapMax=0 -p MemoryMax=2G -p RuntimeMaxSec=180 timeout -k 10 120 pnpm exec node --test --test-name-pattern='^8\.W' test/process-preset-view.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { connect, createServer, type NetConnectOpts, type Server } from "node:net";
import { networkInterfaces } from "node:os";
import { test } from "node:test";
import { startHelper } from "../src/node/process/uid.ts";
import { INSIDE, insidePath } from "../src/process/bubblewrap.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { type ShellInput, shellArgs, spawnArgv } from "../src/process/shell.ts";
import { slotArgv } from "../src/process/uid.ts";
import { bytes, verb } from "./invoke-helpers.ts";
import {
  layoutOf,
  limitShell,
  loadLaunchers,
  needBwrap,
  runArgv,
  WSKIP,
} from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { MIN_MEMORY } from "./process-contract-helpers.ts";
import { hostFacts, show } from "./process-proof-helpers.ts";
import { holdersOfRange, killGroup, needUid, noneOf, SLOTS, until } from "./process-uid-helpers.ts";
import { fixture } from "./wasm-contract.ts";

const LIVE =
  process.env.RESTACT_PROOF_LIVE === "1"
    ? false
    : "set RESTACT_PROOF_LIVE=1: this test starts a real pool, which runs the growing proof";
const BWRAP_LIVE =
  LIVE !== false ? LIVE : process.env.RESTACT_BWRAP === "1" ? false : "set RESTACT_BWRAP=1 as well";
const UID =
  process.env.RESTACT_UID === "1" && process.env.RESTACT_UID_BASE !== undefined
    ? false
    : "set RESTACT_UID=1 and RESTACT_UID_BASE: a uid test runs in the container only";

const VIEW = "/test/fixtures/process/view.mjs";
const unique = (): string => `restact-view-${randomBytes(8).toString("hex")}`;

// biome-ignore lint/suspicious/noExplicitAny: the fixture's JSON, whose shape each test asserts
type Seen = any;

// ---- bubblewrap ----------------------------------------------------------------------------------------------------

// One run of the fixture as the command under the real bubblewrap argv and the limit shell.
async function inSandbox(look: Record<string, unknown>, env?: NodeJS.ProcessEnv): Promise<Seen> {
  needBwrap();
  const host = await hostFacts();
  const { launcherFor } = await loadLaunchers();
  const launcher = launcherFor(checkProcessOptions({}), host, await layoutOf());
  const input: ShellInput = {
    mode: "test",
    dataBytes: CANARY_DATA,
    taskLimit: 32,
    hostPid: host.pid,
    hostPidNamespace: host.pidNamespace,
    node: launcher.node,
    root: launcher.root,
    packageFiles: host.packageFiles.map((f) => insidePath(f, host.root, INSIDE.root)),
  };
  const marker = unique();
  const argv = spawnArgv(launcher.prefix, limitShell(), shellArgs(input), [
    launcher.node,
    INSIDE.root + VIEW,
    JSON.stringify({ ...look, marker }),
  ]);
  // Under coverage Node adds NODE_V8_COVERAGE to an empty environment, and bubblewrap's init would hold it. The real
  // spawn keeps it out (spawn.ts), so this run does too. spawn() is called before runArgv's first await.
  const coverage = process.env.NODE_V8_COVERAGE;
  delete process.env.NODE_V8_COVERAGE;
  const running = runArgv(argv, { marker, ...(env && { env }) });
  if (coverage !== undefined) process.env.NODE_V8_COVERAGE = coverage;
  // No message may carry a detail of the host (8.W01): the look's argv holds its address, and pids are the host's. The
  // error of a failed spawn holds the argv.
  const r = await running.catch((e: NodeJS.ErrnoException) => {
    if (look.mode !== "look") throw e;
    return assert.fail(`bubblewrap did not start (${e.code ?? "no code"})`);
  });
  const stderr = look.mode === "look" ? "(stderr withheld, it can name the host)" : r.stderr;
  assert.ok(!r.timedOut, `timed out: ${stderr}`);
  assert.ok(r.code === 0, `the command ended ${r.code}: ${stderr}`);
  assert.ok(r.left.length === 0, `${r.left.length} processes of the sandbox outlived the run`);
  try {
    return JSON.parse(r.stdout);
  } catch {
    // A SyntaxError quotes its input.
    return assert.fail(`the command printed no JSON (${r.stdout.length} characters)`);
  }
}

type Listener = { server: Server; accepted: () => number; port: number };

async function listen(at: { host: string } | { path: string }): Promise<Listener> {
  let n = 0;
  const server = createServer((s) => {
    n += 1;
    s.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen("path" in at ? { path: at.path } : { host: at.host, port: 0 }, resolve);
  });
  const a = server.address();
  return { server, accepted: () => n, port: typeof a === "object" && a !== null ? a.port : 0 };
}

const reach = (to: NetConnectOpts): Promise<string> =>
  new Promise((resolve) => {
    const s = connect(to);
    const done = (r: string): void => {
      s.destroy();
      resolve(r);
    };
    s.setTimeout(1_000, () => done("timeout"));
    s.on("connect", () => done("connected"));
    s.on("error", (e: NodeJS.ErrnoException) => done(e.code ?? e.message));
  });

const hostAddress = (): string => {
  const found = Object.values(networkInterfaces())
    .flat()
    .find((a) => a !== undefined && !a.internal && a.family === "IPv4");
  assert.ok(found, "the host has a non-loopback IPv4 address for the sandbox to fail to reach");
  return found.address;
};

test("8.W01 bubblewrap: no network but lo, no host file trees, and no process but its own", {
  skip: WSKIP,
  timeout: 30_000,
}, async () => {
  const address = hostAddress();
  const abstractName = unique();
  const listeners: Listener[] = [];
  try {
    const loopback = await listen({ host: "127.0.0.1" });
    listeners.push(loopback);
    const abstract = await listen({ path: `\0${abstractName}` });
    listeners.push(abstract);
    // A listen error names the address.
    const outer = await listen({ host: address }).catch(() =>
      assert.fail("the host's address takes no listener"),
    );
    listeners.push(outer);
    // The controls: all three answer from outside.
    assert.equal(await reach({ host: "127.0.0.1", port: loopback.port }), "connected");
    assert.equal(await reach({ path: `\0${abstractName}` }), "connected");
    assert.equal(await reach({ host: address, port: outer.port }), "connected");
    await until(
      () => (listeners.every((l) => l.accepted() === 1) ? true : undefined),
      1_000,
      "each listener to count its control connect",
    );
    const absent = ["/home", "/etc", "/run", "/var", "/sys", "/tmp"];
    for (const p of absent) assert.ok(existsSync(p), `the host has ${p} for the sandbox to lack`);
    const present = ["/usr", "/proc", "/dev", INSIDE.root];

    const seen = await inSandbox({
      mode: "look",
      loopbackPort: loopback.port,
      abstractName,
      hostAddress: address,
      hostPort: outer.port,
      paths: [...absent, ...present],
    });

    const interfaces: string[] = seen.net.interfaces;
    assert.ok(
      interfaces.length === 1 && interfaces[0] === "lo",
      `the sandbox has ${interfaces.length} interfaces, and lo alone is allowed`,
    );
    // lo is up in the sandbox and nothing of the host's is on it.
    assert.equal(seen.net.loopback, "ECONNREFUSED", "the host's loopback listener");
    assert.equal(seen.net.abstract, "ECONNREFUSED", "the host's abstract socket");
    assert.equal(seen.net.host, "ENETUNREACH", "the host's own address");
    assert.equal(seen.net.metadata, "ENETUNREACH", "the metadata address");
    assert.deepEqual(
      listeners.map((l) => l.accepted()),
      [1, 1, 1],
      "a listener took a connection from the sandbox",
    );
    assert.deepEqual(seen.paths, {
      ...Object.fromEntries(absent.map((p) => [p, "ENOENT"])),
      ...Object.fromEntries(present.map((p) => [p, "present"])),
    });
    // /proc lists processes, not threads: the init and the command.
    const pids: number[] = seen.procPids;
    assert.ok(
      pids.length === 2 && pids.includes(1) && pids.includes(seen.pid),
      `/proc lists ${pids.length} processes, and the init and the command alone are allowed`,
    );
    // The command line says which process pid 1 is. It needs no ptrace access and environ does, so it says nothing
    // about that read: a refused one is an error code and not the empty string.
    assert.ok(/bwrap/.test(seen.initCommand), "pid 1 is not bubblewrap's init");
    assert.ok(seen.initEnviron === "", "pid 1's environment is not read as empty");
    // runArgv sets that empty environment itself, so the control: a variable given to bubblewrap shows there. The real
    // spawn's environment is 6a.C19's and 6a.C20's.
    const control = `RESTACT_VIEW_CONTROL=${unique()}`;
    const [key = "", value] = control.split("=");
    const marked = await inSandbox({ mode: "environ" }, { [key]: value });
    assert.ok(marked.environ.split("\0").includes(control), "pid 1's environment does not show");
  } finally {
    await Promise.all(listeners.map((l) => new Promise((r) => l.server.close(r))));
  }
});

test("8.W02 bubblewrap: the file system is read-only, /dev/shm included", {
  skip: WSKIP,
  timeout: 30_000,
}, async () => {
  // As root a writable bind would open, and the run would create its files in the host's own directories.
  assert.notEqual(process.getuid?.(), 0, "8.W02 does not run as root");
  const name = unique();
  const directories = ["/", "/opt", "/opt/restact", "/usr/bin"];
  try {
    const first = await inSandbox({ mode: "write", name, directories });
    // EROFS and not EACCES: the mount refuses, whatever the file's mode says.
    assert.deepEqual(first.opens, Object.fromEntries(directories.map((d) => [d, "EROFS"])));
    // A file there is memory that no limit counts.
    assert.equal(first.left, "EROFS", "a file in /dev/shm");
    assert.equal(first.shm, "ENOENT", "nothing is there in the sandbox that tried");
    assert.equal(existsSync(`/dev/shm/${name}`), false, "the host does not see it");
    const second = await inSandbox({ mode: "check", name });
    assert.equal(second.shm, "ENOENT", "the next sandbox does not see it");
  } finally {
    // Only if isolation broke: this run's own random name.
    rmSync(`/dev/shm/${name}`, { force: true });
  }
});

test("8.W04 bubblewrap: nothing can be made in /dev or /dev/shm, and the devices still work", {
  skip: WSKIP,
  timeout: 30_000,
}, async () => {
  const name = unique();
  const made = [name, ...["file", "empty", "link"].map((kind) => `${name}-${kind}`)].map(
    (n) => `/dev/shm/${n}`,
  );
  try {
    const seen = await inSandbox({ mode: "devices", name });
    assert.deepEqual(seen, {
      // A byte, an inode with no byte, and a link: each takes memory that no limit counts.
      shmFile: "EROFS",
      shmEmpty: "EROFS",
      shmLink: "EROFS",
      devFile: "EROFS",
      // The controls: a read-only /dev leaves its devices usable.
      nullWritten: 1,
      urandomRead: 8,
    });
  } finally {
    // Only if isolation broke: this run's own random names.
    for (const p of made) rmSync(p, { force: true });
  }
});

// ---- a real pool at the least task limit ----------------------------------------------------------------------------

// One JS verb, one wasm verb and its compile under taskLimit 16, the least a preset takes (#506). The component is the
// small identity fixture: a 2 MiB compile takes about 5 s at machine load 3 to 6, at 16 and at 32 tasks alike, and can
// exceed the pool's fixed 10 s in a parallel suite (#868). The job's child peaks at 6 threads for either component.
async function atSixteenTasks(options: Record<string, unknown>): Promise<void> {
  const { createProcessPool } = await import("../src/node/process/pool.ts");
  const p = await createProcessPool({
    maxProcesses: 1,
    ...options,
    taskLimit: 16,
    size: 1,
    memoryLimitBytes: MIN_MEMORY,
  });
  try {
    assert.equal(p.containment.limits.taskLimit, 16, "the pool runs at 16");
    const js = await p.invoke(verb("return input"), bytes("x"), { deadlineMs: 20_000 });
    assert.ok(js.ok, `a JS verb: ${JSON.stringify(js)}`);
    const c = await p.wasmVerbs.compile(fixture("identity"), { recompile: false });
    assert.ok(c.ok, `a compile: ${JSON.stringify(c)}`);
    const w = await p.wasmVerbs.invoke(c.value.artifact, bytes("y"), {
      expectedSha256: c.value.artifactSha256,
      fuel: 1_000_000,
      memoryBytes: 16 * 1_048_576,
      deadlineMs: 20_000,
      imports: { identity: { subject: () => "bob" } },
    });
    assert.ok(w.ok, `a wasm verb: ${JSON.stringify(w)}`);
  } finally {
    await p.close();
  }
}

test("8.L01 a bubblewrap pool at taskLimit 16 runs a JS verb, a compile and a wasm verb", {
  skip: BWRAP_LIVE,
  timeout: 240_000,
}, async () => {
  await atSixteenTasks({});
});

// ---- uid ------------------------------------------------------------------------------------------------------------

type InSlot = { seen: Seen; pid: number | undefined; exited: Promise<string> };

// The fixture as slot n, under setpriv's real slot argv and the limit shell. Resolves at its one line of output.
async function inSlot(
  n: number,
  helperPid: number,
  look: Record<string, unknown>,
): Promise<InSlot> {
  const base = needUid();
  const host = await hostFacts();
  const uid = base + n;
  const input: ShellInput = {
    mode: "test",
    dataBytes: CANARY_DATA,
    taskLimit: 32,
    hostPid: host.pid,
    hostPidNamespace: host.pidNamespace,
    helperPid,
    slotId: uid,
    node: host.node,
    root: host.root,
    packageFiles: host.packageFiles,
  };
  const [cmd, ...args] = spawnArgv(slotArgv(uid), limitShell(), shellArgs(input), [
    host.node,
    host.root + VIEW,
    JSON.stringify(look),
  ]);
  assert.ok(cmd, "an argv");
  const child = spawn(cmd, args, {
    cwd: "/",
    env: { NODE_V8_COVERAGE: undefined },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => {
    out = (out + d.toString("utf8")).slice(0, 65_536);
  });
  child.stderr.on("data", (d: Buffer) => {
    err = (err + d.toString("utf8")).slice(0, 65_536);
  });
  let end: string | undefined;
  const exited = new Promise<string>((resolve) => {
    child.on("close", (code, signal) => {
      end = String(signal ?? code);
      resolve(end);
    });
    child.on("error", (e) => {
      end = e.message;
      resolve(end);
    });
  });
  try {
    await until(
      () => (out.includes("\n") || end !== undefined ? true : undefined),
      10_000,
      `slot ${n}'s line`,
    );
    assert.ok(out.includes("\n"), `slot ${n} ended ${String(end)}: ${err}`);
  } catch (e) {
    killGroup(child.pid);
    throw e;
  }
  return { seen: JSON.parse(out), pid: child.pid, exited };
}

// A look that ends by itself.
async function lookFrom(
  n: number,
  helperPid: number,
  look: Record<string, unknown>,
): Promise<Seen> {
  const s = await inSlot(n, helperPid, look);
  try {
    assert.equal(await s.exited, "0");
    return s.seen;
  } finally {
    killGroup(s.pid);
  }
}

test("8.K01 uid: a slot reads another's empty /dev/shm file, SysV segment and the host's loopback", {
  skip: UID,
  timeout: 60_000,
}, async () => {
  const base = needUid();
  const host = await hostFacts();
  const helper = await startHelper({
    node: host.node,
    root: host.root,
    range: { uidBase: base, slots: SLOTS },
    id: randomBytes(16).toString("hex"),
    setpriv: "/usr/bin/setpriv",
  });
  assert.ok("kill" in helper, `the helper starts: ${show(helper)}`);
  const name = unique();
  let holder: InSlot | undefined;
  let passed = false;
  let loopback: Listener | undefined;
  try {
    loopback = await listen({ host: "127.0.0.1" });
    holder = await inSlot(0, helper.pid, { mode: "leave", name });
    const shmid = holder.seen.shmid as number;
    assert.ok(Number.isInteger(shmid), `ipcmk named its segment: ${JSON.stringify(holder.seen)}`);
    const peek = { mode: "peek", name, loopbackPort: loopback.port };

    assert.equal(holder.seen.left, "EFBIG", "slot 0's byte");

    // These pin limits of the preset that the guide states, not protections.
    const during = await lookFrom(1, helper.pid, peek);
    assert.equal(during.shm, "", "slot 1 reads slot 0's file, which holds no byte");
    assert.equal(during.loopback, "connected", "slot 1 reaches the host's loopback");
    assert.ok(during.segments.includes(shmid), "slot 1 lists slot 0's segment");
    await until(
      () => (loopback?.accepted() === 1 ? true : undefined),
      1_000,
      "the listener to count slot 1's connect",
    );

    assert.ok(holdersOfRange(base, 1).length > 0, "slot 0 still runs before the helper ends it");
    assert.deepEqual(await helper.kill(0), { ok: true });
    assert.equal(await holder.exited, "SIGKILL");
    await until(noneOf(base, 1), 2_000, "slot 0's uid to be free");
    const after = await lookFrom(1, helper.pid, peek);
    assert.equal(after.shm, "", "the file outlives its slot");
    assert.ok(after.segments.includes(shmid), "the segment outlives its slot");
    passed = true;
  } finally {
    killGroup(holder?.pid);
    try {
      // The owner removes both: a host that is not root cannot unlink another uid's file in /dev/shm.
      // By owner and not by id, so a segment whose id never reached the test goes too.
      const hostUid = process.getuid?.();
      const gone = await lookFrom(0, helper.pid, { mode: "remove", name, hostUid });
      assert.equal(gone.shm, "ENOENT");
      assert.equal(gone.owned, 0, "slot 0's segments are removed");
    } catch (e) {
      // As below, a failure here does not replace the test's first error.
      const why = `the cleanup failed: ${String(e)}`;
      if (passed) assert.fail(why);
      console.error(why);
    } finally {
      loopback?.server.close();
      const closed = await helper.close().catch((e: unknown) => ({ thrown: String(e) }));
      // After a failure this only logs, so that the first error stays the test's.
      if (!("ok" in closed)) {
        const why = `the helper did not close: ${JSON.stringify(closed)}`;
        if (passed) assert.fail(why);
        console.error(why);
      }
    }
  }
});

test("8.K03 uid: a slot makes an empty file in /dev/shm and cannot write a byte to it", {
  skip: UID,
  timeout: 60_000,
}, async () => {
  const host = await hostFacts();
  const name = unique();
  try {
    // No helper runs: the host's pid stands in, which a slot can no more signal.
    const seen = await lookFrom(0, host.pid, { mode: "grow", name });
    assert.deepEqual(seen, { left: "EFBIG", size: 0 });
  } finally {
    const hostUid = process.getuid?.();
    const gone = await lookFrom(0, host.pid, { mode: "remove", name, hostUid });
    assert.equal(gone.shm, "ENOENT");
  }
});

test("8.K02 a uid pool at taskLimit 16 runs a JS verb, a compile and a wasm verb", {
  skip: UID,
  timeout: 240_000,
}, async () => {
  // Two slots: the startup proof runs two growers at once, and each claims a slot (#857). A spare child may run beside
  // the job's, under a uid and a task limit of its own.
  await atSixteenTasks({ launcher: "uid", uidBase: needUid(), maxProcesses: 2 });
});

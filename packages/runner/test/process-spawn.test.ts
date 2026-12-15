// B2 tests of the process executor's spawn and its canary child (ADR 0024 sections 2, 3, 8 and 9, slice 6a, task 6a.6).
// Each test starts the real child entry through the real limit shell with no wrapper in skip mode ("uncontained",
// test code only) and talks to it over the proof channel. The numbers in the test names are the design note's
// (6a.C04 to 6a.C17). 6a.C11 and 6a.C17 are B1 and B0 and say so.
//
// Bounds, by construction:
//  - At most 3 processes alive at once in every test: the canary or the shell, and short-lived utilities (readlink and cat in
//    the shell; env and its read loop's subshell in print-env.sh; sleep in hold-pipes.sh). A test spawns exactly once and never in a loop. Tests in a file run one
//    after another.
//  - No canary grows memory: no grow probe is sent anywhere here. Each canary about 95 MiB resident under the shell's
//    RLIMIT_DATA (896 MiB on every Node: process-canary-limit.ts) and
//    --max-old-space-size=128.
//  - Every spawn has its own process group (spawnChild's detached start), a 30 s test timeout, and a finally that
//    sends SIGKILL to that group and waits for the exit. The kill goes to a negative pid only after the pid is checked
//    to be above 1. A looping canary is ended by the group kill within 1 s; RLIMIT_CPU 300 s is only the backstop.
//    An idle canary exits at end of file on stdin.
//  - Files only inside a directory the test makes with mkdtemp under the OS temp directory, removed in after().
//    No test needs root, bubblewrap, a container, a second uid or a changed sysctl. A test signals only a process it
//    spawned.
//  - The parent's inherited descriptors: the CI runner's test process can hold non-close-on-exec descriptors, and the
//    shell lists every one for the child. Each test reads the set just before its spawn and expects it.
//  - 6a.C18's canary cannot start under 384 MiB on V8 12.5 and later, a value below the option's range on purpose, and
//    dies in V8's start; the handler notes of 6a.C12 apply.
//  - 6a.C12's canary aborts on purpose (Node cannot start a thread under a task limit of 1). The shell's ulimit -c 0
//    holds; on a machine whose core_pattern pipes to systemd-coredump the handler decides, and the desktop may show a
//    crash notice.
//
// host.ts, spawn.ts and start.ts are loaded inside each test, so a missing module fails that test and not the file.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { HostFacts } from "../src/node/process/host.ts";
import type { Spawned, SpawnSpec } from "../src/node/process/spawn.ts";
import { createProofChannel, type FromCanary } from "../src/process/channel.ts";
import type { Probe, Report } from "../src/process/frames.ts";
import { encodeHello, encodeJob, PROTOCOL_VERSION } from "../src/process/frames.ts";
import { parseLimits, parseStat } from "../src/process/procfs.ts";
import type { Refusal } from "../src/process/refusals.ts";
import { parseShellReport, type ShellInput } from "../src/process/shell.ts";
import { STDERR_HEAD_BYTES, type StartOutcome } from "../src/process/start.ts";
import { CANARY_DATA, REFUSED_DATA, v8AtLeast } from "./process-canary-limit.ts";
import { expected, observed, status, type Tree } from "./process-reach-helpers.ts";

const LINUX = process.platform === "linux" ? false : "the process executor runs on Linux only";
const OPTS = { skip: LINUX, timeout: 30_000 };
const UID = process.getuid?.() ?? -1;
const HELLO_MS = 10_000;
const END_MS = 1_000;
const LAUNCHERS = "./fixtures/process/launchers/";
const launcher = (name: string): string =>
  fileURLToPath(new URL(LAUNCHERS + name, import.meta.url));
const SPEC = JSON.parse(
  readFileSync(new URL("./fixtures/process/reach-spec.json", import.meta.url), "utf8"),
) as { attempts: { id: string; kind: string }[] };
const CONTROL_IDS = new Set(SPEC.attempts.filter((a) => a.kind === "control").map((a) => a.id));

const loadHost = () => import("../src/node/process/host.ts");
const loadSpawn = () => import("../src/node/process/spawn.ts");
const classify = async (o: StartOutcome, c: Canary): Promise<readonly Refusal[]> =>
  (await import("../src/process/start.ts")).classifyStart(o, {
    shell: c.shell,
    userNamespace: c.host.userNamespace,
  });

// A refusal's value by key: the values are typed per code, and a test reads them by name.
const val = (r: Refusal | undefined, k: string): string =>
  String((r?.values as Record<string, unknown> | undefined)?.[k]);

// The decoder builds its values with a null prototype so hostile field names cannot reach Object.prototype; strict
// deep equality compares prototypes, so a test compares the plain copy.
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "restact-spawn-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

let facts: HostFacts | undefined;
async function hostFacts(): Promise<HostFacts> {
  facts ??= (await loadHost()).readHostFacts();
  return facts;
}

const O_CLOEXEC = 0o2000000;
// The descriptors above 2 that a spawned child inherits from this process: open and not close-on-exec.
function inheritedFds(): number[] {
  const out: number[] = [];
  for (const name of readdirSync("/proc/self/fd")) {
    const n = Number(name);
    if (!Number.isInteger(n) || n <= 2) continue;
    let info: string;
    try {
      info = readFileSync("/proc/self/fdinfo/" + n, "utf8");
    } catch {
      continue; // the directory listing's own descriptor is gone by now
    }
    const m = /^flags:\s*([0-7]+)$/m.exec(info);
    if (m?.[1] && (Number.parseInt(m[1], 8) & O_CLOEXEC) === 0) out.push(n);
  }
  return out.sort((a, b) => a - b);
}
const fdList = (fds: Iterable<number>): string => [...new Set(fds)].sort((a, b) => a - b).join(",");

function groupKill(pid: number | undefined): void {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

type Canary = {
  spawned: Spawned;
  spec: SpawnSpec;
  host: HostFacts;
  shell: ShellInput;
  inherited: number[];
  events: FromCanary[];
  stdout: Buffer[];
  exit: { code: number | null; signal: string | null; atMs: number } | undefined;
  channel: ReturnType<typeof createProofChannel>;
  taken: number; // the report events already handed out
};

type Begin = {
  prefix?: readonly string[];
  mode?: "skip" | "test";
  extra?: boolean;
  taskLimit?: number;
  host?: HostFacts;
  root?: string; // the root and Node the launcher passes, for a fake package tree
  data?: number; // the shell's data limit; CANARY_DATA by default
};

// Spawns one child and wires its stdout to a proof channel that is drained after every chunk.
async function begin(o: Begin = {}): Promise<Canary> {
  const host = o.host ?? (await hostFacts());
  const { spawnChild } = await loadSpawn();
  const spec: SpawnSpec = {
    launcher: { prefix: o.prefix ?? [], node: host.node, root: o.root ?? host.root },
    host,
    mode: o.mode ?? "skip",
    dataBytes: o.data ?? CANARY_DATA,
    ...(o.taskLimit === undefined ? {} : { taskLimit: o.taskLimit }),
    extraDescriptor: o.extra ?? false,
  };
  const shell: ShellInput = {
    mode: spec.mode,
    dataBytes: o.data ?? CANARY_DATA,
    ...(o.taskLimit === undefined ? {} : { taskLimit: o.taskLimit }),
    hostPid: host.pid,
    hostPidNamespace: host.pidNamespace,
    node: spec.launcher.node,
    root: spec.launcher.root,
    packageFiles: host.packageFiles,
  };
  const inherited = inheritedFds();
  const spawned = spawnChild(spec);
  const c: Canary = {
    spawned,
    spec,
    host,
    shell,
    inherited,
    events: [],
    stdout: [],
    exit: undefined,
    channel: createProofChannel({ pin: host.pin, integrity: host.integrity }),
    taken: 0,
  };
  spawned.onStdout((chunk: Uint8Array) => {
    c.stdout.push(Buffer.from(chunk));
    c.channel.push(chunk);
    for (;;) {
      const r = c.channel.next();
      if (r.k === "more") return;
      c.events.push(r);
      if (r.k === "not-started" || r.k === "breach") return;
    }
  });
  void spawned.exited.then((x: { code: number | null; signal: string | null; atMs: number }) => {
    c.exit = x;
  });
  return c;
}

// The group kill and the wait for the exit, in the test's own hands: it does not rely on the code under test.
async function reap(c: Canary | undefined): Promise<void> {
  if (!c) return;
  groupKill(c.spawned.pid);
  await Promise.race([c.spawned.exited.catch(() => undefined), sleep(5_000)]);
}

// The outcome of the start, as the note maps it: the channel's first start result, the exit, or the window.
async function startOutcome(c: Canary, ms = HELLO_MS): Promise<StartOutcome> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const e = c.events.find((x) => x.k === "ready" || x.k === "not-started" || x.k === "breach");
    if (e?.k === "ready") return { k: "ready", pid: e.pid };
    if (e?.k === "not-started") return { k: "not-started", why: e.why };
    if (e?.k === "breach") return { k: "breach", why: e.why };
    if (c.exit) {
      await sleep(25); // a last chunk and the stderr head land with the exit
      return {
        k: "exited",
        code: c.exit.code,
        signal: c.exit.signal,
        stderrHead: c.spawned.stderrHead(),
      };
    }
    await sleep(10);
  }
  return { k: "timeout", step: "hello", ms };
}

async function ready(c: Canary): Promise<void> {
  const o = await startOutcome(c);
  assert.deepEqual(
    o,
    { k: "ready", pid: c.spawned.pid },
    "the canary reaches ready as its own pid",
  );
}

// One probe and its report. Each report event is handed out once.
async function ask(c: Canary, p: Probe, ms = 10_000): Promise<Report> {
  const e = c.channel.probe(p);
  assert.ok(e.ok, "the probe encodes and is not outstanding");
  c.spawned.write(e.bytes);
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const reports = c.events.filter((x) => x.k === "report");
    if (reports.length > c.taken) {
      const r = reports[c.taken];
      c.taken += 1;
      assert.equal(r?.k, "report");
      return (r as { r: Report }).r;
    }
    const bad = c.events.find((x) => x.k === "breach" || x.k === "not-started");
    assert.equal(bad, undefined, "no breach while a probe is out");
    if (c.exit) assert.fail("the canary exited with " + JSON.stringify(c.exit));
    await sleep(10);
  }
  return assert.fail("no answer to the probe " + p.k + " within " + String(ms) + " ms");
}

async function until<T>(f: () => T | undefined, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v !== undefined) return v;
    if (Date.now() > deadline) assert.fail(what + " did not happen within " + String(ms) + " ms");
    await sleep(10);
  }
}

const cmdline = (pid: number): string[] =>
  readFileSync("/proc/" + String(pid) + "/cmdline", "utf8")
    .split("\0")
    .slice(0, -1);

// ---- 6a.C04 to 6a.C08: the canary itself -------------------------------------------------------------------------

test(
  "6a.C04 B2, 1 canary: skip mode with the extra descriptor reaches ready, and the report shows descriptor 3 closed and the limits set",
  OPTS,
  async () => {
    let c: Canary | undefined;
    try {
      c = await begin({ extra: true });
      await ready(c);
      // The descriptor was passed down, so "closed" in the report means the child closed it.
      const args = cmdline(c.spawned.pid);
      assert.equal(args.at(-1), "--restact-fds=" + fdList([...c.inherited, 3]));
      // The hello is exactly the frame the host expects: version, the spawned pid, the pin and the digest.
      assert.deepEqual(
        Buffer.concat(c.stdout),
        Buffer.from(
          encodeHello({
            version: PROTOCOL_VERSION,
            pid: c.spawned.pid,
            pin: c.host.pin,
            integrity: c.host.integrity,
          }),
        ),
      );
      const r = await ask(c, { k: "report", fds: [3] });
      assert.equal(r.k, "state");
      if (r.k !== "state") return;
      assert.deepEqual(r.env, [], "env -i leaves the child no variable");
      assert.deepEqual(plain(r.fds), [{ fd: 3, open: false }]);
      const limits = parseLimits(r.limits);
      assert.ok(limits, "the report's limits text parses: " + r.limits);
      assert.deepEqual(limits?.cpu, { soft: 300n, hard: 300n });
      assert.deepEqual(limits?.core, { soft: 0n, hard: 0n });
      assert.deepEqual(limits?.data, { soft: BigInt(CANARY_DATA), hard: BigInt(CANARY_DATA) });
    } finally {
      await reap(c);
    }
  },
);

test("6a.C05 B2, 1 canary: a ping gets a pong with 0 bytes held", OPTS, async () => {
  let c: Canary | undefined;
  try {
    c = await begin();
    await ready(c);
    assert.deepEqual(plain(await ask(c, { k: "ping" })), { k: "pong", heldBytes: 0 });
  } finally {
    await reap(c);
  }
});

function stat(pid: number): { fields: string[]; startTime: bigint; pgrp: number } | undefined {
  let text: string;
  try {
    text = readFileSync("/proc/" + String(pid) + "/stat", "utf8");
  } catch {
    return undefined;
  }
  const parsed = parseStat(text);
  if (!parsed) return undefined;
  // The fields after the comm: state, ppid, pgrp, session, ..., utime (field 14), stime, ... starttime (22).
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { fields, startTime: parsed.startTime, pgrp: parsed.pgrp };
}

test(
  "6a.C06 B2, 1 canary: a loop probe spins until killGroup, which ends it within 1 s",
  OPTS,
  async () => {
    let c: Canary | undefined;
    try {
      c = await begin();
      await ready(c);
      const pid = c.spawned.pid;
      const before = stat(pid);
      assert.ok(before, "the canary is in /proc");
      const wrote = c.channel.probe({ k: "loop" });
      assert.ok(wrote.ok);
      c.spawned.write(wrote.bytes);
      // The intercept fired: the canary's CPU time rises while it loops (utime and stime, in clock ticks).
      const cpu = (s: ReturnType<typeof stat>) => Number(s?.fields[11]) + Number(s?.fields[12]);
      await sleep(100);
      const t0 = cpu(stat(pid));
      await sleep(500);
      const t1 = cpu(stat(pid));
      assert.ok(t1 - t0 >= 5, "a looping canary uses CPU: " + String(t0) + " then " + String(t1));
      assert.equal(c.exit, undefined, "still running");

      const killedAt = Date.now();
      c.spawned.killGroup();
      const exit = await Promise.race([
        c.spawned.exited,
        sleep(END_MS + 500).then(() => undefined),
      ]);
      assert.ok(exit, "the canary exited");
      assert.ok(Date.now() - killedAt <= END_MS, "within the 1 s window");
      assert.equal(exit?.signal, "SIGKILL");
      const after = stat(pid);
      assert.ok(
        after === undefined || after.startTime !== before.startTime,
        "the pid is gone or another process's",
      );
    } finally {
      await reap(c);
    }
  },
);

test(
  "6a.C07 B2, 1 canary: closing stdin on an idle canary ends it with status 0 within 1 s",
  OPTS,
  async () => {
    let c: Canary | undefined;
    try {
      c = await begin();
      await ready(c);
      const at = Date.now();
      c.spawned.closeStdin();
      const exit = await Promise.race([
        c.spawned.exited,
        sleep(END_MS + 500).then(() => undefined),
      ]);
      assert.ok(exit, "the canary exited");
      assert.ok(Date.now() - at <= END_MS, "within the 1 s window");
      assert.deepEqual({ code: exit?.code, signal: exit?.signal }, { code: 0, signal: null });
    } finally {
      await reap(c);
    }
  },
);

test(
  "6a.C08 B2, 1 canary: a job frame first ends the child with status 1 and nothing after the hello",
  OPTS,
  async () => {
    let c: Canary | undefined;
    try {
      c = await begin();
      await ready(c);
      const job = encodeJob({ kind: "run", source: "1", http: false, log: false, ms: 1_000 });
      assert.ok(job.ok);
      c.spawned.write(job.bytes);
      const exit = await until(() => c?.exit, 5_000, "the exit");
      assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 1, signal: null });
      const hello = encodeHello({
        version: PROTOCOL_VERSION,
        pid: c.spawned.pid,
        pin: c.host.pin,
        integrity: c.host.integrity,
      });
      assert.equal(
        Buffer.concat(c.stdout).length,
        hello.length,
        "stdout holds the hello and nothing else",
      );
      assert.deepEqual(
        c.events.map((e) => e.k),
        ["ready"],
      );
    } finally {
      await reap(c);
    }
  },
);

// ---- 6a.C09, 6a.C10: a process that never becomes Node ----------------------------------------------------------

const HELLO_MISMATCH = [
  "protocol-version",
  "runner-pin",
  "integrity-digest",
  "gen-hash",
  "child-setup",
];

test(
  "6a.C09 B2, 1 process: a launcher that writes a byte before the child is not-started with a codec reason, and the start is canary-hello",
  OPTS,
  async () => {
    let c: Canary | undefined;
    try {
      c = await begin({ prefix: ["/bin/sh", launcher("stray-stdout.sh")] });
      const o = await startOutcome(c);
      assert.equal(o.k, "not-started", JSON.stringify(o));
      if (o.k !== "not-started") return;
      assert.equal(HELLO_MISMATCH.includes(o.why), false, "a codec reason: " + o.why);
      assert.equal(
        c.events.some((e) => e.k === "ready"),
        false,
        "never ready",
      );
      const rs = await classify(o, c);
      assert.deepEqual(
        rs.map((r) => r.code),
        ["canary-hello"],
      );
      assert.equal(val(rs[0], "reason"), o.why);
    } finally {
      await reap(c);
    }
  },
);

test(
  "6a.C10 B2, 1 process: a launcher that exits 7 with a stderr line is canary-start with status 7 and the line as raw",
  OPTS,
  async () => {
    const LINE = "exit-early: the launcher refused to run the child";
    let c: Canary | undefined;
    try {
      c = await begin({ prefix: ["/bin/sh", launcher("exit-early.sh")] });
      const o = await startOutcome(c);
      assert.deepEqual(o, { k: "exited", code: 7, signal: null, stderrHead: LINE });
      const rs = await classify(o, c);
      assert.deepEqual(
        rs.map((r) => r.code),
        ["canary-start"],
      );
      assert.equal(val(rs[0], "status"), "exit 7");
      assert.equal(rs[0]?.raw, LINE);
    } finally {
      await reap(c);
    }
  },
);

// ---- 6a.C11: B1, the shell refuses before Node ------------------------------------------------------------------

// A small package tree in the scratch directory: the reach attempts open its files to append and close them unwritten,
// so no attempt points at the repository, dist/ or gen/.
function makeTree(): { root: string; files: string[] } {
  const root = mkdtempSync(join(scratch, "pkg-"));
  mkdirSync(join(root, "gen"));
  mkdirSync(join(root, "src"));
  const files = [
    join(root, "gen", "integrity.js"),
    join(root, "package.json"),
    join(root, "src", "a.ts"),
  ];
  for (const f of files) writeFileSync(f, "x\n");
  return { root, files };
}

const notRoot = UID === 0 ? "the same-uid expectations are for a host that is not root" : LINUX;

test("6a.C11 B1, 1 process: reach mode through spawnChild as the same uid exits before a hello, and classifyStart names the refusals with file= turned into paths", {
  skip: notRoot,
  timeout: 30_000,
}, async () => {
  const tree = makeTree();
  const real = await hostFacts();
  const host: HostFacts = { ...real, root: tree.root, packageFiles: tree.files, code: "src" };
  let c: Canary | undefined;
  try {
    c = await begin({ mode: "test", host, root: tree.root });
    const o = await startOutcome(c);
    assert.equal(o.k, "exited", JSON.stringify(o));
    if (o.k !== "exited") return;
    assert.equal(o.code, 3, o.stderrHead);
    assert.equal(c.stdout.length, 0, "the shell writes nothing to the channel");
    const rs = await classify(o, c);
    // The shell lists every writable or owned ancestor of the tree, so a long scratch path can fill the 4 KiB head. The
    // classifier then ends the list with one shell-report-cut, and the refusals before it are the ones the shell wrote first.
    const cut = rs.at(-1)?.code === "shell-report-cut";
    const reach = cut ? rs.slice(0, -1) : rs;
    const ids = reach.map((r) => r.code.replace(/^reach-/, ""));
    assert.ok(
      reach.length > 0 && reach.every((r) => r.code.startsWith("reach-")),
      JSON.stringify(rs.map((r) => r.code)),
    );
    // A cut head ends inside a line the classifier does not parse; the comparisons below read only whole lines.
    const head = cut ? o.stderrHead.slice(0, o.stderrHead.lastIndexOf("\n") + 1) : o.stderrHead;
    assert.deepEqual(
      ids.filter((id) => CONTROL_IDS.has(id)),
      [],
      "no control is refused",
    );
    // The same refusals, with the same details, as 6a.L16 computes for a host of the test's own uid: the spawn passes
    // the shell the host's facts unchanged.
    const asTree: Tree = { base: tree.root, root: tree.root, node: host.node, files: tree.files };
    const want = expected(asTree, { nnp: status("NoNewPrivs") === "0", host: process.pid });
    const seen = observed(head);
    if (cut) {
      // Each refusal the head holds is one the host's facts call for, and at least one is missing.
      const left = want.map((p) => p.join("\0"));
      for (const p of seen) {
        const i = left.indexOf(p.join("\0"));
        assert.ok(i >= 0, `unexpected refusal ${JSON.stringify(p)}`);
        left.splice(i, 1);
      }
      assert.ok(left.length > 0, "a cut report lists fewer refusals than the host calls for");
      assert.deepEqual(rs.at(-1)?.values, { listed: reach.length, bytes: STDERR_HEAD_BYTES });
    } else {
      assert.deepEqual(seen, want);
    }
    assert.ok(ids.includes("host-signal"), "the premise: a same-uid host is refused");
    const append = rs.filter((r) => r.code === "reach-package-append");
    assert.deepEqual(
      append.map((r) => (r.values as { file: string }).file).sort(),
      [...tree.files].sort(),
      "file= indexes became the host's own paths",
    );
    // The refusals are the shell's lines, one each, in the order the shell wrote them.
    const lines = head.split("\n").filter((l: string) => l.startsWith("restact-limit/1 refuse "));
    assert.deepEqual(
      reach.map((r) => r.raw),
      lines,
    );
    assert.equal(
      parseShellReport(o.stderrHead, { helloSeen: false })?.complete,
      !cut,
      cut ? "a cut report has no end line" : "the 4 KiB head holds the whole report",
    );
  } finally {
    await reap(c);
  }
});

// ---- 6a.C12 to 6a.C15 -------------------------------------------------------------------------------------------

test("6a.C12 B2, 1 canary that cannot start: a task limit of 1 ends the child before its hello, and the start is task-limit naming 1", {
  skip: UID === 0 ? "root is not held to RLIMIT_NPROC" : LINUX,
  timeout: 30_000,
}, async () => {
  let c: Canary | undefined;
  try {
    c = await begin({ taskLimit: 1 });
    const o = await startOutcome(c);
    assert.equal(o.k, "exited", "Node cannot create its threads: " + JSON.stringify(o));
    if (o.k !== "exited") return;
    const rs = await classify(o, c);
    assert.deepEqual(
      rs.map((r) => r.code),
      ["task-limit"],
    );
    assert.equal(val(rs[0], "taskLimit"), "1");
    assert.equal(val(rs[0], "ownUserNamespace"), c.host.userNamespace ? "yes" : "no");
    assert.match(val(rs[0], "status"), /^(exit \d+|signal [A-Z0-9]+)$/);
  } finally {
    await reap(c);
  }
});

test(
  "6a.C13 B2, 1 canary: without the extra descriptor the child's argv is childArgv's output and ends in the inherited descriptor list",
  OPTS,
  async () => {
    let c: Canary | undefined;
    try {
      c = await begin({ extra: false });
      await ready(c);
      assert.match(c.spawned.id, /^[0-9a-f]{32}$/);
      const args = cmdline(c.spawned.pid);
      assert.deepEqual(args.slice(0, c.spawned.argv.length), [...c.spawned.argv]);
      assert.equal(args.at(-1), "--restact-fds=" + fdList(c.inherited));
      assert.equal(
        args.length,
        c.spawned.argv.length + 1,
        "the shell appended the list and nothing else",
      );
      assert.equal(c.spawned.argv.at(-1), "--restact-id=" + c.spawned.id);
    } finally {
      await reap(c);
    }
  },
);

test(
  "6a.C14 B2, 1 canary: the child leads a process group and a session of its own, and its cwd is /",
  OPTS,
  async () => {
    let c: Canary | undefined;
    try {
      c = await begin();
      await ready(c);
      const pid = c.spawned.pid;
      const s = stat(pid);
      assert.ok(s, "the canary is in /proc");
      assert.equal(s?.pgrp, pid, "process group");
      assert.equal(Number(s?.fields[3]), pid, "session");
      assert.equal(readlinkSync("/proc/" + String(pid) + "/cwd"), "/");
    } finally {
      await reap(c);
    }
  },
);

test(
  "6a.C15 B2, 1 process: a launcher that writes 10 KiB to stderr leaves the host the first 4,096 bytes exactly",
  OPTS,
  async () => {
    const flood = Array.from(
      { length: 160 },
      (_, i) => String(i + 1).padStart(63, "0") + "\n",
    ).join("");
    assert.equal(flood.length, 10_240);
    let c: Canary | undefined;
    try {
      c = await begin({ prefix: ["/bin/sh", launcher("stderr-flood.sh")] });
      await ready(c);
      c.spawned.closeStdin();
      await until(() => c?.exit, 5_000, "the exit");
      assert.equal(c.exit?.code, 0);
      const head = c.spawned.stderrHead();
      assert.equal(Buffer.byteLength(head), 4_096);
      assert.equal(head, flood.slice(0, 4_096));
      assert.equal(c.spawned.stderrBytes(), 10_240, "every byte is counted, kept or not");
    } finally {
      await reap(c);
    }
  },
);

// ---- 6a.C18 to 6a.C26: the node limit, the spawn's own options and the start window -----------------------------

test("6a.C18 B2, 1 process: on V8 12.5 and later a canary under 384 MiB is refused before its hello, and the start is canary-start", {
  skip: LINUX || (v8AtLeast(12, 5) ? false : "V8 below 12.5 starts under 384 MiB"),
  timeout: 30_000,
}, async () => {
  // 384 MiB is below the option's range (896 to 2688 MiB) on purpose: this is the test of a start under a limit where
  // V8 12.5 and later cannot reserve its code range and aborts in its start. The child never speaks.
  let c: Canary | undefined;
  try {
    c = await begin({ data: REFUSED_DATA });
    const o = await startOutcome(c);
    assert.equal(o.k, "exited", "no hello under 384 MiB: " + JSON.stringify(o));
    assert.match(o.stderrHead, /Failed to reserve virtual memory for CodeRange/);
    assert.equal(
      c.events.some((e) => e.k === "ready"),
      false,
      "never ready",
    );
    assert.equal(c.stdout.length, 0, "nothing on the channel");
    const rs = await classify(o, c);
    assert.deepEqual(
      rs.map((r) => r.code),
      ["canary-start"],
    );
  } finally {
    await reap(c);
  }
});

// The names a launcher printed to stderr, one per line.
const printed = (o: StartOutcome): string[] =>
  o.k === "exited" ? o.stderrHead.split("\n").filter((l) => l !== "") : [];
// What a POSIX shell adds to an empty environment on its own.
const SHELL_OWN = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);

test(
  "6a.C19 B2, 1 process: the process the spawn starts gets none of the host's environment names",
  OPTS,
  async () => {
    const SENTINEL = "RESTACT_SPAWN_SENTINEL";
    let c: Canary | undefined;
    const before = process.env[SENTINEL];
    try {
      process.env[SENTINEL] = "a-value-the-child-must-not-see";
      // The premise: the host has names to leak.
      assert.ok(Object.keys(process.env).includes(SENTINEL));
      c = await begin({ prefix: ["/bin/sh", launcher("print-env.sh")] });
      const o = await startOutcome(c);
      assert.deepEqual(
        { k: o.k, code: o.k === "exited" ? o.code : undefined },
        { k: "exited", code: 0 },
        "the launcher ran to its end: " + JSON.stringify(o),
      );
      const names = printed(o);
      assert.equal(names.includes(SENTINEL), false, "the sentinel does not reach the launcher");
      // NODE_V8_COVERAGE is 6a.C20's.
      const leaked = names.filter(
        (n) => !SHELL_OWN.has(n) && n !== "NODE_V8_COVERAGE" && n in process.env,
      );
      assert.deepEqual(leaked, [], "no name the host holds");
    } finally {
      if (before === undefined) delete process.env[SENTINEL];
      else process.env[SENTINEL] = before;
      await reap(c);
    }
  },
);

test(
  "6a.C20 B2, 1 process: NODE_V8_COVERAGE in the host's environment does not reach the process the spawn starts",
  OPTS,
  async () => {
    // Node copies this one name into a child's environment itself, even from an empty env, and the coverage run sets it.
    const before = process.env.NODE_V8_COVERAGE;
    const dir = mkdtempSync(join(scratch, "cov-"));
    let c: Canary | undefined;
    try {
      process.env.NODE_V8_COVERAGE = dir;
      assert.equal(process.env.NODE_V8_COVERAGE, dir, "the premise: the host holds the name");
      c = await begin({ prefix: ["/bin/sh", launcher("print-env.sh")] });
      const o = await startOutcome(c);
      assert.equal(o.k, "exited", JSON.stringify(o));
      assert.equal(
        printed(o).includes("NODE_V8_COVERAGE"),
        false,
        "the launcher saw these names: " + printed(o).join(","),
      );
    } finally {
      if (before === undefined) delete process.env.NODE_V8_COVERAGE;
      else process.env.NODE_V8_COVERAGE = before;
      await reap(c);
    }
  },
);

test(
  "6a.C21 B2, 1 process: the spawn's own working directory is /, whatever the host's is",
  OPTS,
  async () => {
    assert.notEqual(process.cwd(), "/", "the premise: the host's directory is not /");
    let c: Canary | undefined;
    try {
      c = await begin({ prefix: ["/bin/sh", launcher("print-cwd.sh")] });
      const o = await startOutcome(c);
      assert.deepEqual(o, { k: "exited", code: 0, signal: null, stderrHead: "/\n" });
    } finally {
      await reap(c);
    }
  },
);

test("6a.C22 B2, 1 process: killGroup after the exit sends no signal", OPTS, async () => {
  let c: Canary | undefined;
  const real = process.kill;
  try {
    c = await begin({ prefix: ["/bin/sh", launcher("exit-early.sh")] });
    await c.spawned.exited;
    const calls: unknown[][] = [];
    process.kill = ((...a: unknown[]) => {
      calls.push(a);
      return true;
    }) as typeof process.kill;
    // The intercept fired: a call through process.kill is recorded.
    process.kill(process.pid, 0);
    assert.equal(calls.length, 1, "the spy sees a call");
    calls.length = 0;
    c.spawned.killGroup();
    assert.deepEqual(calls, [], "a reaped pid can be reused: nothing is signalled");
  } finally {
    process.kill = real;
    await reap(c);
  }
});

test(
  "6a.C23 B2, 1 process: the host holds the same number of descriptors after a spawn has exited, descriptor 3 included",
  OPTS,
  async () => {
    const count = (): number => readdirSync("/proc/self/fd").length;
    await hostFacts();
    await loadSpawn();
    const before = count();
    let c: Canary | undefined;
    try {
      c = await begin({ prefix: ["/bin/sh", launcher("exit-early.sh")], extra: true });
      await c.spawned.exited;
      // The pipes close a tick after the exit; a descriptor the host kept stays.
      const deadline = Date.now() + 2_000;
      while (count() !== before && Date.now() < deadline) await sleep(10);
      assert.equal(count(), before, "no descriptor left open by the spawn");
    } finally {
      await reap(c);
    }
  },
);

test(
  "6a.C24 B2, 1 process: exited resolves within the drain bound after the exit while a descendant holds the pipes",
  OPTS,
  async () => {
    let c: Canary | undefined;
    try {
      c = await begin({ prefix: ["/bin/sh", launcher("hold-pipes.sh")] });
      const pid = c.spawned.pid;
      const t0 = Date.now();
      // The descendant sleeps 4 s; the pipes close no sooner, so a wait for them would outlast this race.
      const exit = await Promise.race([c.spawned.exited, sleep(2_500).then(() => undefined)]);
      assert.ok(exit, "exited resolved before the pipes closed");
      assert.equal(exit?.code, 0);
      assert.ok(Date.now() - t0 < 2_500);
      // The intercept fired: the descendant is still in the group, so the pipes were still held.
      assert.doesNotThrow(() => process.kill(-pid, 0), "the group still has a member");
      // atMs is the exit and not the end of the drain, so the 1 s window of a kill is not eaten by it.
      assert.ok(Date.now() - (exit?.atMs ?? 0) >= 150, "atMs is before the drain wait");
    } finally {
      await reap(c);
    }
  },
);

test(
  "6a.C25 B2, 1 canary: awaitStart on a real canary is ready as the spawned pid within the window",
  OPTS,
  async () => {
    let c: Canary | undefined;
    try {
      c = await begin();
      const { awaitStart } = await loadSpawn();
      const started = awaitStart(c.spawned, c.host);
      const o = await Promise.race([started.outcome, sleep(HELLO_MS).then(() => undefined)]);
      assert.deepEqual(o, { k: "ready", pid: c.spawned.pid });
      assert.deepEqual(
        started.events.map((e) => e.k),
        ["ready"],
      );
    } finally {
      await reap(c);
    }
  },
);

test(
  "6a.C26 B2, 1 process: awaitStart on a launcher that exits 7 is exited with the status and the stderr line",
  OPTS,
  async () => {
    let c: Canary | undefined;
    try {
      c = await begin({ prefix: ["/bin/sh", launcher("exit-early.sh")] });
      const { awaitStart } = await loadSpawn();
      const started = awaitStart(c.spawned, c.host);
      const o = await Promise.race([started.outcome, sleep(HELLO_MS).then(() => undefined)]);
      assert.deepEqual(o, {
        k: "exited",
        code: 7,
        signal: null,
        stderrHead: "exit-early: the launcher refused to run the child",
      });
      assert.deepEqual(started.events, []);
    } finally {
      await reap(c);
    }
  },
);

// ---- 6a.C17: B0, the host facts ---------------------------------------------------------------------------------

test("6a.C17 B0: readHostFacts reads the host's own pid, namespace, runner digest and package files", {
  skip: LINUX,
}, async () => {
  const f = await hostFacts();
  const pkg = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
  const integrity = createHash("sha256")
    .update(readFileSync(join(pkg, "gen", "integrity.js")))
    .digest("hex");
  const gen = (await import("../gen/integrity.js")) as { pin: string };
  assert.equal(f.pid, process.pid);
  assert.equal(f.pidNamespace, readlinkSync("/proc/self/ns/pid"));
  assert.equal(f.pin, gen.pin);
  assert.equal(f.integrity, integrity);
  assert.equal(f.node, realpathSync(process.execPath));
  assert.equal(f.root, realpathSync(pkg));
  assert.equal(f.code, "src", "a source checkout runs the child from src/");
  assert.equal(f.entry, join(f.root, "src", "node", "process", "child.ts"));
  for (const p of ["package.json", "gen/integrity.js", "src/node/process/child.ts"]) {
    assert.ok(f.packageFiles.includes(join(f.root, p)), p);
  }
  assert.deepEqual([...f.packageFiles], [...f.packageFiles].sort(), "sorted");
  for (const p of f.packageFiles) assert.ok(p.startsWith(f.root + "/") && existsSync(p), p);
  const map = readFileSync("/proc/self/uid_map", "utf8").trim().split(/\s+/);
  const identity = map.length === 3 && map[0] === "0" && map[1] === "0" && map[2] === "4294967295";
  assert.equal(f.userNamespace, !identity);
  assert.ok(statSync(f.entry).isFile());
});

// ---- A contained start under a preset ------------------------------------------------------------------------------
// The bubblewrap preset's half of 6a.C04 is 6b.C04 in process-bwrap-start.test.ts; the uid preset's is 6c.C04 in
// process-uid-start.test.ts (6c.C04, the canary's own report). The host's reads made as the slot are 6c.R08, task 6c.6.
test.todo(
  "6c.R08: a canary under the uid preset, with the host's reads of its descriptors and environment made as the slot",
);

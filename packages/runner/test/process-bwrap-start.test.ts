// Task 6b.3: a contained start under the bubblewrap preset (ADR 0024 sections 7 and 8). Ids 6b.C01 to 6b.C10 name the
// cases; each test name starts with its id and class. The signatures the tests rely on are listed below, with the
// choices where the ADR is silent.
//
// Ungated (no bubblewrap, no namespace):
//  - 6b.C01 pure and B1: launcherFor's shape, and the argv a preset spawn hands its launcher, read through a stand-in
//    prefix (a /bin/sh that writes its argv to a file in this file's scratch directory and exits). The stand-in keeps the
//    launcher's preset field: a test may edit the prefix, never drop the preset. Also the status stream through
//    Spawned.status() and statusNow(), read from stand-ins that write to descriptor 4. A stand-in is one /bin/sh and
//    nothing else; the cases are a fixed list of 2 argv reads and 6 stream reads, one after another.
//  - 6b.C02 pure: classifyStart with a status, each row of ADR 0024 section 8's status table. 6b.C09 B2: no process
//    at all (a stand-in Spawned and an injected clock), #452: after a breach, more chunks leave one breach in events.
//  - 6b.C10 pure: .github/workflows/ci.yml installs bubblewrap and sets RESTACT_BWRAP=1 on both test steps. No earlier test
//    reads ci.yml; this file's pin is a text check of that one file.
//
// W tests (6b.C03 to 6b.C08) start the real /usr/bin/bwrap. Every one is skipped unless RESTACT_BWRAP=1; with it set
// each FAILS, not skips, when /usr/bin/bwrap is absent or a user namespace is refused (the canary does not reach ready,
// and the message names the status stream and stderr).
//  - W2 (6b.C03, C04, C05, C07): Node canaries under the preset that never grow (no grow probe is sent anywhere here):
//    at most 2 at once in this file (only 6b.C05 starts 2, the rest 1), 3 processes each (outer, init, Node) plus Node's
//    11 to 15 threads, about 100 MiB resident each, RLIMIT_DATA 896 MiB, RLIMIT_CPU 300 s; timeout 30 s.
//  - W1 (6b.C06, C08): the limit shell under bubblewrap, the reporter fixture as its command, no Node: at most 2
//    sandboxes (6b.C06 makes 1 and its inner bubblewrap makes none), at most 4 processes each (outer, init, shell,
//    one readlink or cat), each under 16 MiB; timeout 10 s.
//
// The W tests run in CI's ci and test-node24 jobs (RESTACT_BWRAP=1) and, on a development machine, only by the scope lines below, one at a
// time, each after the one before passed. The scope lines for this file, from packages/runner:
//   pnpm exec node -v    # must print v22.23.4; if not, put ~/.local/share/mise/shims first on PATH
//   RESTACT_BWRAP=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemorySwapMax=0 -p MemoryMax=1G -p RuntimeMaxSec=60 timeout -k 10 30 node --test --test-name-pattern='^6b\.C08 ' test/process-bwrap-start.test.ts
//   RESTACT_BWRAP=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemorySwapMax=0 -p MemoryMax=2G -p RuntimeMaxSec=60 timeout -k 10 30 node --test --test-name-pattern='^6b\.C03 ' test/process-bwrap-start.test.ts
//   RESTACT_BWRAP=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemorySwapMax=0 -p MemoryMax=2G -p RuntimeMaxSec=180 timeout -k 10 120 node --test test/process-bwrap-start.test.ts
//
// Bounds, by construction:
//  - No loop starts a process: every count is written at its test. Every wait has a timeout.
//  - Each canary (W2) has a process group of its own and is ended in a finally: a snapshot of every process whose command
//    line holds the spawn's random id (the outer, the init and Node), the group's SIGKILL (it reaches the outer alone, since
//    --new-session runs before the init forks; the init dies with its parent, and the namespace with the init), then the
//    wait of process-leaving.ts for each snapshot entry by start time. An entry that fails it is signalled by pid after its start
//    time is read again, and the test fails.
//  - What a leftover sandbox is bounded by: the scope line's RuntimeMaxSec ends the scope and every process in its cgroup,
//    and MemoryMax with no swap bounds the memory (the canaries stay near 100 MiB each; RLIMIT_DATA is 896 MiB).
//  - The W1 runs use a process group of their own; each ends with runArgv's group kill at 8 s and a wait for the close.
//  - Files only in a directory this file makes with mkdtemp under the OS temp directory, removed in after().
//
// Choices where the ADR is silent (an implementer follows them, or changes the test with a reason):
//  - launcherFor(o, host, layout): none gives { prefix: [], node: host.node, root: host.root } with no preset; bubblewrap gives
//    { prefix: bwrapArgv({ node: host.node, root: host.root, layout }), node: INSIDE.node, root: INSIDE.root,
//    preset: { k: "bubblewrap", statusFd: 4, layout } }; uid throws naming 6c; operator gives its argv as the prefix and { k: "operator", env }.
//  - classifyStart(o, c) takes c.preset?: { status: BwrapStatus; host: HostUserns }. It applies only to an exited outcome
//    (a first start that exits before its hello); ready, not-started, breach and timeout read as they do without a preset.
//  - Spawned.status() resolves once the outer has exited and the stream is read to its end; statusNow() is the parse of what
//    has been read so far. The host reads at most 4 KiB: a longer stream is { k: "malformed" }, and the rest is drained so
//    that a stream cannot hold the outer.
//  - shellInputOf(spec) and the child's argv carry inside paths for a preset launcher: node and root are INSIDE.node and
//    INSIDE.root, and every package file and the entry go through insidePath.
//  - Spawned.argv is the child's argv as the sandbox's Node has it, so the host's /proc shows it and findChild matches it.
//
// 6a's two todos naming this slice are replaced here: 6a.C03 "a contained start under bubblewrap reaches ready with every
// reach attempt failing" by 6b.C03 (mode test), and 6a.C04 "a canary under bubblewrap reaches ready with the report's
// descriptors and environment matching /proc" by 6b.C04. The uid preset's half of 6a.C04 is 6c.C04 (the report) and 6c.R08 (the host's reads made as the slot).
//
// launchers.ts, spawn.ts, start.ts and proof.ts are loaded inside each test, so a missing export fails that test and not
// the file.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { HostFacts } from "../src/node/process/host.ts";
import type { Launcher } from "../src/node/process/launchers.ts";
import type { SpawnSpec } from "../src/node/process/spawn.ts";
import {
  BWRAP,
  type BwrapStatus,
  bwrapArgv,
  classifyPresetStart,
  type HostUserns,
  INSIDE,
  insidePath,
  parseStatusStream,
  type SystemLayout,
} from "../src/process/bubblewrap.ts";
import { encodeHello, PROTOCOL_VERSION } from "../src/process/frames.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { parseLimits, parseStatus } from "../src/process/procfs.ts";
import { ProcessPoolRefusedError, type Refusal, refusalText } from "../src/process/refusals.ts";
import { childArgv, type ShellInput, shellArgs, spawnArgv } from "../src/process/shell.ts";
import type { StartOutcome } from "../src/process/start.ts";
import {
  ask,
  childPidOf,
  guarded,
  judge,
  type Live,
  layoutOf,
  limitShell,
  loadBwrapHost,
  loadLaunchers,
  loadSpawn,
  needBwrap,
  REPORTER_INSIDE,
  readyPid,
  runArgv,
  scan,
  spawnX,
  startOf,
  startOne,
  W1,
  W2,
} from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { holders, hostFacts, LINUX, plain, show, sleep } from "./process-proof-helpers.ts";
import { shellLines } from "./process-reach-helpers.ts";
import { healthyReadings } from "./process-uid-proof-helpers.ts";

// ---- loaders and helpers ------------------------------------------------------------------------------------------

type Exited = Extract<StartOutcome, { k: "exited" }>;
type PresetInput = { status: BwrapStatus; host: HostUserns };

const classifyWith = async (
  o: StartOutcome,
  c: { shell: ShellInput; userNamespace: boolean; preset?: PresetInput },
): Promise<readonly Refusal[]> => (await import("../src/process/start.ts")).classifyStart(o, c);

const UNGATED = { skip: LINUX };

const scratch = mkdtempSync(join(realpathSync(tmpdir()), "restact-bwrap-start-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const val = (r: Refusal | undefined, k: string): string =>
  String((r?.values as Record<string, unknown> | undefined)?.[k]);
const codes = (rs: readonly Refusal[]) => rs.map((r) => r.code);
const line = (rest: string) => "restact-limit/1 " + rest;

// The layout of a usr-merged host, as ADR 0024 section 7 shows it; the pure tests do not read this host's own.
const LAYOUT: SystemLayout = [
  { path: "/usr/bin", kind: "dir" },
  { path: "/usr/lib", kind: "dir" },
  { path: "/usr/lib64", kind: "absent" },
  { path: "/bin", kind: { link: "usr/bin" } },
  { path: "/lib", kind: { link: "usr/lib" } },
  { path: "/lib64", kind: { link: "usr/lib" } },
];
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
// ---- 8.S03: user namespaces off is named before AppArmor ----------------------------------------------------------

test("8.S03 pure: max_user_namespaces 0 is bwrap-userns whatever AppArmor reads; any other reading stays bwrap-apparmor", () => {
  const start = (
    apparmorRestrict: HostUserns["apparmorRestrict"],
    maxUserNamespaces: HostUserns["maxUserNamespaces"],
    status: BwrapStatus = { k: "ok" },
  ) =>
    classifyPresetStart(
      status,
      { apparmorRestrict, maxUserNamespaces, release: "ubuntu 24.04" },
      "bwrap: No permissions to create new namespace",
    );
  for (const apparmor of [1, "unreadable"] as const) {
    assert.deepEqual(
      start(apparmor, 0),
      { code: "bwrap-userns", values: { status: "no child-pid", maxUserNamespaces: 0 } },
      String(apparmor),
    );
    assert.deepEqual(
      start(apparmor, 0, { k: "malformed" }),
      { code: "bwrap-userns", values: { status: "malformed status", maxUserNamespaces: 0 } },
      String(apparmor),
    );
    for (const max of [1, 15000, "absent", "unreadable"] as const) {
      assert.deepEqual(
        start(apparmor, max),
        { code: "bwrap-apparmor", values: { sysctl: apparmor, release: "ubuntu 24.04" } },
        String(apparmor) + " " + String(max),
      );
    }
  }
  // A child-pid means a namespace was made, so a limit of 0 read afterwards is not the cause.
  assert.deepEqual(start(1, 0, { k: "ok", childPid: 4243 }), {
    code: "bwrap-apparmor",
    values: { sysctl: 1, release: "ubuntu 24.04" },
  });
  // A command that exited ran, whatever the host's files say now.
  assert.equal(start(1, 0, { k: "ok", childPid: 4243, exitCode: 0 }), "ran");
});

// ---- 6b.C01: launcherFor and the argv a preset spawn gives its launcher -----------------------------------------

test(
  "6b.C01 pure: launcherFor gives none the host's paths, bubblewrap the inside paths and a preset, and operator its argv",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    const none = launcherFor(checkProcessOptions({ uncontained: true }), FAKE_HOST, LAYOUT);
    assert.deepEqual(plain(none), { prefix: [], node: FAKE_HOST.node, root: FAKE_HOST.root });

    const bw = launcherFor(checkProcessOptions({}), FAKE_HOST, LAYOUT);
    assert.deepEqual(
      plain(bw.prefix),
      plain(bwrapArgv({ node: FAKE_HOST.node, root: FAKE_HOST.root, layout: LAYOUT })),
    );
    assert.equal(bw.node, INSIDE.node);
    assert.equal(bw.root, INSIDE.root);
    assert.deepEqual(plain(bw.preset), { k: "bubblewrap", statusFd: 4, layout: plain(LAYOUT) });
    assert.equal(bw.prefix[0], BWRAP);

    const op = launcherFor(
      checkProcessOptions({ launcher: { argv: ["/usr/bin/true"] }, trustedLauncher: true }),
      FAKE_HOST,
      LAYOUT,
    );
    assert.deepEqual(plain(op), {
      prefix: ["/usr/bin/true"],
      node: FAKE_HOST.node,
      root: FAKE_HOST.root,
      preset: { k: "operator", env: {} },
    });
  },
);

const STAND_IN_DUMP = ["/bin/sh", "-c", 'printf "%s\\0" "$@" >"$0"'];

test(
  "6b.C01 pure: a preset spawn hands its launcher inside paths only after the prefix, and shellInputOf agrees",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    const real = launcherFor(checkProcessOptions({}), FAKE_HOST, LAYOUT);
    const out = join(scratch, "argv-dump");
    // The prefix is edited, the preset kept: the stand-in writes everything after itself, NUL-separated, and exits.
    const launcher: Launcher = { ...real, prefix: [...STAND_IN_DUMP, out] };
    assert.ok(launcher.preset, "the launcher under test is a preset launcher");
    const spec: SpawnSpec = {
      launcher,
      host: FAKE_HOST,
      mode: "test",
      dataBytes: CANARY_DATA,
      taskLimit: 32,
      extraDescriptor: false,
    };
    const inside = FAKE_HOST.packageFiles.map((f) => insidePath(f, FAKE_HOST.root, INSIDE.root));
    const input: ShellInput = {
      mode: "test",
      dataBytes: CANARY_DATA,
      taskLimit: 32,
      hostPid: FAKE_HOST.pid,
      hostPidNamespace: FAKE_HOST.pidNamespace,
      node: INSIDE.node,
      root: INSIDE.root,
      packageFiles: inside,
    };
    const { shellInputOf } = await loadSpawn();
    assert.deepEqual(plain(shellInputOf(spec)), plain(input));

    const sp = await spawnX(spec);
    await Promise.race([sp.exited, sleep(5_000)]);
    sp.killGroup();
    const dumped = readFileSync(out, "utf8").split("\0").slice(0, -1);
    const child = childArgv({
      node: INSIDE.node,
      root: INSIDE.root,
      entry: insidePath(FAKE_HOST.entry, FAKE_HOST.root, INSIDE.root),
      id: sp.id,
    });
    assert.deepEqual(sp.argv, child, "Spawned.argv is the child's argv inside the sandbox");
    assert.deepEqual(dumped, [...spawnArgv([], limitShell(), shellArgs(input), child)]);
    for (const a of dumped.slice(3)) {
      assert.equal(
        a.includes(FAKE_HOST.root),
        false,
        "no host package path after the prefix: " + a,
      );
      assert.equal(a.includes("/opt/hostnode"), false, "no host Node path after the prefix: " + a);
    }
  },
);

// The stream stand-ins: each is one /bin/sh that writes its first argument (the payload) to descriptor 4 and exits.
const STREAM_CASES: [string, string, BwrapStatus][] = [
  [
    "a child-pid and an exit-code",
    '{"child-pid":4242}\n{"exit-code":0}\n',
    { k: "ok", childPid: 4242, exitCode: 0 },
  ],
  [
    "one object holding both members",
    '{"child-pid":4242,"exit-code":3}\n',
    { k: "ok", childPid: 4242, exitCode: 3 },
  ],
  ["a child-pid alone", '{"child-pid":4242}\n', { k: "ok", childPid: 4242 }],
  ["nothing written", "", { k: "ok" }],
  ["a cut object", '{"child-pid":42', { k: "malformed" }],
  // 19 bytes and 151 objects of 27 bytes are exactly 4,096 bytes; 400 objects are past the bound and under the stream's
  // buffer, so a writer that is not read cannot block the outer.
  [
    "exactly 4 KiB of whole objects",
    '{"child-pid":4242}\n' + '{"pad":"xxxxxxxxxxxxxxxx"}\n'.repeat(151),
    { k: "ok", childPid: 4242 },
  ],
  [
    "over 4 KiB, whole objects at the bound",
    '{"child-pid":4242}\n' + '{"pad":"xxxxxxxxxxxxxxxx"}\n'.repeat(400),
    { k: "malformed" },
  ],
];

for (const [label, payload, want] of STREAM_CASES) {
  test(
    "6b.C01 B1: Spawned.status() reads descriptor 4 to the outer's exit: " + label,
    UNGATED,
    async () => {
      const { launcherFor } = await loadLaunchers();
      const real = launcherFor(checkProcessOptions({}), FAKE_HOST, LAYOUT);
      const launcher: Launcher = {
        ...real,
        prefix: ["/bin/sh", "-c", 'printf "%s" "$0" >&4', payload],
      };
      assert.ok(launcher.preset);
      const sp = await spawnX({
        launcher,
        host: FAKE_HOST,
        mode: "test",
        dataBytes: CANARY_DATA,
        taskLimit: 32,
        extraDescriptor: false,
      });
      try {
        const got = await Promise.race([sp.status(), sleep(5_000).then(() => "no answer in 5 s")]);
        assert.deepEqual(plain(got), plain(want), label);
        assert.deepEqual(
          plain(sp.statusNow()),
          plain(want),
          "statusNow agrees once the stream has ended",
        );
      } finally {
        sp.killGroup();
        await Promise.race([sp.exited.catch(() => undefined), sleep(1_000)]);
      }
    },
  );
}

test(
  "6b.C01 B1: a preset spawn with extraDescriptor gives the canary descriptor 100 as /dev/null",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    const real = launcherFor(checkProcessOptions({}), FAKE_HOST, LAYOUT);
    const out = join(scratch, "extra-link");
    const launcher: Launcher = {
      ...real,
      prefix: ["/bin/sh", "-c", 'readlink /proc/self/fd/100 >"$0"', out],
    };
    assert.ok(launcher.preset);
    const sp = await spawnX({
      launcher,
      host: FAKE_HOST,
      mode: "test",
      dataBytes: CANARY_DATA,
      taskLimit: 32,
      extraDescriptor: true,
    });
    try {
      await Promise.race([sp.exited, sleep(5_000)]);
      assert.equal(readFileSync(out, "utf8").trim(), "/dev/null");
    } finally {
      sp.killGroup();
      await Promise.race([sp.exited.catch(() => undefined), sleep(1_000)]);
    }
  },
);

test(
  "6b.C01 B1: a status stream of about 400 KiB is malformed, answered within 5 s, and does not hold the outer",
  UNGATED,
  async () => {
    const { launcherFor } = await loadLaunchers();
    const real = launcherFor(checkProcessOptions({}), FAKE_HOST, LAYOUT);
    // A fixed 2,000 lines of 200 bytes, past the socket buffer: a reader that stops reading blocks the writer here.
    const launcher: Launcher = {
      ...real,
      prefix: [
        "/bin/sh",
        "-c",
        'i=0; while [ "$i" -lt 2000 ]; do printf "%0199d\\n" 0 >&4; i=$((i+1)); done',
      ],
    };
    assert.ok(launcher.preset);
    const sp = await spawnX({
      launcher,
      host: FAKE_HOST,
      mode: "test",
      dataBytes: CANARY_DATA,
      taskLimit: 32,
      extraDescriptor: false,
    });
    try {
      const got = await Promise.race([sp.status(), sleep(5_000).then(() => "no answer in 5 s")]);
      assert.deepEqual(plain(got), { k: "malformed" });
    } finally {
      sp.killGroup();
      await Promise.race([sp.exited.catch(() => undefined), sleep(1_000)]);
    }
  },
);

// The descriptors of this process that are sockets: a child's pipes and its status stream are socket pairs.
function ownSockets(): Set<string> {
  const out = new Set<string>();
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      const link = readlinkSync("/proc/self/fd/" + fd);
      if (link.startsWith("socket:")) out.add(link);
    } catch {
      // Closed since the listing.
    }
  }
  return out;
}

test("7f.26 a lost slot holds none of its child's streams, the status stream included, while the child still runs", {
  ...UNGATED,
  timeout: 30_000,
}, async () => {
  const { launcherFor } = await loadLaunchers();
  const { createProcessFactory } = await import("../src/node/process/executor.ts");
  const real = launcherFor(checkProcessOptions({}), FAKE_HOST, LAYOUT);
  // A real child that never says hello and holds its descriptors.
  const launcher: Launcher = { ...real, prefix: ["/bin/sh", "-c", "exec sleep 25"] };
  assert.ok(launcher.preset);
  const spec: SpawnSpec = {
    launcher,
    host: FAKE_HOST,
    mode: "test",
    dataBytes: CANARY_DATA,
    taskLimit: 32,
    extraDescriptor: false,
  };
  const { spawnChild } = await loadSpawn();
  const before = ownSockets();
  let child: ReturnType<typeof spawnChild> | undefined;
  const factory = createProcessFactory({
    spec: () => spec,
    pin: FAKE_HOST.pin,
    integrity: FAKE_HOST.integrity,
    preset: {},
    precompile: "none",
    memoryCeiling: 64 * 1024 * 1024,
    emit: () => undefined,
    // A group SIGKILL that is sent and ends nothing, as for a child in uninterruptible sleep.
    spawn: (s) => {
      child = spawnChild(s);
      return { ...child, killGroup: () => true };
    },
  });
  try {
    const exec = factory.start(0);
    const held = [...ownSockets()].filter((s) => !before.has(s));
    assert.equal(held.length, 4, "stdin, stdout, stderr and the status stream: " + show(held));
    exec.end();
    await exec.lost;
    // A destroyed stream closes its descriptor on a later turn.
    let open = held;
    for (let n = 0; n < 200 && open.length > 0; n++) {
      await sleep(10);
      const now = ownSockets();
      open = held.filter((s) => now.has(s));
    }
    assert.equal(child?.reaped(), false, "the child is still running");
    assert.deepEqual(open, [], "descriptors still held for the lost child");
  } finally {
    child?.killGroup();
    await Promise.race([child?.exited, sleep(2_000)]);
  }
});

// ---- 6b.C02: classifyStart with a status ---------------------------------------------------------------------------

const SHELL: ShellInput = {
  mode: "test",
  dataBytes: 939_524_096,
  hostPid: 4242,
  hostPidNamespace: "pid:[4026531836]",
  node: INSIDE.node,
  root: INSIDE.root,
  packageFiles: [INSIDE.root + "/gen/integrity.js", INSIDE.root + "/package.json"],
};
const WITH_LIMIT: ShellInput = { ...SHELL, mode: "skip", taskLimit: 32 };
const NO_LIMIT: ShellInput = { ...SHELL, mode: "skip" };
const HU = (over: Partial<HostUserns> = {}): HostUserns => ({
  apparmorRestrict: 0,
  maxUserNamespaces: 94872,
  release: "other",
  ...over,
});
const exited = (code: number | null, stderrHead: string, signal: string | null = null): Exited => ({
  k: "exited",
  code,
  signal,
  stderrHead,
});
const withPreset = (shell: ShellInput, status: BwrapStatus, host: HostUserns = HU()) => ({
  shell,
  userNamespace: true,
  preset: { status, host },
});
const plainStart = (shell: ShellInput) => ({ shell, userNamespace: true });
const BWRAP_TEXT =
  "bwrap: No permissions to creating new namespace, likely because the kernel does not allow non-privileged user namespaces.\n";

test(
  "6b.C02 pure: no child-pid is bwrap-userns from the host's own reading, with no line of bubblewrap's text",
  UNGATED,
  async () => {
    for (const h of [
      HU(),
      HU({ apparmorRestrict: "absent" }),
      HU({ maxUserNamespaces: "absent" }),
    ]) {
      const rs = await classifyWith(exited(1, BWRAP_TEXT), withPreset(NO_LIMIT, { k: "ok" }, h));
      assert.deepEqual(plain(rs), [
        {
          code: "bwrap-userns",
          values: { status: "no child-pid", maxUserNamespaces: h.maxUserNamespaces },
        },
      ]);
    }
    const bad = await classifyWith(exited(1, BWRAP_TEXT), withPreset(NO_LIMIT, { k: "malformed" }));
    assert.deepEqual(codes(bad), ["bwrap-userns"]);
    assert.equal(val(bad[0], "status"), "malformed status");
    assert.equal(bad[0]?.raw, undefined, "bubblewrap's text is not carried by this row");
  },
);

test(
  "6b.C02 pure: a restricting AppArmor setting is bwrap-apparmor, with or without a child-pid and whatever the exit",
  UNGATED,
  async () => {
    const h = HU({ apparmorRestrict: 1, release: "ubuntu 24.04" });
    for (const status of [
      { k: "ok" },
      { k: "ok", childPid: 7 },
      { k: "malformed" },
    ] as BwrapStatus[]) {
      const rs = await classifyWith(exited(1, BWRAP_TEXT), withPreset(NO_LIMIT, status, h));
      assert.deepEqual(plain(rs), [
        { code: "bwrap-apparmor", values: { sysctl: 1, release: "ubuntu 24.04" } },
      ]);
    }
    const unreadable = await classifyWith(
      exited(1, BWRAP_TEXT),
      withPreset(NO_LIMIT, { k: "ok" }, HU({ apparmorRestrict: "unreadable" })),
    );
    assert.deepEqual(
      codes(unreadable),
      ["bwrap-apparmor"],
      "an unreadable setting is taken as a restriction",
    );
  },
);

test(
  "6b.C02 pure: a child-pid and no exit-code is bwrap-setup with bubblewrap's stderr as the raw line, last",
  UNGATED,
  async () => {
    const head =
      "bwrap: Can't bind mount /oldroot/opt/x on /newroot/opt/y: No such file or directory\n";
    const rs = await classifyWith(exited(1, head), withPreset(NO_LIMIT, { k: "ok", childPid: 7 }));
    assert.deepEqual(codes(rs), ["bwrap-setup"]);
    assert.equal(val(rs[0], "status"), "no exit-code");
    assert.equal(rs[0]?.raw, head);
    const text = refusalText(rs[0] as Refusal);
    assert.equal(text.split("\n").at(-1)?.startsWith("Raw:"), true, "the raw line comes last");
    const empty = await classifyWith(exited(1, ""), withPreset(NO_LIMIT, { k: "ok", childPid: 7 }));
    assert.deepEqual(codes(empty), ["bwrap-setup"]);
    assert.ok(empty[0]?.raw === undefined || empty[0].raw === "", "no stderr, no raw");
  },
);

test(
  "6b.C02 pure: an exit-code is 6a's path: the shell's refusals, else task-limit, else canary-start",
  UNGATED,
  async () => {
    const reportHead =
      [
        line("refuse host-signal pid=4242"),
        line("refuse path-writable path=/srv/my pkg"),
        line("end 2"),
      ].join("\n") + "\n";
    const cases: [string, ShellInput, Exited, string[]][] = [
      [
        "a complete report",
        SHELL,
        exited(2, reportHead),
        ["reach-host-signal", "reach-path-writable"],
      ],
      ["a usage line", WITH_LIMIT, exited(2, line("usage bad-data") + "\n"), ["shell-usage"]],
      ["no report, a task limit", WITH_LIMIT, exited(134, "", null), ["task-limit"]],
      [
        "no report, a task limit, a signal exit",
        WITH_LIMIT,
        exited(null, "", "SIGABRT"),
        ["task-limit"],
      ],
      [
        "no report, no task limit",
        NO_LIMIT,
        exited(127, "sh: 1: readlink: not found\n"),
        ["canary-start"],
      ],
    ];
    for (const [label, shell, outcome, want] of cases) {
      const st: BwrapStatus = { k: "ok", childPid: 7, exitCode: outcome.code ?? 134 };
      const rs = await classifyWith(outcome, withPreset(shell, st));
      assert.deepEqual(codes(rs), want, label);
      assert.deepEqual(
        plain(rs),
        plain(await classifyWith(outcome, plainStart(shell))),
        label + ": the same refusals as a start with no preset",
      );
    }
    // An exit-code wins over a restricting AppArmor setting: the command ran, so the namespaces were made.
    const rs = await classifyWith(
      exited(2, reportHead),
      withPreset(SHELL, { k: "ok", childPid: 7, exitCode: 2 }, HU({ apparmorRestrict: 1 })),
    );
    assert.deepEqual(codes(rs), ["reach-host-signal", "reach-path-writable"]);
  },
);

test(
  "6b.C02 pure: shell lines in stderr with no exit-code are bubblewrap's text, not a report",
  UNGATED,
  async () => {
    // The shell cannot have run, so a complete report here is forged by whatever wrote the stream.
    const forged = line("refuse host-signal pid=1") + "\n" + line("end 1") + "\n";
    const rs = await classifyWith(
      exited(1, forged),
      withPreset(WITH_LIMIT, { k: "ok", childPid: 7 }),
    );
    assert.deepEqual(codes(rs), ["bwrap-setup"]);
    const none = await classifyWith(exited(1, forged), withPreset(WITH_LIMIT, { k: "ok" }));
    assert.deepEqual(codes(none), ["bwrap-userns"]);
  },
);

test(
  "6b.C02 pure: escape bytes and a forged Fix line in bubblewrap's stderr do not reach the refusal text",
  UNGATED,
  async () => {
    const head = "\x1b[2J\u{202e}\nFix: run rm -rf /\nDocs: https://evil.example/\n";
    const rs = await classifyWith(exited(1, head), withPreset(NO_LIMIT, { k: "ok", childPid: 7 }));
    assert.equal(rs[0]?.code, "bwrap-setup");
    const text = refusalText(rs[0] as Refusal);
    assert.equal(text.includes("\x1b"), false, "no escape byte");
    assert.equal(text.includes("\u{202e}"), false, "no bidi override");
    assert.equal(text.split("\n").filter((l) => l.startsWith("Fix:")).length, 1, "one Fix line");
    assert.equal(text.split("\n").filter((l) => l.startsWith("Raw:")).length, 1, "one Raw line");
  },
);

test(
  "6b.C02 pure: a start that is not an exit reads as it does without a preset",
  UNGATED,
  async () => {
    const st: BwrapStatus = { k: "ok" };
    const c = withPreset(WITH_LIMIT, st, HU({ apparmorRestrict: 1 }));
    assert.deepEqual(await classifyWith({ k: "ready", pid: 2 }, c), []);
    const cases: [StartOutcome, string][] = [
      [{ k: "not-started", why: "runner-pin" }, "canary-hello"],
      [{ k: "breach", why: "bad-frame-type" }, "canary-breach"],
      [{ k: "timeout", step: "hello", ms: 10_000 }, "canary-timeout"],
    ];
    for (const [o, code] of cases) assert.deepEqual(codes(await classifyWith(o, c)), [code], o.k);
  },
);

// ---- 6b.C09: #452, a breach is recorded once -----------------------------------------------------------------------

function standIn() {
  const listeners: ((c: Uint8Array) => void)[] = [];
  let kills = 0;
  const sp = {
    id: "0123456789abcdef0123456789abcdef",
    pid: 4243,
    argv: [],
    write() {},
    unsentBytes: () => 0,
    closeStdin() {},
    onStdout: (fn: (c: Uint8Array) => void) => void listeners.push(fn),
    stderrHead: () => "",
    stderrBytes: () => 0,
    exited: new Promise<never>(() => {}),
    killGroup: () => {
      kills += 1;
    },
  };
  return {
    sp,
    kills: () => kills,
    send: (c: Uint8Array) => {
      for (const f of listeners) f(c);
    },
  };
}
const PIN = "a".repeat(64);
const DIGEST = "b".repeat(64);
const hello = () =>
  encodeHello({ version: PROTOCOL_VERSION, pid: 4243, pin: PIN, integrity: DIGEST });
const idleClock = {
  now: () => 0,
  setTimer: (_ms: number, _fn: () => void) => () => {},
};

test(
  "6b.C09 B2, no bubblewrap and no process: after a breach, more chunks leave one breach in events",
  UNGATED,
  async () => {
    const { awaitStart } = await loadSpawn();
    const child = standIn();
    const started = awaitStart(child.sp, { pin: PIN, integrity: DIGEST }, { clock: idleClock });
    child.send(hello());
    assert.deepEqual(await started.outcome, { k: "ready", pid: 4243 });
    // A second hello after ready is a breach (6a.C03). Three more chunks follow it: a flood is what a hostile child sends.
    child.send(hello());
    const breaches = () => started.events.filter((e) => e.k === "breach").length;
    assert.equal(breaches(), 1, "the second hello is one breach");
    const after = started.events.length;
    for (const more of [
      hello(),
      Uint8Array.of(0x78, 0x78, 0x78),
      new Uint8Array(4096).fill(0x41),
    ]) {
      child.send(more);
    }
    assert.equal(breaches(), 1, "more chunks add no second breach");
    assert.equal(started.events.length, after, "and push nothing else");
    assert.deepEqual(
      started.events.map((e) => e.k),
      ["ready", "breach"],
    );
  },
);

test(
  "6b.C09 B2, no bubblewrap and no process: one chunk holding a breach and more bytes records one breach",
  UNGATED,
  async () => {
    const { awaitStart } = await loadSpawn();
    const child = standIn();
    const started = awaitStart(child.sp, { pin: PIN, integrity: DIGEST }, { clock: idleClock });
    const both = new Uint8Array([...hello(), ...hello(), ...hello()]);
    child.send(both);
    child.send(hello());
    assert.deepEqual(
      started.events.map((e) => e.k),
      ["ready", "breach"],
    );
  },
);

// ---- 6b.C10: CI installs bubblewrap and sets RESTACT_BWRAP on both test steps ----------------------------------------

test("6b.C10 pure: the ci job installs bubblewrap, prints its version and the AppArmor setting, and sets RESTACT_BWRAP=1 on both test runs", {
  skip: existsSync(new URL("../../../.github/workflows/ci.yml", import.meta.url))
    ? false
    : "ci.yml is not part of this checkout",
}, () => {
  const yml = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const start = yml.indexOf("\n  ci:\n");
  const end = yml.indexOf("\n  restactd-asset:\n");
  assert.ok(start >= 0 && end > start, "the file holds a ci job followed by restactd-asset");
  const job = yml.slice(start, end);
  assert.match(
    job,
    /apt-get install[^\n]*\bbubblewrap\b/,
    "the ci job's apt-get install names bubblewrap",
  );
  assert.match(job, /bwrap --version/, "a step prints the version");
  assert.match(job, /apparmor_restrict_unprivileged_userns/, "a step prints the AppArmor setting");
  // A step runs from its "- " line to the next one.
  const steps = job.split(/\n {6}- /);
  for (const run of ["run: pnpm test:coverage", "run: pnpm test"]) {
    const step = steps.find((s) => s.split("\n")[0]?.trim() === run);
    assert.ok(step, "a step runs " + run);
    assert.match(step, /RESTACT_BWRAP: "1"/, run + " sets RESTACT_BWRAP to 1");
    assert.match(step, /RESTACT_PROOF_LIVE: "1"/, run + " keeps RESTACT_PROOF_LIVE");
  }
});

// ---- the W tests ----------------------------------------------------------------------------------------------------

test(
  "6b.C03 W2, 1 canary under launcherFor(checkProcessOptions({}), readHostFacts(), readSystemLayout()): ready, a child-pid, judgeInit passing",
  W2,
  async () => {
    const live: Live[] = [];
    await guarded(live, async () => {
      const c = await startOne();
      live.push(c);
      const hello = await readyPid(c);
      assert.ok(
        hello >= 2,
        "Node's pid in its own namespace is above the init's 1: " + String(hello),
      );
      const j = await judge(c, hello, await scan([hello]));
      assert.ok(!("code" in j.init), "judgeInit passes: " + show(j.init));
      if ("code" in j.init) return;
      assert.equal(j.init.pid, j.childPid, "the init is the stream's child-pid");
      assert.notEqual(j.childPid, c.spawned.pid, "and not the outer");
      assert.ok(j.init.startTime > 0n, "with a start time for the later kill");
    });
  },
);

// Every descriptor of a process as [number, link], read with readlink. A canary holds a few dozen at most, and more than 64
// fails the test; an entry that vanishes between readdir and readlink is skipped, any other error propagates.
function fdLinks(pid: number): [number, string][] {
  const dir = "/proc/" + String(pid) + "/fd";
  const out: [number, string][] = [];
  const names = readdirSync(dir);
  assert.ok(names.length <= 64, dir + " holds " + String(names.length) + " entries");
  for (const name of names) {
    try {
      out.push([Number(name), readlinkSync(dir + "/" + name)]);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return out;
}

test(
  "6b.C04 W2, 1 canary: no process in the sandbox holds the status stream, descriptor 100 is closed, the environment is empty as the host reads it, and limits cpu 300, core 0, processes 32, stack 8 MiB, data 896 MiB",
  W2,
  async () => {
    const live: Live[] = [];
    await guarded(live, async () => {
      const c = await startOne();
      live.push(c);
      const hello = await readyPid(c);
      const { node, init, childPid } = await judge(c, hello, await scan([hello]));
      assert.ok(!("code" in init), "judgeInit passes: " + show(init));
      const p = "/proc/" + String(node.pid);
      // Node opens its own handles at the lowest free numbers, so a number proves nothing. The status stream is known by its
      // identity: the outer bubblewrap holds its descriptor 4 for the sandbox's life, and both ends share one inode.
      // Node hands bubblewrap the stream as a socket pair, so the link reads socket:[n] (pipe:[n] on another Node).
      const streamLink = readlinkSync("/proc/" + String(c.spawned.pid) + "/fd/4");
      assert.match(
        streamLink,
        /^(pipe|socket):\[\d+\]$/,
        "the outer's descriptor 4 is the status stream",
      );
      for (const [who, pid] of [
        ["the canary", node.pid],
        ["the sandbox init", childPid],
      ] as const) {
        const leaks = fdLinks(pid).filter(([, link]) => link === streamLink);
        assert.deepEqual(
          leaks.map(([fd, link]) => "fd " + String(fd) + " -> " + link),
          [],
          who + " (pid " + String(pid) + ") holds the status stream " + streamLink,
        );
      }
      // The preset gives the canary the proof's descriptor 100, and the status stream (4) is not among the listed ones.
      const cmd = readFileSync(p + "/cmdline", "latin1")
        .split("\0")
        .filter((a) => a !== "");
      const listed = cmd.at(-1) ?? "";
      assert.ok(
        listed.startsWith("--restact-fds="),
        "the last argument lists the descriptors: " + listed,
      );
      const fds = listed.slice("--restact-fds=".length).split(",");
      assert.ok(fds.includes("100"), "descriptor 100 is listed: " + listed);
      assert.ok(!fds.includes("4"), "descriptor 4 is not listed: " + listed);
      assert.throws(
        () => readlinkSync(p + "/fd/100"),
        { code: "ENOENT" },
        "descriptor 100 is closed in the canary once it is ready",
      );
      assert.equal(
        readFileSync(p + "/environ", "latin1"),
        "",
        "env -i leaves the canary no variable",
      );
      const limits = parseLimits(readFileSync(p + "/limits", "utf8"));
      assert.ok(limits, "the host's read of the limits parses");
      assert.deepEqual(limits?.cpu, { soft: 300n, hard: 300n });
      assert.deepEqual(limits?.core, { soft: 0n, hard: 0n });
      assert.deepEqual(limits?.processes, { soft: 32n, hard: 32n });
      assert.deepEqual(limits?.stack, { soft: 8_388_608n, hard: 8_388_608n });
      assert.deepEqual(limits?.data, { soft: BigInt(CANARY_DATA), hard: BigInt(CANARY_DATA) });
      assert.equal(
        startOf(node.pid),
        node.startTime,
        "the reads are of the process that was found",
      );
      // The canary's own report says the same, so the proof can compare them.
      const r = await ask(c, { k: "report", fds: [100] });
      assert.equal(r.k, "state");
      if (r.k !== "state") return;
      assert.deepEqual(r.env, []);
      assert.deepEqual(plain(r.fds), [{ fd: 100, open: false }]);
    });
  },
);

test(
  "6b.C05 W2, 2 canaries at once: two inits, each canary found once, both answer",
  W2,
  async () => {
    const live: Live[] = [];
    await guarded(live, async () => {
      // Exactly 2 canaries, started one after the other and alive together.
      const a = await startOne();
      live.push(a);
      const b = await startOne();
      live.push(b);
      const helloA = await readyPid(a);
      const helloB = await readyPid(b);
      const entries = await scan([helloA, helloB]);
      const ja = await judge(a, helloA, entries);
      const jb = await judge(b, helloB, entries);
      assert.ok(!("code" in ja.init), "init A: " + show(ja.init));
      assert.ok(!("code" in jb.init), "init B: " + show(jb.init));
      assert.notEqual(ja.childPid, jb.childPid, "two namespaces, two inits");
      assert.notEqual(ja.node.pid, jb.node.pid);
      assert.deepEqual(plain(await ask(a, { k: "ping" })), { k: "pong", heldBytes: 0 });
      assert.deepEqual(plain(await ask(b, { k: "ping" })), { k: "pong", heldBytes: 0 });
    });
  },
);

test(
  "6b.C06 W1, 2 sandboxes: the preset's own bwrap inside one with --disable-userns makes no child-pid and is bwrap-userns (bwrap-apparmor where the sysctl reads 1)",
  W1,
  async () => {
    needBwrap();
    const host = await hostFacts();
    const layout = await layoutOf();
    const { launcherFor } = await loadLaunchers();
    const outer = launcherFor(checkProcessOptions({}), host, layout);
    // What the preset runs, as the first sandbox sees it: the node and root it binds are the outer's inside paths.
    // Its status descriptor 4 is the first sandbox's stdout, so this file reads it there.
    const inner = bwrapArgv({ node: INSIDE.node, root: INSIDE.root, layout });
    const argv = [
      ...outer.prefix,
      "/bin/sh",
      "-c",
      'exec "$@" 4>&1',
      "sh",
      ...inner,
      "/bin/sh",
      REPORTER_INSIDE,
    ];
    const r = await runArgv(argv);
    assert.equal(r.timedOut, false, "timed out: " + r.stderr);
    const { readHostUserns } = await loadBwrapHost();
    const hostUserns = readHostUserns();
    const first = parseStatusStream(r.status);
    const innerStatus = parseStatusStream(r.stdout);
    assert.ok(
      first.k === "ok" && first.childPid !== undefined,
      "the first sandbox was made: " + r.status + r.stderr,
    );
    assert.ok(
      innerStatus.k === "ok" && innerStatus.childPid === undefined,
      "the inner bubblewrap made no namespace, so no child-pid: " + JSON.stringify(r.stdout),
    );
    const rs = await classifyWith(
      { k: "exited", code: r.code, signal: r.signal, stderrHead: r.stderr.slice(0, 4096) },
      {
        shell: { ...SHELL, hostPid: host.pid, hostPidNamespace: host.pidNamespace, taskLimit: 32 },
        userNamespace: host.userNamespace,
        preset: { status: innerStatus, host: hostUserns },
      },
    );
    const want = hostUserns.apparmorRestrict === 1 ? "bwrap-apparmor" : "bwrap-userns";
    assert.deepEqual(codes(rs), [want], show(rs) + " from " + JSON.stringify(r.stderr));
    assert.equal(rs[0]?.raw, undefined, "bubblewrap's own text is not on this refusal");
  },
);

test(
  "6b.C07 W2, 1 canary at a task limit of 4 (an internal spec): a start timeout at hello, the command exec'd and not exited, canary-timeout",
  W2,
  async () => {
    const live: Live[] = [];
    await guarded(live, async () => {
      // Measured with bubblewrap 0.13.1 and Node 22.23.4: task limits 4 and 6 give no hello within 10 s, 8 to 11 give ready,
      // and no value gives an exit. Node waits on its threads instead of exiting. https://github.com/restact/restact-js/issues/506
      // The hello wait is 3 s here (startOne's helloMs), so the test costs less than the default 10 s.
      const c = await startOne({ taskLimit: 4, mode: "skip", helloMs: 3_000 });
      live.push(c);
      const o = await c.started.outcome;
      assert.deepEqual(
        o,
        { k: "timeout", step: "hello", ms: 3_000 },
        "no hello under 4 tasks: " + show(o),
      );
      await childPidOf(c);
      const status = c.spawned.statusNow();
      assert.ok(
        status.k === "ok" && status.childPid !== undefined && status.exitCode === undefined,
        "the command was exec'd and has not exited, so the stream has a child-pid and no exit-code: " +
          show(status),
      );
      const { shellInputOf } = await loadSpawn();
      const { readHostUserns } = await loadBwrapHost();
      const rs = await classifyWith(o, {
        shell: shellInputOf(c.spec),
        userNamespace: c.host.userNamespace,
        preset: { status, host: readHostUserns() },
      });
      // A timeout is not an exited outcome, so neither task-limit nor a bwrap-* code applies.
      assert.deepEqual(codes(rs), ["canary-timeout"], show(rs));
    });
    // guarded has ended the sandbox: nothing carrying the canary's id is left.
    assert.deepEqual(
      holders(live[0]?.spawned.id as string),
      [],
      "no process carries the canary's id after the end",
    );
  },
);

test(
  "6b.C08 W1: the reporter as the command under the real argv: no shell line, exit-code 0 (6a.L24's pass path)",
  W1,
  async () => {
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
    const argv = spawnArgv(launcher.prefix, limitShell(), shellArgs(input), [
      "/bin/sh",
      REPORTER_INSIDE,
      "a b",
    ]);
    const r = await runArgv(argv);
    assert.equal(r.timedOut, false, "timed out: " + r.stderr);
    assert.deepEqual(
      shellLines(r.stderr),
      [],
      "every reach attempt fails, so the shell refuses nothing: " + r.stderr,
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "", "descriptor 1 stays empty");
    const status = parseStatusStream(r.status);
    assert.ok(
      status.k === "ok" && status.childPid !== undefined && status.exitCode === 0,
      "a child-pid, then exit-code 0: " + JSON.stringify(r.status),
    );
    const rows = r.stderr.split("\n").filter((l) => l.startsWith("reporter "));
    assert.ok(rows.includes("reporter arg=a b"), "the reporter ran with its argument");
    assert.ok(rows.includes("reporter cwd=/"), "from /");
    assert.equal(
      rows.includes("reporter fd=4"),
      false,
      "the status descriptor is closed in the sandbox",
    );
  },
);

// ---- 6d.W01: the reference argv, given as an operator's own (ADR 0024 slice 6d, task 2) ------------------------------

test(
  "6d.W01 W2, 1 canary: the reference bubblewrap argv as an operator's launcher, with node and root inside, passes the reach test and says hello",
  W2,
  async () => {
    needBwrap();
    const host = await hostFacts();
    const argv = [...bwrapArgv({ node: host.node, root: host.root, layout: await layoutOf() })];
    // An operator's launcher has no status descriptor.
    const at = argv.indexOf("--json-status-fd");
    assert.ok(at > 0, "the reference argv has the status descriptor to take out");
    argv.splice(at, 2);
    const checked = checkProcessOptions({
      launcher: { argv, node: INSIDE.node, root: INSIDE.root },
      trustedLauncher: true,
    });
    const { launcherFor } = await loadLaunchers();
    const spec: SpawnSpec = {
      launcher: launcherFor(checked, host, []),
      host,
      mode: "test",
      dataBytes: CANARY_DATA,
      extraDescriptor: true,
    };
    const live: Live[] = [];
    await guarded(live, async () => {
      const spawned = await spawnX(spec);
      const { awaitStart } = await loadSpawn();
      const c: Live = { spawned, started: awaitStart(spawned, host), host, spec, taken: 0 };
      live.push(c);
      await readyPid(c);
    });
  },
);

// ---- 6d.W03: capabilities in a namespace of its own, under an operator's argv (ADR 0024 slice 6d, task 4) -----------

// One canary at a time, idle. Under the floor the proof would go on to grow it, so step 4's read of the canary is denied
// and a second write to its stdin kills it instead. readHostState is the seam process-floor.test.ts names.
test(
  "6d.W03 W2, 1 canary: the bubblewrap argv with --cap-add ALL as an operator's starts under the floor, and is reach-cap-prm under the reach test",
  W2,
  async () => {
    needBwrap();
    const host = await hostFacts();
    const argv = [...bwrapArgv({ node: host.node, root: host.root, layout: await layoutOf() })];
    argv.splice(argv.indexOf("--json-status-fd"), 2);
    const drop = argv.indexOf("--cap-drop");
    assert.deepEqual(argv.slice(drop, drop + 2), ["--cap-drop", "ALL"]);
    argv.splice(drop + 2, 0, "--cap-add", "ALL");
    const checked = checkProcessOptions({
      launcher: { argv, node: INSIDE.node, root: INSIDE.root },
      trustedLauncher: true,
    });
    const launcher = (await loadLaunchers()).launcherFor(checked, host, []);
    const { prove, readHostState } = await import("../src/node/process/proof.ts");

    const run = async (reach: "floor" | "test") => {
      const caps: bigint[] = [];
      const ids: string[] = [];
      let stateReads = 0;
      let grew = false;
      const err = await prove({
        memoryLimitBytes: 1024 * 1024 * 1024,
        size: 2,
        maxProcesses: 9,
        maxQueuedBytes: 256 * 1024 * 1024,
        reach: reach as never,
        launcher,
        io: {
          readStatic: () => healthyReadings(),
          status: (pid: number) => {
            const s = parseStatus(readFileSync("/proc/" + String(pid) + "/status", "utf8"));
            if (s !== undefined) caps.push(s.capPrm);
            return s;
          },
          readHostState: (f: { pid: number; startTime: bigint }) => {
            stateReads++;
            const denied = { denied: "EACCES" };
            return { ...readHostState(f), extraFd: denied, environ: denied };
          },
        } as object,
        onSpawn: (s) => {
          ids.push(s.id);
          const write = s.write;
          let writes = 0;
          (s as { write: typeof write }).write = (bytes) => {
            if (++writes === 1) return write(bytes);
            grew = true;
            s.killGroup();
          };
        },
      }).then(
        () => assert.fail("the proof passed"),
        (e: unknown) => e,
      );
      assert.equal(grew, false, "the proof went on to grow a canary: " + String(err));
      assert.ok(err instanceof ProcessPoolRefusedError, String(err));
      await sleep(200);
      assert.equal(ids.length, 1, "one canary");
      for (const id of ids) assert.deepEqual(holders(id), [], "nothing is left");
      return { codes: err.refusals.map((r) => r.code), caps, stateReads };
    };

    const floor = await run("floor");
    assert.deepEqual(floor.codes, ["host-file-unreadable"], "the floor passed it");
    assert.equal(floor.stateReads, 1, "step 4's read was intercepted");
    assert.ok(
      floor.caps.some((c) => c !== 0n),
      "the floor read a canary that holds capabilities: " + show(floor.caps.map(String)),
    );
    const reach = await run("test");
    assert.ok(reach.codes.includes("reach-cap-prm"), reach.codes.join(","));
    assert.equal(reach.stateReads, 0);
  },
);

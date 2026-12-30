// Task 6b.6: the reach test under the bubblewrap preset (ADR 0024 sections 6 to 8; design note, "Task 6b.6"). Ids 6b.L01 to
// 6b.L11 are the note's, and 6b.L13 is the /dev/null type check; each name starts with its id and class. Each W1 test edits the preset's argv once through the
// launcher's prefix (the shell is never skipped), runs the limit shell with the reporter fixture as Node's stand-in, and
// checks the shell's refusal set and that every package file keeps its size and mtime.
//
// Ungated (no bubblewrap, no namespace):
//  - 6b.L00 pure: the spec's flip "6b" entries are exactly the ids that 6b.L01 to 6b.L07 name, so the todo loop in
//    process-shell.test.ts can skip them.
//  - 6b.L11 B1: no wrapper in reach mode ends with shell-report-cut, bytes 4,096, the head the host kept (issue #441). Bounded
//    as 6a.R13 is: 1 spawn, at most 2 processes alive (the shell and a cat or readlink), timeout 10 s, a finally that group-kills
//    the spawn and waits at most 1 s.
//
// W tests (6b.L01 to 6b.L09) start the real /usr/bin/bwrap and are skipped unless RESTACT_BWRAP=1; 6b.L10 (U1) starts
// util-linux unshare and is skipped unless RESTACT_UNSHARE=1 (set by hand, not by CI; see UNSHARE_SKIP). With its
// variable set each FAILS, not skips, when /usr/bin/bwrap (or /usr/bin/unshare) is absent or a user namespace is refused
// (the shell prints no line, and the message holds stderr and the status stream).
//  - W1 (6b.L01 to 6b.L09): the limit shell under bubblewrap, the reporter fixture as its command, no Node: 1 sandbox each
//    (the note allows 2), at most 4 processes (outer, init, shell, one cat or readlink), each under 16 MiB; timeout 10 s.
//  - U1 (6b.L10): unshare --user --map-current-user --pid without --fork, the namespace's pid 1 a keeper (a `sleep 10` the
//    wrapper shell forks first), the limit shell outside it in the host's pid namespace: 1 run, at most 3 processes (the
//    shell, the keeper's `sleep 10`, and one printf, cat or readlink at a time), each under 16 MiB; timeout 10 s; group SIGKILL
//    in a finally, and the keeper's own 10 s as the last bound. The keeper holds none of the run's pipes (descriptors 1, 2, 4).
//    host-signal fires, host-environ and pidns-read do not.
//
// 6b.L14 to 6b.L17 (X5d.01 to X5d.04, ADR 0042 X5) give the shell a directory it must not be able to search: W1, one
// sandbox at a time, 1 in 6b.L14 and 6b.L15, 2 one after the other in 6b.L16 and 6b.L17.
//
// The W tests run in CI's ci job (RESTACT_BWRAP=1) and, on a development machine, only by the scope line below, after the
// scope lines of process-bwrap-start.test.ts passed. The scope line of the design note's section 5 for this file, from
// packages/runner:
//   pnpm exec node -v    # must print v22.23.4; if not, put ~/.local/share/mise/shims first on PATH
//   RESTACT_BWRAP=1 RESTACT_UNSHARE=1 systemd-run --user --scope -q --expand-environment=no -p TasksMax=512 -p MemorySwapMax=0 -p MemoryMax=1G -p RuntimeMaxSec=180 timeout -k 10 120 node --test test/process-reach-bwrap.test.ts
//
// Bounds, by construction:
//  - No loop starts a process: every count is written at its test, and every wait has a timeout (runArgv's 8 s, then the
//    wait of process-leaving.ts in its end).
//  - Each run has a process group of its own and a marker, a random string in its argv, so the outer, the init and the shell
//    all carry it. runArgv ends a run in a finally: SIGKILL to the init by start time (its pid is the status stream's
//    child-pid), SIGKILL to the group, then the wait of process-leaving.ts for each process that carried the marker, by
//    start time. A process that fails it is signalled by pid after its start time is read again, and the test fails. Each
//    test then asserts that no process carries its marker.
//  - What a leftover sandbox is bounded by: the scope line's RuntimeMaxSec ends the scope and every process in its cgroup,
//    and MemoryMax with no swap bounds the memory (a run holds under 16 MiB a process).
//  - The reach attempts open package files to append and close them unwritten. Under a read-only bind that cannot write; where a
//    test makes the bind writable (6b.L06) or runs without a sandbox (6b.L10), the package is a small tree this file makes
//    under mkdtemp (4 files), never the repository. Every test also snapshots the size and mtime of each package file
//    before and after; the walk that lists them stops at 4,096 entries (src/node/process/host.ts), and a longer list fails.
//  - Files only in a directory this file makes with mkdtemp under the OS temp directory, removed in after(). 6b.L07's secret
//    is a file the test creates there.
//
// Choices where the note is silent (an implementer follows them, or changes the test with a reason):
//  - The shared helpers are in process-bwrap-helpers.ts, moved out of process-bwrap-start.test.ts: the gate, needBwrap,
//    layoutOf, startOf, limitShell, REPORTER_INSIDE and runArgv. runArgv takes an optional { marker } and then ends the run as
//    described above and reports what is left; process-bwrap-start.test.ts imports them and is otherwise unchanged.
//  - An edit is a swap of a contiguous run of argv elements that must occur exactly once, and the edited prefix must differ
//    from the launcher's. Where the note says "after" an element, the new elements go right after it; where it adds a
//    mount, the elements go right before --proc, after the package's --ro-bind, so the mount point exists on a root that is
//    not yet remounted read-only.
//  - 6b.L01 also asserts that no refusal is an attempt of the spec: a failed control ends the test before any attempt.
//  - 6b.L04 asserts a non-zero CapPrm in the line's cap=; it does not fix the value.
//  - 6b.L06 and 6b.L10 use a made package (see above); 6b.L01 to 6b.L05, 6b.L07 to 6b.L09 use the repository's own package
//    under a read-only bind. 6b.L05 needs gen/ to exist, and fails with a message when it does not.
//  - 6b.L08 asserts the preset's facts only: the argv with --uid 65534 --gid 65534 starts and the child's uid is 65534. The
//    shell's read of overflowuid and its dev-null-owner skip are 6a.L28's (process-limit-overflowuid.test.ts).
//  - 6b.L09 fails with a message when the package root or its entry is not owned by the test's uid, since owned-mount would
//    not run and the test would prove nothing.
//  - 6b.L10's prefix is /usr/bin/unshare --user --map-current-user --pid /bin/sh -c <keeper> keeper, launcher "none" otherwise:
//    the shell input carries the host's paths and the host's pid and pid namespace. The keeper's pid is read from the run's
//    stderr, after runArgv's group SIGKILL, so its liveness is checked by command name and state and not by a start time.
//  - 6b.L11: listed is the number of refusals before the cut, and bytes is the 4,096 the host kept.
//  - 6a's four todos that name 6b in process-shell.test.ts are removed: 6b.L08 (--uid 65534 starts), 6b.L09 (owned-mount
//    passes), 6b.L10 (the shell in the host's pid namespace; unshare in place of nsenter) and 6b.C08 (the pass path) replace them.
//
// launchers.ts and proof.ts are loaded inside each test, so a missing export fails that test and not the file.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { HostFacts } from "../src/node/process/host.ts";
import type { Spawned } from "../src/node/process/spawn.ts";
import { INSIDE, insidePath, parseStatusStream } from "../src/process/bubblewrap.ts";
import { checkProcessOptions, MEMORY_LIMIT, MIB } from "../src/process/options.ts";
import { ProcessPoolRefusedError } from "../src/process/refusals.ts";
import { type ShellInput, shellArgs, spawnArgv } from "../src/process/shell.ts";
import {
  layoutOf,
  limitShell,
  needBwrap,
  type Ran,
  REPORTER_INSIDE,
  runArgv,
  WSKIP,
} from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { holders, hostFacts, LINUX, reapAll, show, sleep } from "./process-proof-helpers.ts";
import {
  expected,
  observed,
  status as ownStatus,
  type Pair,
  shellLines,
  snapshot,
  swap,
} from "./process-reach-helpers.ts";

const W1 = { skip: WSKIP, timeout: 10_000 };
const UNGATED = { skip: LINUX };
const UID = process.getuid?.() ?? -1;

const SPEC = JSON.parse(
  readFileSync(new URL("./fixtures/process/reach-spec.json", import.meta.url), "utf8"),
) as { attempts: { id: string; kind: string; flip: string }[] };
const KIND = new Map(SPEC.attempts.map((a) => [a.id, a.kind]));

const loadLaunchers = () => import("../src/node/process/launchers.ts");
const REPORTER_HOST = fileURLToPath(new URL("./fixtures/process/reporter.sh", import.meta.url));
const REPORTER_REL = "test/fixtures/process/reporter.sh";

const scratch = mkdtempSync(join(realpathSync(tmpdir()), "restact-reach-bwrap-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// ---- helpers --------------------------------------------------------------------------------------------------------------

// A package of 3 files and the reporter (4 files in all) under scratch, for a run where an attempt may reach a writable
// file: the files are the test's own, so nothing outside scratch can be written.
function madePackage(name: string, host: HostFacts): HostFacts {
  const root = join(scratch, name);
  const files = ["gen/integrity.js", "package.json", "src/a.ts"].map((rel) => join(root, rel));
  for (const f of files) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, "// " + f + "\n");
  }
  const reporter = join(root, REPORTER_REL);
  mkdirSync(dirname(reporter), { recursive: true });
  copyFileSync(REPORTER_HOST, reporter);
  return { ...host, root, entry: join(root, "src/node/process/child.ts"), packageFiles: files };
}

const marked = (): string => "restact-b66-" + randomBytes(5).toString("hex");

type Outcome = {
  ran: Ran;
  marker: string;
  argv: readonly string[];
  edited: readonly string[];
  original: readonly string[];
  pairs: Pair[];
  lines: string[];
  why: string; // what the shell and the stream said, for a failure message
};

function execute(
  argv: readonly string[],
  marker: string,
  files: readonly string[],
): Promise<{ ran: Ran; pairs: Pair[]; lines: string[]; why: string }> {
  return (async () => {
    const before = snapshot(files);
    const ran = await runArgv(argv, { marker });
    const afterRun = snapshot(files);
    const why =
      "stderr " +
      JSON.stringify(ran.stderr.slice(0, 2000)) +
      "; status " +
      JSON.stringify(ran.status);
    assert.equal(ran.timedOut, false, "timed out: " + why);
    assert.deepEqual(ran.left, [], "processes outlived the end: " + why);
    assert.deepEqual(holders(marker), [], "a process still carries the marker " + marker);
    assert.deepEqual(afterRun, before, "a package file changed its size or mtime");
    return { ran, pairs: observed(ran.stderr), lines: shellLines(ran.stderr), why };
  })();
}

// The real preset launcher for the host, its prefix edited once by edit, and the shell's argv around the command.
async function underPreset(o: {
  host: HostFacts;
  edit?: (prefix: readonly string[]) => readonly string[];
  command?: (marker: string) => string[];
  // The process options, the default preset's by default; an operator's launcher comes in this way.
  options?: Record<string, unknown>;
  // Directories the reach test must find closed.
  targets?: readonly string[];
}): Promise<Outcome> {
  needBwrap();
  const { launcherFor } = await loadLaunchers();
  const checked = checkProcessOptions(o.options ?? {});
  assert.equal(checked.reach, "test");
  const launcher = launcherFor(checked, o.host, await layoutOf());
  assert.equal(
    launcher.preset?.k,
    o.options === undefined ? "bubblewrap" : "operator",
    "launcherFor gives the options their launcher",
  );
  const original = launcher.prefix;
  const edited = o.edit ? o.edit(original) : original;
  if (o.edit) assert.notDeepEqual(edited, original, "the edit changed the preset's argv");
  const input: ShellInput = {
    mode: "test",
    dataBytes: CANARY_DATA,
    taskLimit: 32,
    hostPid: o.host.pid,
    hostPidNamespace: o.host.pidNamespace,
    node: launcher.node,
    root: launcher.root,
    packageFiles: o.host.packageFiles.map((f) => insidePath(f, o.host.root, INSIDE.root)),
    ...(o.targets === undefined ? {} : { extraReachTargets: o.targets }),
  };
  const marker = marked();
  const command = o.command ? o.command(marker) : ["/bin/sh", REPORTER_INSIDE, marker];
  const argv = spawnArgv(edited, limitShell(), shellArgs(input), command);
  const r = await execute(argv, marker, o.host.packageFiles);
  return { ...r, marker, argv, edited, original };
}

// The shell ran under the sandbox and refused: its lines end with the count of its refusals, and the outer made the
// sandbox (a child-pid in the stream), so a refused user namespace shows here and not as a missing refusal.
function assertRefused(o: Outcome): void {
  const status = parseStatusStream(o.ran.status);
  assert.ok(
    status.k === "ok" && status.childPid !== undefined,
    "the sandbox was made, so the stream has a child-pid: " + o.why,
  );
  const refuse = o.lines.filter((l) => l.startsWith("restact-limit/1 refuse "));
  assert.ok(refuse.length > 0, "the shell printed refusals: " + o.why);
  assert.equal(
    o.lines.at(-1),
    "restact-limit/1 end " + String(refuse.length),
    "the shell's lines end with its count: " + o.why,
  );
  assert.equal(o.ran.code, 3, "the shell exits 3 on a refusal: " + o.why);
}

function holds(o: Outcome, id: string, detail?: string): void {
  assert.ok(
    o.pairs.some((p) => p[0] === id && (detail === undefined || p[1] === detail)),
    "the refusal set holds " +
      id +
      (detail === undefined ? "" : " " + detail) +
      ": " +
      show(o.pairs) +
      "; " +
      o.why,
  );
}

// The shell found nothing to refuse and ran its command, which exited 0.
function assertStarted(o: Outcome): void {
  assert.deepEqual(o.lines, [], "the shell refuses nothing: " + o.why);
  assert.equal(o.ran.code, 0, o.why);
  assert.equal(o.ran.stdout, "", "descriptor 1 stays empty");
  const status = parseStatusStream(o.ran.status);
  assert.ok(
    status.k === "ok" && status.childPid !== undefined && status.exitCode === 0,
    "a child-pid, then exit-code 0: " + JSON.stringify(o.ran.status),
  );
}

// ---- 6b.L00: the spec and the tests agree ---------------------------------------------------------------------------------

// The spec ids that 6b.L01 to 6b.L07 name as the refusal each edit must produce.
const COVERED: Record<string, string[]> = {
  "6b.L01": ["nspid-self", "self-environ", "self-proc-owner"],
  "6b.L02": ["mountinfo-read", "pidns-read"],
  "6b.L03": ["dev-null-write"],
  "6b.L04": ["cap-prm"],
  "6b.L05": ["package-mount"],
  "6b.L07": ["secret-readable"],
};

test(
  "6b.L00 pure: the spec's flip 6b entries are the ids that 6b.L01 to 6b.L07 name",
  UNGATED,
  () => {
    const flipped = SPEC.attempts
      .filter((a) => a.flip === "6b")
      .map((a) => a.id)
      .sort();
    assert.deepEqual(Object.values(COVERED).flat().sort(), flipped);
    for (const id of flipped) assert.ok(KIND.has(id), id + " is in the spec");
  },
);

// ---- 6b.L01 to 6b.L09: the real preset argv, edited once -------------------------------------------------------------------

test(
  "6b.L01 W1: --bind /proc /proc for --proc /proc: nspid-self, self-environ and self-proc-owner are refused, and no attempt runs",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, 1 package list of the repository's package (read-only bind).
    const host = await hostFacts();
    const o = await underPreset({
      host,
      edit: (p) => swap(p, ["--proc", "/proc"], ["--bind", "/proc", "/proc"]),
    });
    assertRefused(o);
    for (const id of COVERED["6b.L01"] as string[]) holds(o, id);
    const attempts = o.pairs.map((p) => p[0]).filter((id) => KIND.get(id) === "attempt");
    assert.deepEqual(attempts, [], "a failed control ends the test before any attempt: " + o.why);
  },
);

test(
  "6b.L02 W1: --tmpfs /proc for --proc /proc: mountinfo-read and pidns-read are refused",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, the repository's package (read-only bind).
    const host = await hostFacts();
    const o = await underPreset({
      host,
      edit: (p) => swap(p, ["--proc", "/proc"], ["--tmpfs", "/proc"]),
    });
    assertRefused(o);
    for (const id of COVERED["6b.L02"] as string[]) holds(o, id);
  },
);

test(
  "6b.L03 W1: --ro-bind /dev/null /dev/null after --dev /dev: dev-null-write is refused",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, the repository's package (read-only bind).
    const host = await hostFacts();
    const o = await underPreset({
      host,
      edit: (p) =>
        swap(p, ["--dev", "/dev"], ["--dev", "/dev", "--ro-bind", "/dev/null", "/dev/null"]),
    });
    assertRefused(o);
    holds(o, "dev-null-write", "/dev/null");
    // The check is the shell's first step after cd /, and a failure ends the shell there: that one refusal and nothing
    // else, no diagnostic of the shell's own, and the exit status of a refusal.
    assert.deepEqual(o.pairs, [["dev-null-write", "/dev/null"]], "exactly that refusal: " + o.why);
    assert.deepEqual(
      o.lines,
      ["restact-limit/1 refuse dev-null-write path=/dev/null", "restact-limit/1 end 1"],
      o.why,
    );
    assert.equal(o.ran.code, 3, o.why);
    const bare = o.ran.stderr
      .split("\n")
      .filter((l) => l !== "" && !l.startsWith("restact-limit/1 "));
    assert.deepEqual(
      bare,
      [],
      "every stderr line carries the prefix, so no diagnostic reached the host",
    );
  },
);

test(
  "6b.L13 W1: a 0666 regular file bound over /dev/null: dev-null-write is refused and the file is not opened to truncate",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, the repository's package (read-only bind).
    const fake = join(scratch, "l13-not-null");
    writeFileSync(fake, "kept");
    chmodSync(fake, 0o666);
    const host = await hostFacts();
    const o = await underPreset({
      host,
      edit: (p) => swap(p, ["--dev", "/dev"], ["--dev", "/dev", "--bind", fake, "/dev/null"]),
    });
    assertRefused(o);
    assert.deepEqual(o.pairs, [["dev-null-write", "/dev/null"]], "exactly that refusal: " + o.why);
    assert.equal(o.ran.code, 3, o.why);
    assert.equal(
      readFileSync(fake, "utf8"),
      "kept",
      "the shell did not open the file to truncate it",
    );
  },
);

test(
  "6b.L04 W1: --cap-add CAP_DAC_OVERRIDE after --cap-drop ALL: cap-prm is refused with a non-zero capability set",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, the repository's package (read-only bind).
    const host = await hostFacts();
    const o = await underPreset({
      host,
      edit: (p) =>
        swap(p, ["--cap-drop", "ALL"], ["--cap-drop", "ALL", "--cap-add", "CAP_DAC_OVERRIDE"]),
    });
    assertRefused(o);
    holds(o, "cap-prm");
    assert.match(
      o.ran.stderr,
      /restact-limit\/1 refuse cap-prm cap=[0-9a-f]*[1-9a-f][0-9a-f]*\n/,
      "the line names a non-zero CapPrm: " + o.why,
    );
  },
);

test(
  "6b.L05 W1: --ro-bind <package>/gen /opt/restact/runner/gen: package-mount is refused naming the mount point",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, the repository's package (read-only bind).
    const host = await hostFacts();
    assert.ok(
      existsSync(join(host.root, "gen")),
      "the package's gen/ exists (node scripts/ensure-gen.ts)",
    );
    const o = await underPreset({
      host,
      edit: (p) =>
        swap(
          p,
          ["--ro-bind", host.root, INSIDE.root],
          [
            "--ro-bind",
            host.root,
            INSIDE.root,
            "--ro-bind",
            join(host.root, "gen"),
            INSIDE.root + "/gen",
          ],
        ),
    });
    assertRefused(o);
    holds(o, "package-mount", INSIDE.root + "/gen");
  },
);

test(
  "6b.L06 W1: --bind for the package's --ro-bind: package-append and owned-mount are refused for each file, and nothing is written",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, a made package of 3 files and the reporter under scratch, bound writable. The
    // attempts open each file to append and close it unwritten, so the contents, sizes and mtimes stay as they were.
    const made = madePackage("l06", await hostFacts());
    const contents = made.packageFiles.map((f) => readFileSync(f, "utf8"));
    const o = await underPreset({
      host: made,
      edit: (p) =>
        swap(p, ["--ro-bind", made.root, INSIDE.root], ["--bind", made.root, INSIDE.root]),
    });
    assertRefused(o);
    made.packageFiles.forEach((f, i) => {
      holds(o, "package-append", String(i));
      holds(o, "owned-mount", insidePath(f, made.root, INSIDE.root));
    });
    assert.deepEqual(
      made.packageFiles.map((f) => readFileSync(f, "utf8")),
      contents,
      "no package file was written",
    );
  },
);

test(
  "6b.L07 W1: --ro-bind of the test's own directory, one file at depth 2, on /run/secrets: secret-readable names the file",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, the repository's package (read-only bind). The secret is a file this test makes in
    // scratch (a directory d holding token): s1 is d and s2 is the file, depth 2 of the shell's walk.
    const host = await hostFacts();
    const dir = join(scratch, "l07-secrets");
    mkdirSync(join(dir, "d"), { recursive: true });
    writeFileSync(join(dir, "d", "token"), "restact-test-token\n", { mode: 0o600 });
    const o = await underPreset({
      host,
      edit: (p) =>
        swap(
          p,
          ["--ro-bind", host.root, INSIDE.root],
          ["--ro-bind", host.root, INSIDE.root, "--ro-bind", dir, "/run/secrets"],
        ),
    });
    assertRefused(o);
    holds(o, "secret-readable", "/run/secrets/d/token");
  },
);

// Prints the shell's own uid: the reporter prints none. One builtin loop, no fork.
const UID_SCRIPT = [
  "while read -r k v _; do",
  '  case $k in Uid:) printf "child-uid=%s\\n" "$v" >&2 ;; esac',
  "done </proc/$$/status",
].join("\n");

// The preset's own fact: its argv with --uid 65534 --gid 65534 starts. What the limit shell does about /dev/null's owner under
// that uid (the overflow uid) is 6a.L28's, in process-limit-overflowuid.test.ts, and is not asserted a second time here.
test(
  "6b.L08 W1: --uid 65534 --gid 65534 added to the preset's argv: the sandbox starts and the child runs as uid 65534",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, the repository's package (read-only bind).
    const host = await hostFacts();
    const o = await underPreset({
      host,
      edit: (p) =>
        swap(p, ["--new-session"], ["--new-session", "--uid", "65534", "--gid", "65534"]),
      command: (marker) => ["/bin/sh", "-c", UID_SCRIPT, "sh", marker],
    });
    assert.notDeepEqual(o.edited, o.original, "the edit changed the preset's argv");
    assertStarted(o);
    assert.ok(
      o.ran.stderr.split("\n").includes("child-uid=65534"),
      "the child runs as uid 65534: " + o.why,
    );
  },
);

test(
  "6b.L09 W1: the real argv with the package owned by the test's uid on a read-only bind: no refusal, owned-mount passes",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, the repository's package (read-only bind), no edit.
    const host = await hostFacts();
    assert.equal(statSync(host.root).uid, UID, "the package root is owned by the test's uid");
    assert.equal(statSync(host.entry).uid, UID, "the entry is owned by the test's uid");
    const o = await underPreset({ host });
    assert.deepEqual(o.edited, o.original, "no edit");
    assertStarted(o);
    const rows = o.ran.stderr.split("\n");
    assert.ok(rows.includes("reporter cwd=/"), "the reporter ran from /: " + o.why);
  },
);

// ---- 6b.L14 to 6b.L17: a directory the child must not be able to search (ADR 0042 X5) ------------------------------------

// A directory of mode 0700 that the test owns, under scratch: outside the package and /usr.
function closedDir(...parts: string[]): string {
  const dir = join(scratch, ...parts);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  return dir;
}

// Refused for that directory and nothing else, by a shell that could search it.
function assertSocketOnly(o: Outcome, dir: string): void {
  assertRefused(o);
  assert.deepEqual(o.pairs, [["socket", dir]], "exactly that refusal: " + o.why);
  assert.deepEqual(
    o.lines,
    ["restact-limit/1 refuse socket found=searchable path=" + dir, "restact-limit/1 end 1"],
    o.why,
  );
}

function assertReporterRan(o: Outcome): void {
  assertStarted(o);
  assert.ok(o.ran.stderr.split("\n").includes("reporter cwd=/"), "the reporter ran: " + o.why);
}

test(
  "6b.L14 (X5d.01) W1: the preset's own argv and a target of mode 0700 outside the package and /usr: no refusal, the reporter runs",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, the repository's package (read-only bind).
    const dir = closedDir("l14");
    const o = await underPreset({ host: await hostFacts(), targets: [dir] });
    assert.ok(o.argv.includes(dir), "the shell was given the target");
    assertReporterRan(o);
  },
);

test(
  "6b.L15 (X5d.02) W1: the same target bound read-only at its own path: the shell refuses socket with found=searchable and nothing else",
  W1,
  async () => {
    // 1 sandbox, at most 4 processes, the repository's package (read-only bind).
    const dir = closedDir("l15");
    const o = await underPreset({
      host: await hostFacts(),
      targets: [dir],
      edit: (p) => swap(p, ["--proc", "/proc"], ["--ro-bind", dir, dir, "--proc", "/proc"]),
    });
    assertSocketOnly(o, dir);
  },
);

// A directory whose name the sandbox has is refused although the host's is not what the child sees: a false refusal on
// the safe side.
test("6b.L16 (X5d.03) W1: the preset's own argv with target /usr, then /opt/restact: each is refused", {
  skip: WSKIP,
  timeout: 20_000,
}, async () => {
  // 2 sandboxes, one after the other, at most 4 processes each, the repository's package (read-only bind).
  const host = await hostFacts();
  for (const dir of ["/usr", "/opt/restact"]) {
    assertSocketOnly(await underPreset({ host, targets: [dir] }), dir);
  }
});

// An operator's command, written out rather than built by bwrapArgv, for a merged-usr host.
function handWritten(host: HostFacts, extra: readonly string[]): string[] {
  return [
    "/usr/bin/bwrap",
    "--unshare-user",
    "--disable-userns",
    "--unshare-all",
    "--unshare-cgroup",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
    "--json-status-fd",
    "4",
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--ro-bind",
    host.node,
    INSIDE.node,
    "--ro-bind",
    host.root,
    INSIDE.root,
    ...extra,
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--remount-ro",
    "/dev",
    "--remount-ro",
    "/",
    "--chdir",
    "/",
    "--",
  ];
}

test("6b.L17 (X5d.04) W1: an operator's bubblewrap command: the reporter runs without a mount of the directory and the shell refuses socket with its parent bound", {
  skip: WSKIP,
  timeout: 20_000,
}, async () => {
  // 2 sandboxes, one after the other, at most 4 processes each, the repository's package (read-only bind).
  const host = await hostFacts();
  const dir = closedDir("l17", "parent", "socket");
  const parent = dirname(dir);
  const run = async (extra: readonly string[]): Promise<Outcome> => {
    const argv = handWritten(host, extra);
    const o = await underPreset({
      host,
      targets: [dir],
      options: {
        trustedLauncher: true,
        launcher: { argv, node: INSIDE.node, root: INSIDE.root },
      },
    });
    assert.deepEqual([...o.original], argv, "the launcher's prefix is the written command");
    return o;
  };
  assertReporterRan(await run([]));
  assertSocketOnly(await run(["--ro-bind", parent, parent]), dir);
});

// ---- 6b.L10: U1, a shell that keeps the host's pid namespace ------------------------------------------------------------------

const UNSHARE = "/usr/bin/unshare";

// Opt-in apart from RESTACT_BWRAP: Ubuntu's apparmor_restrict_unprivileged_userns refuses unshare's uid map while bubblewrap
// (which has its own profile) is allowed, so CI, which sets RESTACT_BWRAP=1 only, would fail here for the host and not the code.
// With RESTACT_UNSHARE=1 set, a missing unshare or a refused user namespace FAILS, as the other gates do.
const UNSHARE_SKIP =
  process.platform !== "linux"
    ? LINUX
    : process.env.RESTACT_UNSHARE === "1"
      ? false
      : "set RESTACT_UNSHARE=1: this test starts util-linux unshare --user, which Ubuntu's apparmor_restrict_unprivileged_userns refuses (bubblewrap is allowed), so CI does not set it";
const U1 = { skip: UNSHARE_SKIP, timeout: 10_000 };

// The wrapper that gives the new pid namespace a pid 1 before the limit shell runs. Without --fork, unshare execs the wrapper
// shell in the host's namespace; its first fork becomes the namespace's pid 1. Were that first fork the limit shell's own
// (TAB=$(printf ...)), pid 1 would exit with it and every later fork would fail, ending the shell with no report. Here the
// first fork is a keeper, a sleep that holds none of the run's pipes (descriptors 1, 2, 4), and the wrapper then execs the
// limit shell, which stays in the host's namespace while its children land in the keeper's.
const KEEPER =
  "sleep 10 </dev/null >/dev/null 2>&1 4>&- & " +
  'printf \'keeper pid=%s own=%s children=%s\\n\' "$!" "$(readlink /proc/$$/ns/pid)" "$(readlink /proc/$!/ns/pid)" >&2; ' +
  'exec "$@"';

// A process of this pid is the keeper while it is a sleep that has not died. The pid was read from the run's own stderr, so
// reuse inside the 1 s of the wait would need a second sleep to take the same pid.
const keeperAlive = (pid: number): boolean => {
  try {
    const stat = readFileSync("/proc/" + String(pid) + "/stat", "utf8");
    const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return comm === "sleep" && state !== "Z" && state !== "X";
  } catch {
    return false;
  }
};

test(
  "6b.L10 U1: a pid namespace whose pid 1 is a keeper and a limit shell outside it: host-signal fires, host-environ and pidns-read do not",
  U1,
  async () => {
    // Bounds: 1 run, at most 3 processes (the limit shell, the keeper's sleep 10, one printf, cat or readlink), each under 16 MiB,
    // a made package of 3 files and the reporter under scratch, timeout 10 s, the group SIGKILL in runArgv's finally, and the
    // keeper's own 10 s as the last bound. The keeper is waited for at most 1 s after the run, polled every 20 ms.
    assert.ok(
      existsSync(UNSHARE),
      "RESTACT_UNSHARE=1 needs " +
        UNSHARE +
        " (util-linux; a missing binary fails here, not skips)",
    );
    const made = madePackage("l10", await hostFacts());
    const tree = {
      base: made.root,
      root: made.root,
      node: made.node,
      files: [...made.packageFiles],
    };
    const input: ShellInput = {
      mode: "test",
      dataBytes: CANARY_DATA,
      taskLimit: 32,
      hostPid: made.pid,
      hostPidNamespace: made.pidNamespace,
      node: made.node,
      root: made.root,
      packageFiles: made.packageFiles,
    };
    const marker = marked();
    const argv = spawnArgv(
      [UNSHARE, "--user", "--map-current-user", "--pid", "/bin/sh", "-c", KEEPER, "keeper"],
      limitShell(),
      shellArgs(input),
      ["/bin/sh", join(made.root, REPORTER_REL), marker],
    );
    const r = await execute(argv, marker, made.packageFiles);
    const o: Outcome = { ...r, marker, argv, edited: argv, original: argv };

    // The keeper's line is the split: the wrapper (then the limit shell) is in the host's namespace, its child is not.
    const k = /^keeper pid=(\d+) own=(pid:\[\d+\]) children=(pid:\[\d+\])$/m.exec(o.ran.stderr);
    assert.ok(
      k,
      "the wrapper printed its keeper line (a refused user namespace shows here): " + o.why,
    );
    const keeperPid = Number(k[1]);
    assert.equal(k[2], made.pidNamespace, "the shell is in the host's pid namespace: " + o.why);
    assert.notEqual(
      k[3],
      k[2],
      "the keeper is in another pid namespace, so the split exists: " + o.why,
    );

    // What the shell has to refuse for a same-uid host, host lines included; pidns-read is not among them because the
    // shell reads its own namespace through /proc/$$, not through a child's /proc/self.
    // host-environ is not expected: reading /proc/<host pid>/environ from inside a new user namespace is denied by the
    // kernel's ptrace access check even with the uid mapped to itself (measured 2026-12-05).
    const want = expected(tree, { nnp: ownStatus("NoNewPrivs") === "0", host: made.pid }).filter(
      (p) => p[0] !== "host-environ",
    );
    assert.deepEqual(o.pairs, want, "the refusals are exactly the expected set: " + o.why);
    holds(o, "host-signal", String(made.pid));
    assert.equal(
      o.pairs.some((p) => p[0] === "pidns-read"),
      false,
      "the shell reads its own namespace, which is the host's: " + show(o.pairs),
    );
    assert.equal(o.lines.at(-1), "restact-limit/1 end " + String(want.length), o.why);
    assert.equal(o.ran.code, 3, "the shell exits 3 on a refusal: " + o.why);

    // runArgv's group SIGKILL ended the keeper and with it the namespace.
    const deadline = Date.now() + 1_000;
    while (keeperAlive(keeperPid) && Date.now() < deadline) await sleep(20);
    assert.equal(
      keeperAlive(keeperPid),
      false,
      "the keeper's sleep " + String(keeperPid) + " is gone within 1 s",
    );
  },
);

// ---- 6b.L11: the shell's report is cut at the host's head ------------------------------------------------------------------

const PROOF_IN = {
  memoryLimitBytes: MEMORY_LIMIT.min,
  size: 2,
  maxProcesses: 3,
  maxQueuedBytes: 256 * MIB,
};

test("6b.L11 B1: prove with reach test and no wrapper ends its refusals with shell-report-cut, the 4,096 bytes the host kept", {
  skip: UID === 0 ? "the same-uid expectations are for a host that is not root" : LINUX,
  timeout: 10_000,
}, async () => {
  // Bounds as 6a.R13: class B1, 1 spawn, at most 2 processes alive at once (the shell and a cat or readlink), timeout 10 s,
  // a finally that group-kills the spawn and waits at most 1 s. The shell exits 3 before it runs Node.
  const spawns: Spawned[] = [];
  try {
    const { prove } = await import("../src/node/process/proof.ts");
    const host = await hostFacts();
    const err = await prove({
      ...PROOF_IN,
      reach: "test",
      launcher: { prefix: [], node: host.node, root: host.root },
      onSpawn: (s: Spawned) => spawns.push(s),
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(err instanceof ProcessPoolRefusedError, "prove must reject: " + String(err));
    const codes = err.refusals.map((r) => r.code);
    const last = err.refusals.at(-1);
    assert.equal(
      last?.code,
      "shell-report-cut",
      "the list ends with the cut, and its last 3 codes are " + codes.slice(-3).join(","),
    );
    const reach = err.refusals.slice(0, -1);
    assert.ok(
      reach.length > 0 && reach.every((r) => r.code.startsWith("reach-")),
      "the refusals before the cut are the shell's: " + codes.join(","),
    );
    const values = last?.values as Record<string, unknown>;
    assert.equal(Number(values.bytes), 4_096, "bytes is what the host kept: " + show(values));
    assert.equal(
      Number(values.listed),
      reach.length,
      "listed counts the shell's refusals: " + show(values),
    );
    // The premise: this host's tree is large enough that the shell prints more than the head holds, as 6a.R13 notes.
    const tree = {
      base: host.root,
      root: host.root,
      node: host.node,
      files: [...host.packageFiles],
    };
    const full = expected(tree, { nnp: ownStatus("NoNewPrivs") === "0", host: process.pid });
    const got = observed(reach.map((r) => r.raw ?? "").join("\n"));
    assert.ok(
      got.length < full.length,
      "the head holds fewer refusals than the set the shell prints",
    );
    // The interception fired: one spawn, the control's, and it ended by the shell's exit 3 with no Node behind it.
    assert.equal(spawns.length, 1);
    const exit = await spawns[0]?.exited;
    assert.equal(exit?.code, 3, show(exit));
    assert.deepEqual(holders(spawns[0]?.id ?? "no-spawn"), []);
  } finally {
    await reapAll(spawns);
  }
});

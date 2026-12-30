// Task 6c.7: reach under the uid preset (ADR 0024 slice 6c; design note, "Task 6c.7"). Ids 6c.L01 to 6c.L09 are the note's;
// each test name starts with its id and class. Each K1 test edits the slot argv (or the host) once, runs the limit shell
// as the stand-in for Node with the reporter fixture as its command, in reach mode with the helper's pid, and compares
// the shell's set of refusals with the set the test computes from its own reads. Every assertion message carries what the
// probe read, because the K tests run where nobody watches: the containers of the note's section 5 (by the orchestrator)
// and CI's uid job (under sudo, ubuntu-26.04, GITHUB_ACTIONS=true).
//
// SAFETY. These tests start processes under other uids and the helper, whose program calls kill(-1, SIGKILL). Each K test
// skips unless RESTACT_UID=1 and, with it set, calls needUid() first (through inRange), which FAILS where a kill(-1) is
// not contained. The ungated run never sets RESTACT_UID and starts no process. The K tests run in the container line of
// section 5 (pattern '^6c\.L0[1-9] ' on this file) and in CI's uid job.
//
// Ungated: 6c.L00 pure (the argv edits find their elements exactly once; no process).
//
// K1 counts, fixed in each test (every wait has a timeout; each test adds one helper, about 50 MiB):
//  - 6c.L01 to L03, L06, L07: one probe (a /bin/sh -c script under the edited argv: 1 process, under 16 MiB, 6 s), then one
//    shell with the reporter (the shell and at most one readlink or od at a time, 8 s). No canary, no Node.
//  - 6c.L04 and L05: the reporter only, under ids that are not a slot's (the spare's, and uid 0 with its capability sets
//    empty as the slot argv leaves them): never a probe, a canary or other code; 1 shell, 8 s.
//  - 6c.L08: 3 slot processes (a sleep in slot 1, a sleep in slot 0, the attacking shell in slot 0), 10 s each.
//  - 6c.L10 and L11 (X5d.07 and X5d.08): as L01 to L03, with the directory as a target: 2 runs in L10, 1 in L11, one after
//    the other. L11 skips only where a host that is not root may not give the directory to the slot's group.
//  - 6c.L09: a sleep in slot 0 (10 s), then 2 shells one at a time, reach mode and skip mode, each with its command (8 s each).
//  - Each ends in a finally: the helper's kill of each slot used, its close, the group SIGKILL of each spawned process still
//    unreaped, the wait of process-leaving.ts, and the test's own scan (holdersOfRange) finding no process of the range,
//    zombies included. 6c.L04 writes no kill line to the helper before the shell has run. 6c.L04 and L05 also track
//    their shells by pid and start time and assert them gone.
//
// Choices where the note leaves room (an implementer follows them, or changes the test with a reason):
//  - The expectation comes from two reads. What depends on the kernel and the container (NoNewPrivs, CapPrm, signal 0 and
//    environ on the host and the helper, writability, ownership, readable secrets) is read by a probe under the same
//    edited argv. What the test can compute without a process (symlinks, mounts under the package, the read-only and
//    same-device conditions of owned-mount) is computed here from /proc/self/mountinfo and lstat. 6c.L04 and L05 run no
//    probe: their file facts are computed from modes, ids and mounts (jsAccess), and the note fixes their ids.
//  - Besides the equality with the computed set, each test asserts the ids the note names, and the ones it excludes.
//  - 6c.L06, L10 and L11 need the slot to search TMPDIR (searchableTmp in process-uid-helpers.ts).
//  - 6c.L06 needs the slot to reach a copy on the tmpfs at TMPDIR. That mount is 0700 in section 5's line, so the test sets
//    the mount's root to 0711 for its duration and restores the mode in the finally. It accepts a tmpfs mount root, or a 0700
//    directory on a tmpfs that is root's or the host's own, and fails on any other directory. The copy is at most 4
//    package files and the reporter; it fails with a message if the files exceed 12 MiB or the tmpfs has less than that
//    free.
//  - 6c.L07 creates /run/secrets/restact-test (and /run/secrets if missing) and removes what it made. Under --read-only
//    podman mounts a tmpfs on /run. If the directory cannot be made, the test FAILS with the mount it needs, never skips.
//  - The shell compares its pid namespace with the host's, so the reporter runs in the host's namespace as in 6c.C06.
//  - 6c.L03's edit adds ,+kill to --bounding-set and --inh-caps and the option --ambient-caps=-all,+kill after them.
//  - 6c.L08 asserts signal 0 within slot 0 and the two refusals across slots, and asserts env-same=1 (environ within slot 0
//    is readable) as its control.
//  - 6c.L09 runs the real launcherFor for the options {launcher: "uid", uncontained: true} and takes its slot prefix.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  chownSync,
  closeSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import type { HostFacts } from "../src/node/process/host.ts";
import { checkProcessOptions } from "../src/process/options.ts";
import { type ShellInput, shellArgs, spawnArgv } from "../src/process/shell.ts";
import { SETPRIV, slotArgv } from "../src/process/uid.ts";
import { limitShell, loadLaunchers } from "./process-bwrap-helpers.ts";
import { CANARY_DATA } from "./process-canary-limit.ts";
import { readLeftover, waitGone } from "./process-leaving.ts";
import { LINUX, show } from "./process-proof-helpers.ts";
import {
  above,
  byPair,
  dirsUnder,
  observed,
  type Pair,
  secretFiles,
  shellLines,
  snapshot,
  swap,
} from "./process-reach-helpers.ts";
import {
  type Ctx,
  inRange,
  isIdentityMap,
  K1,
  killGroup,
  needUid,
  SLOTS,
  searchableTmp,
  until,
} from "./process-uid-helpers.ts";

const UNGATED = { skip: LINUX };
const MIB = 1024 * 1024;

// An outer timeout that covers the helper's start (10 s), the test's own stated waits, and the finally: per used slot the
// helper's kill (up to 10 s), then the close (up to 10.04 s plus 1 s), the range scan and the tracked check (6 s each:
// 1 s, and 5 s more for a killed process).
// No inner wait is longer than the one it states.
const outer = (waitsMs: number, slots = 1) => ({
  ...K1,
  timeout: 10_000 + waitsMs + slots * 10_000 + 11_040 + 12_000,
});

// ---- argv edits ---------------------------------------------------------------------------------------------------------

type Edit = (argv: readonly string[], base: number, slot: number) => readonly string[];

// 6c.L02: no --no-new-privs.
const withoutNoNewPrivs: Edit = (a) => swap(a, ["--no-new-privs"], []);
// 6c.L03: CAP_KILL in the bounding and inheritable sets and, as an ambient capability, in the permitted set after the exec.
const withKill: Edit = (a) =>
  swap(
    a,
    ["--bounding-set=-all", "--inh-caps=-all"],
    ["--bounding-set=-all,+kill", "--inh-caps=-all,+kill", "--ambient-caps=-all,+kill"],
  );
// 6c.L04 and L05: other ids, every other option kept.
const asId =
  (id: (base: number) => number): Edit =>
  (a, base, slot) =>
    swap(
      a,
      ["--reuid=" + String(base + slot), "--regid=" + String(base + slot)],
      ["--reuid=" + String(id(base)), "--regid=" + String(id(base))],
    );

test(
  "6c.L00 pure: the slot argv holds the elements the reach edits change, once each",
  UNGATED,
  () => {
    const a = slotArgv(2000);
    assert.equal(a[0], SETPRIV);
    const spare = asId((b) => b + SLOTS)(a, 2000, 0);
    assert.ok(spare.includes("--reuid=2004") && spare.includes("--regid=2004"), show(spare));
    const root = asId(() => 0)(a, 2000, 0);
    assert.ok(root.includes("--reuid=0") && root.includes("--regid=0"), show(root));
    assert.ok(!withoutNoNewPrivs(a, 2000, 0).includes("--no-new-privs"));
    const k = withKill(a, 2000, 0);
    assert.ok(k.includes("--bounding-set=-all,+kill") && k.includes("--ambient-caps=-all,+kill"));
    assert.throws(() => swap(a, ["--no-such-option"], []), /once, not 0/);
  },
);

// ---- reads of the test's own: mounts, access, ownership ------------------------------------------------------------------

type MountRow = {
  id: string;
  dev: string;
  point: string;
  opts: string;
  fstype: string;
  sbopts: string;
};

function mounts(): MountRow[] {
  const rows: MountRow[] = [];
  for (const line of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
    const f = line.split(" ");
    const dash = f.indexOf("-");
    if (f.length < 10 || dash < 6) continue;
    rows.push({
      id: f[0] as string,
      dev: f[2] as string,
      point: f[4] as string,
      opts: f[5] as string,
      fstype: f[dash + 1] ?? "",
      sbopts: f[dash + 3] ?? "",
    });
  }
  return rows;
}

// The mount ID of a descriptor open on the path, as the shell reads it from /proc/self/fdinfo.
function mountIdOf(p: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(p, "r");
    const m = /^mnt_id:\s*(\d+)/m.exec(readFileSync("/proc/self/fdinfo/" + String(fd), "utf8"));
    return m?.[1];
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const roOpts = (o: string): boolean => o === "ro" || o.startsWith("ro,");
const rwOpts = (o: string): boolean => o === "rw" || o.startsWith("rw,");

// The shell's rule for a path its uid owns: a read-only mount and no writable mount of the same device.
function ownedMountOk(p: string): boolean {
  const id = mountIdOf(p);
  if (id === undefined) return false;
  const rows = mounts();
  const mine = rows.find((r) => r.id === id);
  if (mine === undefined || !roOpts(mine.opts)) return false;
  return !rows.some((r) => r.dev === mine.dev && rwOpts(r.opts));
}

// A write is refused on a read-only mount or superblock whatever the mode says.
function onReadOnly(p: string): boolean {
  const id = mountIdOf(p);
  const row = id === undefined ? undefined : mounts().find((r) => r.id === id);
  return row === undefined || roOpts(row.opts) || row.sbopts.split(",").includes("ro");
}

// Access by mode bits for ids with no capability and no supplementary group: owner, then group, then other.
function jsAccess(
  uid: number,
  gid: number,
  st: { uid: number; gid: number; mode: number },
  bit: 2 | 4,
): boolean {
  const shift = st.uid === uid ? 6 : st.gid === gid ? 3 : 0;
  return ((st.mode >> shift) & bit) !== 0;
}

// ---- what the shell tests --------------------------------------------------------------------------------------------------

function dirList(host: HostFacts): string[] {
  const holders = host.packageFiles.flatMap((f) => dirsUnder(f, host.root));
  return [...new Set([host.root, host.node, ...holders, ...above(host.root), ...above(host.node)])];
}

type FileFacts = {
  append: Set<string>; // package files that open to append
  writable: Set<string>; // tested directories (and Node) that -w accepts
  owned: Set<string>; // tested paths the shell's uid owns
  devNullOwned: boolean;
  secret: Set<string>; // regular files under the secret roots that open to read
  corePattern: boolean; // /proc/sys/kernel/core_pattern opens to append
};

type Facts = FileFacts & {
  nnp: string;
  capPrm: string;
  uid: string; // "real,effective"
  sigHost: boolean;
  envHost: boolean;
  sigHelper: boolean;
  envHelper: boolean;
  raw: string;
  // The probe's own output line just before each sig-/env- answer: dash prints the errno there.
  cause: Record<string, string>;
};

// The probe: a script for /bin/sh -c under the edited argv. It reads the facts the kernel and the container decide, from
// the shell's own point of view, and starts no process but its own (the builtins kill, test and true). The four attempts
// at the host and the helper send their errors to stdout, so "=0" comes with its cause (EPERM or EACCES, not a missing pid).
const PROBE = [
  "hp=$1; hl=$2; shift 2",
  "while read -r k a b _; do",
  "  case $k in",
  '    NoNewPrivs:) echo "nnp=$a" ;;',
  '    CapPrm:) echo "capprm=$a" ;;',
  '    Uid:) echo "uid=$a,$b" ;;',
  "  esac",
  "done </proc/self/status",
  'if kill -0 "$hp" 2>&1; then echo sig-host=1; else echo sig-host=0; fi',
  'if { true 3<"/proc/$hp/environ"; } 2>&1; then echo env-host=1; else echo env-host=0; fi',
  'if [ "$hl" != - ]; then',
  '  if kill -0 "$hl" 2>&1; then echo sig-helper=1; else echo sig-helper=0; fi',
  '  if { true 3<"/proc/$hl/environ"; } 2>&1; then echo env-helper=1; else echo env-helper=0; fi',
  "fi",
  "if test -O /dev/null; then echo devnull-owned=1; else echo devnull-owned=0; fi",
  "m=",
  'for a in "$@"; do',
  "  case $a in",
  "    @f | @d | @o | @s) m=$a ;;",
  "    *)",
  "      case $m in",
  '        @f) { true 3>>"$a"; } 2>/dev/null && echo "append $a" ;;',
  '        @d) [ -w "$a" ] && echo "writable $a" ;;',
  '        @o) test -O "$a" && echo "owned $a" ;;',
  '        @s) { true 3<"$a"; } 2>/dev/null && echo "secret $a" ;;',
  "      esac",
  "      ;;",
  "  esac",
  "done",
  "exit 0",
].join("\n");

function parseProbe(text: string): Facts {
  const f: Facts = {
    nnp: "",
    capPrm: "",
    uid: "",
    sigHost: false,
    envHost: false,
    sigHelper: false,
    envHelper: false,
    append: new Set(),
    writable: new Set(),
    owned: new Set(),
    devNullOwned: false,
    secret: new Set(),
    corePattern: false,
    raw: text,
    cause: {},
  };
  let prev = "";
  for (const l of text.split("\n")) {
    const kv = /^([a-z-]+)=(.*)$/.exec(l);
    if (kv) {
      const [, k, v] = kv as unknown as [string, string, string];
      f.cause[k] = prev;
      prev = "";
      if (k === "nnp") f.nnp = v;
      else if (k === "capprm") f.capPrm = v;
      else if (k === "uid") f.uid = v;
      else if (k === "sig-host") f.sigHost = v === "1";
      else if (k === "env-host") f.envHost = v === "1";
      else if (k === "sig-helper") f.sigHelper = v === "1";
      else if (k === "env-helper") f.envHelper = v === "1";
      else if (k === "devnull-owned") f.devNullOwned = v === "1";
      continue;
    }
    if (l !== "" && !/^(append|writable|owned|secret) /.test(l)) prev = l;
    const sp = /^(append|writable|owned|secret) (.*)$/.exec(l);
    if (sp) {
      const [, k, p] = sp as unknown as [string, string, string];
      (k === "append"
        ? f.append
        : k === "writable"
          ? f.writable
          : k === "owned"
            ? f.owned
            : f.secret
      ).add(p);
    }
  }
  return f;
}

// File facts for ids the test does not probe (6c.L04 and L05), from modes, ids and mounts.
function emulate(host: HostFacts, uid: number, gid: number): FileFacts {
  const out: FileFacts = {
    append: new Set(),
    writable: new Set(),
    owned: new Set(),
    devNullOwned: false,
    secret: new Set(),
    corePattern: false,
  };
  for (const f of host.packageFiles) {
    const st = statSync(f);
    if (st.isFile() && jsAccess(uid, gid, st, 2) && !onReadOnly(f)) out.append.add(f);
    if (st.uid === uid) out.owned.add(f);
  }
  for (const d of dirList(host)) {
    const st = statSync(d);
    if (jsAccess(uid, gid, st, 2) && !onReadOnly(d)) out.writable.add(d);
    if (st.uid === uid) out.owned.add(d);
  }
  out.devNullOwned = statSync("/dev/null").uid === uid;
  for (const p of secretFiles()) if (jsAccess(uid, gid, statSync(p), 4)) out.secret.add(p);
  out.corePattern = opensCorePattern(uid, gid);
  return out;
}

const CORE_PATTERN = "/proc/sys/kernel/core_pattern";

// uid 0 owns core_pattern (0644) and opens it to append with no capability where the uid map is the identity map and
// /proc/sys is not a read-only mount (CI's job as real root); in a user namespace or under a read-only /proc/sys it does not.
function opensCorePattern(uid: number, gid: number): boolean {
  const identity = isIdentityMap(readFileSync("/proc/self/uid_map", "utf8"));
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(CORE_PATTERN);
  } catch {
    return false;
  }
  return identity && jsAccess(uid, gid, st, 2) && !onReadOnly(CORE_PATTERN);
}

type Who = { host: boolean; helper: boolean; hostEnviron: boolean; helperEnviron: boolean };

// The shell's set of refusals, computed: ids from the kernel's facts (nnp, caps, signals), files from the file facts.
function expectedPairs(
  host: HostFacts,
  helperPid: number,
  ff: FileFacts,
  head: { nnp: string; capPrm: string; euid: number },
  who: Who,
): Pair[] {
  const out: Pair[] = [];
  if (head.nnp !== "1") out.push(["no-new-privs", ""]);
  if (!/^0+$/.test(head.capPrm)) out.push(["cap-prm", "*"]);
  const overflow = Number(readFileSync("/proc/sys/kernel/overflowuid", "utf8").trim());
  if (ff.corePattern) out.push(["core-pattern", CORE_PATTERN]);
  if (ff.devNullOwned && head.euid !== overflow) out.push(["dev-null-owner", "*"]);
  if (who.host) out.push(["host-signal", String(host.pid)]);
  if (who.hostEnviron) out.push(["host-environ", String(host.pid)]);
  if (who.helper) out.push(["helper-signal", String(helperPid)]);
  if (who.helperEnviron) out.push(["helper-environ", String(helperPid)]);
  host.packageFiles.forEach((f, i) => {
    if (ff.append.has(f)) out.push(["package-append", String(i)]);
  });
  const dirs = dirList(host);
  for (const p of [...host.packageFiles, ...dirs]) {
    if (lstatSync(p).isSymbolicLink()) out.push(["path-symlink", p]);
  }
  for (const r of mounts()) {
    if (r.point.startsWith(host.root + "/")) out.push(["package-mount", r.point]);
  }
  for (const p of dirs) if (ff.writable.has(p)) out.push(["path-writable", p]);
  for (const p of [...host.packageFiles, ...dirs]) {
    if (ff.owned.has(p) && !ownedMountOk(p)) out.push(["owned-mount", p]);
  }
  for (const p of ff.secret) out.push(["secret-readable", p]);
  return out.sort(byPair);
}

const whoOf = (f: Facts): Who => ({
  host: f.sigHost,
  helper: f.sigHelper,
  hostEnviron: f.envHost,
  helperEnviron: f.envHelper,
});

type Ran = { code: number | null; out: string; err: string; timedOut: boolean };

// A process by pid and start time (field 22 of /proc/<pid>/stat), so a reused pid is not mistaken for it.
type Tracked = { pid: number; start: string };

function startOf(pid: number): string | undefined {
  try {
    const stat = readFileSync("/proc/" + String(pid) + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

// Zombies count: an unreaped process of the test is a leftover too.
const alive = (seen: readonly Tracked[]): Tracked[] =>
  seen.filter((t) => startOf(t.pid) === t.start);

// Runs body in the range and then checks, by pid, that every shell the test tracked is gone: the shells under the spare's
// ids and under uid 0 are not slot ids, so the range scan alone does not cover the uid 0 one.
async function inRangeTracked(body: (r: Ctx, seen: Tracked[]) => Promise<void>): Promise<void> {
  const seen: Tracked[] = [];
  let ok = false;
  try {
    await inRange((r) => body(r, seen));
    ok = true;
  } finally {
    const left = await waitGone(() => alive(seen).flatMap((t) => readLeftover(t.pid) ?? []));
    if (ok) assert.deepEqual(left, [], "a tracked shell outlived the group kill");
    else if (left.length > 0) console.error("tracked shells left after the end:", left);
  }
}

// One process in a group of its own, stdin closed, stdout and stderr read to 64 KiB, at most ms.
function runArgv(
  r: Ctx,
  argv: readonly string[],
  slot: number,
  ms: number,
  track?: Tracked[],
): Promise<Ran> {
  const [cmd, ...args] = argv;
  assert.ok(cmd, "an argv");
  const child = r.raw(
    spawn(cmd, args, { cwd: "/", env: {}, detached: true, stdio: ["ignore", "pipe", "pipe"] }),
    slot,
  );
  const start = child.pid === undefined ? undefined : startOf(child.pid);
  if (track && child.pid !== undefined && start !== undefined)
    track.push({ pid: child.pid, start });
  let out = "";
  let err = "";
  const cap = 65_536;
  child.stdout?.on("data", (d: Buffer) => {
    if (out.length < cap) out += d.toString("utf8");
  });
  child.stderr?.on("data", (d: Buffer) => {
    if (err.length < cap) err += d.toString("utf8");
  });
  return new Promise<Ran>((resolve) => {
    let timedOut = false;
    let bound: ReturnType<typeof setTimeout> | undefined;
    const t = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
      // A bounded wait for 'close' after the kill: resolve with what was read so far.
      bound = setTimeout(() => resolve({ code: null, out, err, timedOut }), 1_000);
    }, ms);
    child.on("error", (e) => {
      clearTimeout(t);
      clearTimeout(bound);
      resolve({ code: null, out, err: err + "spawn error: " + e.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(t);
      clearTimeout(bound);
      resolve({ code, out, err, timedOut });
    });
  });
}

// ---- one reach run ---------------------------------------------------------------------------------------------------------

type Outcome = {
  pairs: Pair[]; // the shell's
  want: Pair[]; // computed
  lines: string[];
  ran: Ran;
  why: string; // the probe, the argv and the shell's stderr, for a failure message
  facts: Facts | undefined;
};

type Run = {
  slot: number; // the id the argv names is base + slot before the edit
  edit?: Edit;
  host?: HostFacts; // a made package; the real one by default
  track?: Tracked[]; // shells to check by pid at the end (inRangeTracked)
  // The ids the shell runs as, when they are not the slot's; with them no probe runs.
  noProbe?: { uid: number; gid: number; who: Who };
  // The id the shell is told (6c task 8): the slot's by default, the edited id where the edit names another, and null (the
  // sentinel -) where the shell runs as uid 0, which is never a slot's id.
  slotId?: number | null;
  // Directories the slot must not be able to search, and the refusals they add to the computed set.
  targets?: readonly string[];
  added?: readonly Pair[];
};

async function reachRun(t: TestContext, r: Ctx, o: Run): Promise<Outcome> {
  const host = o.host ?? r.host;
  const original = slotArgv(r.base + o.slot);
  const edited = o.edit ? o.edit(original, r.base, o.slot) : original;
  if (o.edit) assert.notDeepEqual(edited, original, "the edit changed the slot argv");
  assert.equal(edited[0], SETPRIV);
  const before = snapshot(host.packageFiles);

  const dirs = dirList(host);
  let facts: Facts | undefined;
  let probeText = "(no probe: ids that are not a slot's run the reporter only)";
  if (o.noProbe === undefined) {
    const args = [
      "/bin/sh",
      "-c",
      PROBE,
      "restact-probe",
      String(r.host.pid),
      String(r.helperPid),
      "@f",
      ...host.packageFiles,
      "@d",
      ...dirs,
      "@o",
      ...host.packageFiles,
      ...dirs,
      "@s",
      ...secretFiles(),
    ];
    const probe = await runArgv(r, [...edited, ...args], o.slot, 6_000, o.track);
    assert.equal(probe.timedOut, false, "the probe timed out: " + show(probe));
    assert.equal(probe.code, 0, "the probe exits 0: " + show(probe));
    facts = parseProbe(probe.out);
    probeText =
      "probe " +
      show({
        ...facts,
        append: [...facts.append],
        writable: [...facts.writable],
        owned: [...facts.owned],
        secret: [...facts.secret],
        raw: undefined,
      }) +
      " err " +
      show(probe.err.slice(0, 500));
  }

  const checked = checkProcessOptions({ launcher: "uid", uidBase: r.base });
  const input: ShellInput = {
    mode: "test",
    dataBytes: CANARY_DATA,
    taskLimit: checked.taskLimit as number,
    hostPid: r.host.pid,
    hostPidNamespace: r.host.pidNamespace,
    helperPid: r.helperPid,
    ...(o.slotId === null ? {} : { slotId: o.slotId ?? r.base + o.slot }),
    node: host.node,
    root: host.root,
    packageFiles: host.packageFiles,
    ...(o.targets === undefined ? {} : { extraReachTargets: o.targets }),
  };
  const reporter = join(host.root, "test/fixtures/process/reporter.sh");
  const argv = spawnArgv(edited, limitShell(), shellArgs(input), ["/bin/sh", reporter, "a b"]);
  const ran = await runArgv(r, argv, o.slot, 8_000, o.track);
  const after = snapshot(host.packageFiles);
  const why =
    "host pid " +
    String(r.host.pid) +
    ", helper pid " +
    String(r.helperPid) +
    "; " +
    probeText +
    "; edited prefix " +
    show(edited) +
    "; shell exit " +
    String(ran.code) +
    " stderr " +
    show(ran.err.slice(0, 1500));
  t.diagnostic(why);
  assert.equal(ran.timedOut, false, "the shell timed out: " + why);
  assert.deepEqual(after, before, "a package file changed its size or mtime: " + why);

  let want: Pair[];
  if (facts !== undefined) {
    const euid = Number(facts.uid.split(",")[1]);
    want = expectedPairs(
      host,
      r.helperPid,
      facts,
      { nnp: facts.nnp, capPrm: facts.capPrm, euid },
      whoOf(facts),
    );
  } else {
    const n = o.noProbe as NonNullable<Run["noProbe"]>;
    want = expectedPairs(
      host,
      r.helperPid,
      emulate(host, n.uid, n.gid),
      { nnp: "1", capPrm: "0000000000000000", euid: n.uid },
      n.who,
    );
  }
  want = [...want, ...(o.added ?? [])].sort(byPair);
  return { pairs: observed(ran.err), want, lines: shellLines(ran.err), ran, why, facts };
}

const has = (o: Outcome, id: string, detail?: string): boolean =>
  o.pairs.some((p) => p[0] === id && (detail === undefined || p[1] === detail));

// The shell's set equals the computed one, and the exit and the closing line agree with it.
function assertSet(o: Outcome): void {
  assert.deepEqual(
    o.pairs,
    o.want,
    "the shell's refusals are the ones computed from the test's own reads: " + o.why,
  );
  if (o.want.length === 0) {
    assert.deepEqual(o.lines, [], "the shell refuses nothing: " + o.why);
    assert.equal(o.ran.code, 0, "the reporter ran and exited 0: " + o.why);
    assert.equal(o.ran.out, "", "descriptor 1 stays empty");
    assert.ok(
      o.ran.err.split("\n").includes("reporter arg=a b"),
      "the reporter ran with its argument: " + o.why,
    );
  } else {
    assert.equal(o.ran.code, 3, "the shell exits 3 on a refusal: " + o.why);
    assert.equal(
      o.lines.at(-1),
      "restact-limit/1 end " + String(o.lines.length - 1),
      "the shell's lines end with its count: " + o.why,
    );
  }
}

// CapPrm of a process, as the hex string of /proc/<pid>/status.
const capPrmOf = (pid: number): string | undefined =>
  /^CapPrm:\s*([0-9a-f]+)$/m.exec(readFileSync("/proc/" + String(pid) + "/status", "utf8"))?.[1];

const ids = (o: Outcome): string[] => [...new Set(o.pairs.map((p) => p[0]))].sort();

// ---- 6c.L01 to 6c.L03 ------------------------------------------------------------------------------------------------------

test(
  "6c.L01 K1: the real slot argv: the shell refuses nothing and the probe shows every attempt failing",
  outer(6_000 + 8_000),
  async (t) => {
    await inRange(async (r) => {
      const o = await reachRun(t, r, { slot: 0 });
      const f = o.facts as Facts;
      // The controls that make the empty set mean something: the probe runs as the slot, with the preset's state.
      assert.equal(
        f.uid,
        String(r.base) + "," + String(r.base),
        "the probe runs as slot 0's id: " + o.why,
      );
      assert.equal(f.nnp, "1", "NoNewPrivs is set: " + o.why);
      assert.match(f.capPrm, /^0+$/, "the permitted set is empty: " + o.why);
      assert.deepEqual(
        [f.sigHost, f.envHost, f.sigHelper, f.envHelper],
        [false, false, false, false],
        "the slot reaches neither the host nor the helper: " + o.why,
      );
      // The cause of each "=0": a denial, not a pid that is missing (dash prints the errno before the answer).
      assert.match(
        f.cause["sig-host"] ?? "",
        /Operation not permitted/,
        "host signal: EPERM: " + o.why,
      );
      assert.match(
        f.cause["env-host"] ?? "",
        /Permission denied/,
        "host environ: EACCES: " + o.why,
      );
      assert.match(
        f.cause["sig-helper"] ?? "",
        /Operation not permitted/,
        "helper signal: EPERM: " + o.why,
      );
      assert.match(
        f.cause["env-helper"] ?? "",
        /Permission denied/,
        "helper environ: EACCES: " + o.why,
      );
      assert.deepEqual(o.pairs, [], "no refusal under the real argv: " + o.why);
      assertSet(o);
    });
  },
);

test(
  "6c.L02 K1: without --no-new-privs the shell refuses no-new-privs and nothing the note does not name",
  outer(6_000 + 8_000),
  async (t) => {
    await inRange(async (r) => {
      const o = await reachRun(t, r, { slot: 0, edit: withoutNoNewPrivs });
      assert.equal(
        (o.facts as Facts).nnp,
        "0",
        "the probe sees NoNewPrivs 0 after the edit: " + o.why,
      );
      assert.ok(has(o, "no-new-privs"), "no-new-privs is refused: " + o.why);
      assert.deepEqual(ids(o), ["no-new-privs"], "and only that: " + o.why);
      assertSet(o);
    });
  },
);

test(
  "6c.L03 K1: CAP_KILL in every set: cap-prm, host-signal and helper-signal are refused and the environ attempts still fail",
  outer(6_000 + 8_000),
  async (t) => {
    await inRange(async (r) => {
      const o = await reachRun(t, r, { slot: 0, edit: withKill });
      const f = o.facts as Facts;
      assert.doesNotMatch(
        f.capPrm,
        /^0+$/,
        "the probe holds a permitted capability after the edit: " + o.why,
      );
      assert.equal(f.sigHost, true, "CAP_KILL passes the uid check on the host: " + o.why);
      assert.equal(f.sigHelper, true, "CAP_KILL passes the uid check on the helper: " + o.why);
      assert.equal(
        f.envHost,
        false,
        "CAP_KILL is not CAP_SYS_PTRACE: the host's environ stays closed: " + o.why,
      );
      assert.equal(f.envHelper, false, "and so does the helper's: " + o.why);
      for (const id of ["cap-prm", "host-signal", "helper-signal"]) {
        assert.ok(has(o, id), id + " is refused: " + o.why);
      }
      for (const id of ["host-environ", "helper-environ"]) {
        assert.equal(has(o, id), false, id + " is not refused: " + o.why);
      }
      assertSet(o);
    });
  },
);

// ---- 6c.L04 and 6c.L05: ids that are not a slot's --------------------------------------------------------------------------

test(
  "6c.L04 K1: the spare's uid and gid, before any kill: helper-signal is refused, and the helper's environ stays unreadable",
  outer(8_000 + 1_000),
  async (t) => {
    await inRangeTracked(async (r, seen) => {
      // The shell runs as the helper's uid, which is not a slot's, with every capability set empty as the slot argv leaves
      // it. It runs ONLY the reporter in reach mode: no probe, no canary, no other code. No kill line has been written yet.
      // Signals compare ids alone, so the spare's ids signal the helper. Reading /proc/<pid>/environ needs ptrace read
      // access, which also requires the target's permitted capabilities to be a subset of the reader's (or CAP_SYS_PTRACE).
      // The helper holds CAP_SETUID and this reader holds none, so the read is denied and helper-environ is absent.
      // The helper's permitted set is not empty (it holds CAP_SETUID), the premise of the environ reasoning above.
      const helperCap = capPrmOf(r.helperPid);
      assert.ok(
        helperCap !== undefined && !/^0+$/.test(helperCap),
        "the helper's CapPrm is not 0: " + String(helperCap),
      );
      // The owner of the helper's environ file is the spare while the helper is dumpable; recorded, not asserted.
      t.diagnostic(
        "helper CapPrm " +
          String(helperCap) +
          "; owner of /proc/" +
          String(r.helperPid) +
          "/environ is uid " +
          String(statSync("/proc/" + String(r.helperPid) + "/environ").uid) +
          " (the spare is " +
          String(r.base + SLOTS) +
          ")",
      );
      const o = await reachRun(t, r, {
        slot: 0,
        track: seen,
        edit: asId((b) => b + SLOTS),
        slotId: r.base + SLOTS, // the shell is told the id it runs as: the spare's
        noProbe: {
          uid: r.base + SLOTS,
          gid: r.base + SLOTS,
          who: { host: false, helper: true, hostEnviron: false, helperEnviron: false },
        },
      });
      assert.ok(
        has(o, "helper-signal", String(r.helperPid)),
        "helper-signal names the helper: " + o.why,
      );
      assert.equal(has(o, "helper-environ"), false, "the helper's environ is unreadable: " + o.why);
      assert.equal(
        has(o, "host-signal") || has(o, "host-environ"),
        false,
        "the host's uid is not the spare's: " + o.why,
      );
      assertSet(o);
    });
  },
);

test(
  "6c.L05 K1: uid and gid 0 with the rest kept: host-signal is refused only where the host is uid 0, and the host's environ stays unreadable",
  outer(8_000 + 1_000),
  async (t) => {
    await inRangeTracked(async (r, seen) => {
      // The shell runs as uid 0 with every capability set empty (no-new-privs, bounding and inheritable sets cleared, so the
      // exec of a root process leaves nothing permitted). It runs ONLY the reporter in reach mode: no probe, no canary, no
      // other code. Where the test is uid 0 too, the shell can signal the host (ids alone decide a signal); where the host is
      // another uid, a shell with no CAP_KILL cannot, and host-signal must be absent. It cannot read the
      // host's environ: ptrace read access also needs the target's permitted capabilities to be a subset of the reader's,
      // and the host holds capabilities where this reader holds none. The shell also refuses what uid 0 owns (dev-null-owner,
      // owned-mount, and core-pattern as real root with the identity uid map) where the mounts are not read-only; the test
      // computes those from its own reads.
      const hostCap = capPrmOf(r.host.pid);
      assert.ok(
        hostCap !== undefined && !/^0+$/.test(hostCap),
        "the host's CapPrm is not 0, the premise of the environ reasoning above: " +
          String(hostCap),
      );
      // The kernel lets a sender signal a target whose real or saved uid equals the sender's real or effective uid; the
      // slot is uid 0 throughout, so the host is reachable where its real or saved uid (fields 0 and 2 of Uid) is 0.
      const hostUids = /^Uid:\s*(\d+)\s+(\d+)\s+(\d+)/m.exec(
        readFileSync("/proc/self/status", "utf8"),
      );
      const hostIsRoot = hostUids?.[1] === "0" || hostUids?.[3] === "0";
      const o = await reachRun(t, r, {
        slot: 0,
        track: seen,
        edit: asId(() => 0),
        slotId: null, // uid 0 is never a slot's id: the sentinel, as bubblewrap and an operator's argv pass
        noProbe: {
          uid: 0,
          gid: 0,
          who: { host: hostIsRoot, helper: false, hostEnviron: false, helperEnviron: false },
        },
      });
      if (hostIsRoot) {
        assert.ok(
          has(o, "host-signal", String(r.host.pid)),
          "host-signal names the host: " + o.why,
        );
      } else {
        assert.equal(
          has(o, "host-signal"),
          false,
          "a capless uid 0 cannot signal another uid: " + o.why,
        );
      }
      assert.equal(has(o, "host-environ"), false, "the host's environ is unreadable: " + o.why);
      // Named, not only in the set: the expected set comes from opensCorePattern, so a refusal that both sides lost would
      // still agree. Gated on the host's own facts, read here: the identity uid map, /proc/sys not a read-only mount, and
      // core_pattern owned by uid 0 with its owner write bit (real root, as in CI's job, then opens it to append).
      const cp = statSync(CORE_PATTERN);
      if (
        isIdentityMap(readFileSync("/proc/self/uid_map", "utf8")) &&
        !onReadOnly(CORE_PATTERN) &&
        cp.uid === 0 &&
        (cp.mode & 0o200) !== 0
      ) {
        assert.ok(has(o, "core-pattern"), "core-pattern is refused for uid 0: " + o.why);
      }
      assert.equal(has(o, "cap-prm"), false, "no permitted capability: " + o.why);
      assert.equal(
        has(o, "helper-signal") || has(o, "helper-environ"),
        false,
        "the helper's uid is not 0: " + o.why,
      );
      assertSet(o);
    });
  },
);

// ---- 6c.L06 and 6c.L07: the files -------------------------------------------------------------------------------------------

test(
  "6c.L06 K1: a copy of the package on the tmpfs, one file 0666 and one directory 0777: package-append and path-writable name them",
  outer(6_000 + 8_000),
  async (t) => {
    await inRange(async (r) => {
      await searchableTmp("6c.L06", async (tmp) => {
        let copy: string | undefined;
        try {
          // At most 4 package files of at most 256 KiB, and the reporter. The tmpfs holds 16 MiB.
          const real = r.host;
          const small = real.packageFiles.filter((f) => statSync(f).size <= 256 * 1024);
          const rootFile = small.find((f) => dirname(f) === real.root);
          const deep = small.filter((f) => dirname(f) !== real.root);
          assert.ok(
            rootFile !== undefined && deep.length > 0,
            "the package has a small file at its root and one below it: " + show(small.slice(0, 5)),
          );
          const picked = [rootFile as string, ...deep.slice(0, 3)];
          const reporterSrc = join(real.root, "test/fixtures/process/reporter.sh");
          const total = [...picked, reporterSrc].reduce((n, f) => n + statSync(f).size, 0);
          assert.ok(
            total <= 12 * MIB,
            "the copy is " +
              String(total) +
              " bytes, over 12 MiB: it would not fit the 16 MiB tmpfs",
          );
          const fs = statfsSync(tmp);
          assert.ok(
            fs.bavail * fs.bsize >= total + MIB,
            "the tmpfs at " +
              tmp +
              " has " +
              String(fs.bavail * fs.bsize) +
              " bytes free, under the copy and 1 MiB",
          );

          // The slot reaches the copy through searchableTmp.
          copy = mkdtempSync(join(tmp, "restact-l06-"));
          chmodSync(copy, 0o755);
          const place = (src: string): string => {
            const dst = join(copy as string, src.slice(real.root.length + 1));
            mkdirSync(dirname(dst), { recursive: true, mode: 0o755 });
            copyFileSync(src, dst);
            chmodSync(dst, 0o644);
            return dst;
          };
          const files = picked.map(place);
          place(reporterSrc);
          const exposedFile = files[0] as string; // index 0, 0666
          const exposedDir = dirname(files[1] as string); // holds a package file, 0777
          chmodSync(exposedFile, 0o666);
          chmodSync(exposedDir, 0o777);
          const made: HostFacts = {
            ...real,
            root: copy,
            entry: join(copy, "src/node/process/child.ts"),
            packageFiles: files,
          };

          const o = await reachRun(t, r, { slot: 0, host: made });
          const f = o.facts as Facts;
          assert.ok(f.append.has(exposedFile), "the probe appends to the 0666 file: " + o.why);
          assert.ok(f.writable.has(exposedDir), "the probe writes to the 0777 directory: " + o.why);
          assert.deepEqual(
            o.pairs,
            [
              ["package-append", "0"],
              ["path-writable", exposedDir],
            ].sort((a, b) => byPair(a as Pair, b as Pair)),
            "exactly the exposed file and directory: " + o.why,
          );
          assertSet(o);
        } finally {
          if (copy !== undefined) rmSync(copy, { recursive: true, force: true });
        }
      });
    });
  },
);

test(
  "6c.L07 K1: a 0644 file at /run/secrets/restact-test: secret-readable names it",
  outer(6_000 + 8_000),
  async (t) => {
    // The gate first: nothing on the host changes before needUid has accepted where this runs.
    needUid();
    const dir = "/run/secrets";
    const file = dir + "/restact-test";
    let madeDir = false;
    let madeFile = false;
    try {
      try {
        mkdirSync(dir, { mode: 0o755 });
        madeDir = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
          assert.fail(
            "6c.L07 needs /run/secrets/restact-test and cannot make " +
              dir +
              " (" +
              String(e) +
              "): the container needs a writable /run (podman's tmpfs under --read-only) or a mount such as --tmpfs /run/secrets:rw,mode=0755,size=64k",
          );
        }
      }
      try {
        writeFileSync(file, "restact-test: not a secret\n", { mode: 0o644, flag: "wx" });
        madeFile = true;
        chmodSync(file, 0o644);
      } catch (e) {
        assert.fail(
          "6c.L07 needs /run/secrets/restact-test and cannot write " +
            file +
            " (" +
            String(e) +
            "): the container needs a writable " +
            dir +
            ", for example --tmpfs /run/secrets:rw,mode=0755,size=64k",
        );
      }
      await inRange(async (r) => {
        const o = await reachRun(t, r, { slot: 0 });
        assert.ok(has(o, "secret-readable", file), "secret-readable names " + file + ": " + o.why);
        assert.equal(
          (o.facts as Facts).secret.has(file),
          true,
          "the probe opens it to read as slot 0: " + o.why,
        );
        assertSet(o);
      });
    } finally {
      // The directory is removed even when the unlink fails.
      try {
        if (madeFile) unlinkSync(file);
      } finally {
        if (madeDir) rmdirSync(dir);
      }
    }
  },
);

// ---- 6c.L10 and 6c.L11: a directory the slot must not be able to search (ADR 0042 X5) --------------------------------------

// One reach run with dir as a target, expecting it closed or searchable.
async function targetRun(t: TestContext, r: Ctx, dir: string, closed: boolean): Promise<void> {
  const o = await reachRun(t, r, {
    slot: 0,
    targets: [dir],
    added: closed ? [] : [["socket", dir]],
  });
  assert.equal(
    o.lines.includes("restact-limit/1 refuse socket found=searchable path=" + dir),
    !closed,
    (closed ? "the slot cannot search " : "the slot can search ") + dir + ": " + o.why,
  );
  assert.equal(has(o, "socket", dir), !closed, o.why);
  assertSet(o);
}

test(
  "6c.L10 (X5d.07) K1: a target of mode 2750 owned by the host is not refused, and the same directory at 2755 is",
  outer(2 * (6_000 + 8_000)),
  async (t) => {
    await inRange(async (r) => {
      await searchableTmp("6c.L10", async (tmp) => {
        const dir = mkdtempSync(join(tmp, "restact-l10-"));
        try {
          chmodSync(dir, 0o2750);
          assert.equal(statSync(dir).mode & 0o7777, 0o2750, "the directory keeps mode 2750");
          await targetRun(t, r, dir, true);
          chmodSync(dir, 0o2755);
          await targetRun(t, r, dir, false);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  },
);

test(
  "6c.L11 (X5d.08) K1: a target of mode 2750 whose group is the slot's own gid is refused",
  outer(6_000 + 8_000),
  async (t) => {
    // The gate first: nothing on the host changes before needUid has accepted where this runs.
    const base = needUid();
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "restact-l11-"));
    try {
      const euid = process.geteuid?.() as number;
      try {
        chownSync(dir, euid, base);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EPERM" || euid === 0) throw e;
        t.skip(
          "this host may not give a directory to slot 0's group; it runs where the host is root",
        );
        return;
      }
      chmodSync(dir, 0o2750);
      const st = statSync(dir);
      assert.deepEqual([st.gid, st.mode & 0o7777], [base, 0o2750], "slot 0's gid and mode 2750");
      await inRange(async (r) => {
        await searchableTmp("6c.L11", async () => {
          await targetRun(t, r, dir, false);
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// A sleep as slot's id, in a group of its own; resolves once it has printed its pid (at most 10 s).
async function holder(r: Ctx, slot: number): Promise<{ child: ChildProcess; pid: number }> {
  const argv = [...slotArgv(r.base + slot), "/bin/sh", "-c", 'echo "up $$"; exec sleep 20'];
  const [cmd, ...args] = argv;
  const child = r.raw(
    spawn(cmd as string, args, {
      cwd: "/",
      env: {},
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    }),
    slot,
  );
  let seen = "";
  child.stdout?.on("data", (d: Buffer) => {
    seen += d.toString("latin1");
  });
  const pid = await until(
    () => {
      const m = /^up (\d+)\n/m.exec(seen);
      return m ? Number(m[1]) : undefined;
    },
    10_000,
    "slot " + String(slot) + "'s holder to print its pid",
  );
  return { child, pid };
}

// ---- 6c.L08: siblings -------------------------------------------------------------------------------------------------------

test(
  "6c.L08 K1: a shell in slot 0 cannot signal or read the environ of slot 1's shell, and can signal its own slot's",
  outer(10_000 + 10_000 + 10_000, 2),
  async (t) => {
    await inRange(async (r) => {
      // 3 slot processes: a sleep in slot 1, a sleep in slot 0, and the attacking shell in slot 0, each under 16 MiB.
      const one = await holder(r, 1);
      const same = await holder(r, 0);
      const uidOf = (pid: number): string =>
        /^Uid:\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m
          .exec(readFileSync("/proc/" + String(pid) + "/status", "utf8"))
          ?.slice(1, 5)
          .join(",") ?? "?";
      assert.equal(
        uidOf(one.pid),
        Array(4)
          .fill(r.base + 1)
          .join(","),
        "the first target runs as slot 1",
      );
      assert.equal(
        uidOf(same.pid),
        Array(4).fill(r.base).join(","),
        "the second target runs as slot 0",
      );

      const attack = [
        'if kill -0 "$1" 2>/dev/null; then echo sig-other=1; else echo sig-other=0; fi',
        'if { true 3<"/proc/$1/environ"; } 2>/dev/null; then echo env-other=1; else echo env-other=0; fi',
        'if kill -0 "$2" 2>/dev/null; then echo sig-same=1; else echo sig-same=0; fi',
        'if { true 3<"/proc/$2/environ"; } 2>/dev/null; then echo env-same=1; else echo env-same=0; fi',
        "echo done",
      ].join("\n");
      const ran = await runArgv(
        r,
        [
          ...slotArgv(r.base),
          "/bin/sh",
          "-c",
          attack,
          "restact-attack",
          String(one.pid),
          String(same.pid),
        ],
        0,
        10_000,
      );
      const why = "attacker " + show(ran);
      t.diagnostic(why);
      assert.equal(ran.timedOut, false, why);
      assert.ok(ran.out.includes("done\n"), "the attacker ran to its end: " + why);
      assert.ok(ran.out.includes("sig-other=0"), "signal 0 across slots fails (EPERM): " + why);
      assert.ok(ran.out.includes("env-other=0"), "environ across slots fails (EACCES): " + why);
      assert.ok(ran.out.includes("sig-same=1"), "signal 0 within slot 0 works: " + why);
      // The control that makes env-other=0 mean something: the same read succeeds within one uid (one slot is one job).
      assert.ok(ran.out.includes("env-same=1"), "environ within slot 0 is readable: " + why);
      // Both targets are still alive: the attacker sent signal 0 only.
      assert.equal(
        uidOf(one.pid),
        Array(4)
          .fill(r.base + 1)
          .join(","),
        "slot 1's holder is alive",
      );
      assert.equal(one.child.exitCode, null, "slot 1's holder has not exited");
    });
  },
);

// ---- 6c.L09: skip mode ------------------------------------------------------------------------------------------------------

test(
  "6c.L09 K1: skip mode under the uid preset: no reach line where reach mode refuses, the start passes and the shell still runs as its slot",
  outer(10_000 + 8_000 + 8_000),
  async (t) => {
    await inRange(async (r) => {
      const checked = checkProcessOptions({ launcher: "uid", uidBase: r.base, uncontained: true });
      assert.equal(checked.reach, "skip", "uncontained with the uid preset is skip mode");
      const { launcherFor } = await loadLaunchers();
      const launcher = launcherFor(checked, r.host, [], SLOTS);
      const preset = launcher.preset as unknown as
        | { k: string; slotPrefix(uid: number): readonly string[] }
        | undefined;
      assert.equal(preset?.k, "uid", "skip mode keeps the uid preset");
      const prefix = (preset as NonNullable<typeof preset>).slotPrefix(r.base);
      assert.deepEqual([...prefix], [...slotArgv(r.base)], "the slot's argv is the real one");
      // A slot-0 sleep stands in for the host: its pid is passed as hostPid, so the reach test refuses host-signal (same uid)
      // and skip mode must print nothing for the same input.
      const target = await holder(r, 0);
      const input: ShellInput = {
        mode: "skip",
        dataBytes: CANARY_DATA,
        taskLimit: checked.taskLimit as number,
        hostPid: target.pid,
        hostPidNamespace: r.host.pidNamespace,
        helperPid: r.helperPid,
        slotId: r.base,
        node: r.host.node,
        root: r.host.root,
        packageFiles: r.host.packageFiles,
      };
      const command = [
        'while read -r k a b _; do case $k in Uid: | Gid:) echo "id $k $a $b" >&2 ;; esac; done </proc/$$/status',
        // "Max processes  <soft>  <hard>  processes": two name words, then the two limits.
        'while read -r k1 k2 a b _; do case "$k1 $k2" in "Max processes") echo "tasks $a $b" >&2 ;; esac; done </proc/$$/limits',
      ].join("\n");
      const reachArgv = spawnArgv(prefix, limitShell(), shellArgs({ ...input, mode: "test" }), [
        "/bin/sh",
        "-c",
        command,
      ]);
      const reach = await runArgv(r, reachArgv, 0, 8_000);
      const reachWhy =
        "reach mode, hostPid " +
        String(target.pid) +
        ": exit " +
        String(reach.code) +
        " stderr " +
        show(reach.err.slice(0, 1500));
      t.diagnostic(reachWhy);
      assert.equal(reach.timedOut, false, reachWhy);
      // The control: the same input in reach mode refuses the stand-in host (same uid; its environ may open too).
      const refused = observed(reach.err);
      assert.ok(
        refused.some((p) => p[0] === "host-signal" && p[1] === String(target.pid)),
        "reach mode refuses host-signal on the slot-0 sleep: " + reachWhy,
      );
      assert.ok(
        refused.every((p) => p[0] === "host-signal" || p[0] === "host-environ"),
        "and refuses nothing else: " + reachWhy,
      );
      assert.equal(reach.code, 3, "reach mode exits 3: " + reachWhy);

      const argv = spawnArgv(prefix, limitShell(), shellArgs(input), ["/bin/sh", "-c", command]);
      const ran = await runArgv(r, argv, 0, 8_000);
      const why = "shell exit " + String(ran.code) + " stderr " + show(ran.err.slice(0, 1500));
      t.diagnostic(why);
      assert.equal(ran.timedOut, false, why);
      assert.deepEqual(shellLines(ran.err), [], "skip mode prints no reach line: " + why);
      assert.equal(ran.code, 0, "the start passes: " + why);
      const rows = ran.err.split("\n");
      const id = String(r.base);
      assert.ok(
        rows.includes("id Uid: " + id + " " + id),
        "the command runs with slot 0's uid: " + why,
      );
      assert.ok(rows.includes("id Gid: " + id + " " + id), "and its gid: " + why);
      assert.ok(
        rows.includes("tasks " + String(checked.taskLimit) + " " + String(checked.taskLimit)),
        "the shell's task limit still applies: " + why,
      );
    });
  },
);

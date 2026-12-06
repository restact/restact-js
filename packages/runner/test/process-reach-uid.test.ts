// Task 6c.7: reach under the uid preset (ADR 0024 slice 6c; design note, "Task 6c.7"). Ids 6c.L01 to 6c.L09 are the note's;
// each test name starts with its id and class. Each K1 test edits the slot argv (or the host) once, runs the limit shell
// as the stand-in for Node with the reporter fixture as its command, in reach mode with the helper's pid, and compares
// the shell's set of refusals with the set the test computes from its own reads. Every assertion message carries what the
// probe read, because the K tests run only in the container of the note's section 5, by the orchestrator.
//
// SAFETY. These tests start processes under other uids and the helper, whose program calls kill(-1, SIGKILL). Each K test
// skips unless RESTACT_UID=1 and, with it set, calls needUid() first (through inRange), which FAILS where a kill(-1) is
// not contained. The ungated run never sets RESTACT_UID and starts no process. The K tests run in the container line of
// section 5: pattern '^6c\.L0[1-9] ' on this file.
//
// Ungated: 6c.L00 pure (the argv edits find their elements exactly once; no process).
//
// K1 counts, fixed in each test (every wait has a timeout; each test adds one helper, about 50 MiB):
//  - 6c.L01 to L03, L06, L07: one probe (a /bin/sh -c script under the edited argv: 1 process, under 16 MiB, 6 s), then one
//    shell with the reporter (the shell and at most one readlink or od at a time, 8 s). No canary, no Node.
//  - 6c.L04 and L05: the reporter only, under ids that are not a slot's (the spare's, and uid 0 with its capability sets
//    empty as the slot argv leaves them): never a probe, a canary or other code; 1 shell, 8 s.
//  - 6c.L08: 3 slot processes (a sleep in slot 1, a sleep in slot 0, the attacking shell in slot 0), 10 s each.
//  - 6c.L09: 1 shell and its command (skip mode), 8 s.
//  - Each ends in a finally: the helper's kill of each slot used, its close, the group SIGKILL of each spawned process still
//    unreaped, a wait of at most 1 s, and the test's own scan (holdersOfRange) finding no process of the range, zombies
//    included. 6c.L04 writes no kill line to the helper before the shell has run.
//
// Choices where the note leaves room (an implementer follows them, or changes the test with a reason):
//  - The expectation comes from two reads. What depends on the kernel and the container (NoNewPrivs, CapPrm, signal 0 and
//    environ on the host and the helper, writability, ownership, readable secrets) is read by a probe under the same
//    edited argv. What the test can compute without a process (symlinks, mounts under the package, the read-only and
//    same-device conditions of owned-mount) is computed here from /proc/self/mountinfo and lstat. 6c.L04 and L05 run no
//    probe: their file facts are computed from modes, ids and mounts (jsAccess), and the note fixes their ids.
//  - Besides the equality with the computed set, each test asserts the ids the note names, and the ones it excludes.
//  - 6c.L06 needs the slot to reach a copy on the tmpfs at TMPDIR. That mount is 0700 in section 5's line, so the test sets
//    the mount's root to 0711 for its duration and restores the mode in the finally. It refuses (a failure) to touch a
//    directory that is not a tmpfs mount point. The copy is at most 4 package files and the reporter; it fails with a
//    message if the files exceed 12 MiB or the tmpfs has less than that free.
//  - 6c.L07 creates /run/secrets/restact-test (and /run/secrets if missing) and removes what it made. Under --read-only
//    podman mounts a tmpfs on /run. If the directory cannot be made, the test FAILS with the mount it needs, never skips.
//  - The shell compares its pid namespace with the host's, so the reporter runs in the host's namespace as in 6c.C06.
//  - 6c.L03's edit adds ,+kill to --bounding-set and --inh-caps and the option --ambient-caps=-all,+kill after them.
//  - 6c.L08 asserts signal 0 within slot 0 and the two refusals across slots; it records, and does not assert, environ
//    within slot 0.
//  - 6c.L09 runs the real launcherFor for the options {launcher: "uid", uncontained: true} and takes its slot prefix.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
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
import { hostFacts, LINUX, show } from "./process-proof-helpers.ts";
import {
  above,
  byPair,
  dirsUnder,
  observed,
  type Pair,
  secretFiles,
  shellLines,
} from "./process-reach-helpers.ts";
import {
  holdersOfRange,
  K1,
  killGroup,
  loadUid,
  needUid,
  noneOf,
  until,
} from "./process-uid-helpers.ts";

const UNGATED = { skip: LINUX };
const SLOTS = 4; // the range is 4 slots and the spare (base + 4)
const MIB = 1024 * 1024;

// ---- argv edits ---------------------------------------------------------------------------------------------------------

// Swaps a run of argv elements that occurs exactly once, so a rename in the argv breaks the test loudly.
function swap(
  argv: readonly string[],
  find: readonly string[],
  put: readonly string[],
): readonly string[] {
  const at: number[] = [];
  for (let i = 0; i + find.length <= argv.length; i++) {
    if (find.every((x, j) => argv[i + j] === x)) at.push(i);
  }
  assert.equal(
    at.length,
    1,
    "the slot argv holds " +
      JSON.stringify(find) +
      " once, not " +
      String(at.length) +
      ": " +
      JSON.stringify(argv),
  );
  const i = at[0] as number;
  return [...argv.slice(0, i), ...put, ...argv.slice(i + find.length)];
}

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
};

// The probe: a script for /bin/sh -c under the edited argv. It reads the facts the kernel and the container decide, from
// the shell's own point of view, and starts no process but its own (the builtins kill, test and true).
const PROBE = [
  "hp=$1; hl=$2; shift 2",
  "while read -r k a b _; do",
  "  case $k in",
  '    NoNewPrivs:) echo "nnp=$a" ;;',
  '    CapPrm:) echo "capprm=$a" ;;',
  '    Uid:) echo "uid=$a,$b" ;;',
  "  esac",
  "done </proc/self/status",
  'if kill -0 "$hp" 2>/dev/null; then echo sig-host=1; else echo sig-host=0; fi',
  'if { true 3<"/proc/$hp/environ"; } 2>/dev/null; then echo env-host=1; else echo env-host=0; fi',
  'if [ "$hl" != - ]; then',
  '  if kill -0 "$hl" 2>/dev/null; then echo sig-helper=1; else echo sig-helper=0; fi',
  '  if { true 3<"/proc/$hl/environ"; } 2>/dev/null; then echo env-helper=1; else echo env-helper=0; fi',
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
    raw: text,
  };
  for (const l of text.split("\n")) {
    const kv = /^([a-z-]+)=(.*)$/.exec(l);
    if (kv) {
      const [, k, v] = kv as unknown as [string, string, string];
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
  return out;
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

// ---- the range, the helper and the end -------------------------------------------------------------------------------------

type Ctx = {
  base: number;
  spare: number;
  host: HostFacts;
  helperPid: number;
  kills(): number; // kill lines written to the helper so far
  killSlot(slot: number): Promise<void>;
  // A child this test spawned itself, in a group of its own; slot is the slot whose id it runs as, if any.
  raw(child: ChildProcess, slot: number | undefined): ChildProcess;
};

// Starts the helper over the range of 4 slots and the spare, runs body, and ends as the header says. The leftover check
// uses no code under test (its own /proc scan), so a broken end cannot hide a process of the range.
async function inRange(body: (c: Ctx) => Promise<void>): Promise<void> {
  const base = needUid();
  const { startHelper } = await loadUid();
  const host = await hostFacts();
  const raws: ChildProcess[] = [];
  const used = new Set<number>();
  let killLines = 0;
  let helper: Awaited<ReturnType<typeof startHelper>> | undefined;
  let ok = false;
  try {
    helper = await startHelper({
      node: host.node,
      root: host.root,
      range: { uidBase: base, slots: SLOTS },
      id: randomBytes(16).toString("hex"),
    });
    assert.ok(!("code" in helper), "the helper starts: " + show(helper));
    const h = helper;
    if ("code" in h) return;
    await body({
      base,
      spare: base + SLOTS,
      host,
      helperPid: h.pid,
      kills: () => killLines,
      killSlot: async (slot) => {
        killLines++;
        const r = await h.kill(slot);
        assert.ok("ok" in r, "the helper kills slot " + String(slot) + ": " + show(r));
      },
      raw: (c, slot) => {
        if (slot !== undefined) used.add(slot);
        raws.push(c);
        return c;
      },
    });
    ok = true;
  } finally {
    if (helper !== undefined && !("code" in helper)) {
      for (const slot of used) await helper.kill(slot).catch(() => undefined);
      await helper.close().catch(() => undefined);
    }
    for (const c of raws) if (c.exitCode === null && c.signalCode === null) killGroup(c.pid);
    await until(noneOf(base, SLOTS + 1), 1_000, "the range to clear").catch(() => undefined);
    const left = holdersOfRange(base, SLOTS + 1);
    if (ok) assert.deepEqual(left, [], "processes of the range outlived the end by more than 1 s");
    else if (left.length > 0) console.error("left in the range after the end:", left);
  }
}

type Ran = { code: number | null; out: string; err: string; timedOut: boolean };

// One process in a group of its own, stdin closed, stdout and stderr read to 64 KiB, at most ms.
function runArgv(
  r: Ctx,
  argv: readonly string[],
  slot: number | undefined,
  ms: number,
): Promise<Ran> {
  const [cmd, ...args] = argv;
  assert.ok(cmd, "an argv");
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
  return new Promise<Ran>((resolve) => {
    let timedOut = false;
    const t = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, ms);
    child.on("error", (e) => {
      clearTimeout(t);
      resolve({ code: null, out, err: err + "spawn error: " + e.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, out, err, timedOut });
    });
  });
}

// Size and mtime, to the nanosecond, of each file as it is.
function snapshot(files: readonly string[]): Map<string, string> {
  assert.ok(files.length <= 4096, "the package list has " + String(files.length) + " entries");
  const out = new Map<string, string>();
  for (const f of files) {
    const st = lstatSync(f, { bigint: true });
    out.set(f, String(st.size) + ":" + String(st.mtimeNs));
  }
  return out;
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
  // The ids the shell runs as, when they are not the slot's; with them no probe runs.
  noProbe?: { uid: number; gid: number; who: Who };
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
    const probe = await runArgv(r, [...edited, ...args], o.slot, 6_000);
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
    node: host.node,
    root: host.root,
    packageFiles: host.packageFiles,
  };
  const reporter = join(host.root, "test/fixtures/process/reporter.sh");
  const argv = spawnArgv(edited, limitShell(), shellArgs(input), ["/bin/sh", reporter, "a b"]);
  const ran = await runArgv(r, argv, o.slot, 8_000);
  const after = snapshot(host.packageFiles);
  const why =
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

const ids = (o: Outcome): string[] => [...new Set(o.pairs.map((p) => p[0]))].sort();

// ---- 6c.L01 to 6c.L03 ------------------------------------------------------------------------------------------------------

test(
  "6c.L01 K1: the real slot argv: the shell refuses nothing and the probe shows every attempt failing",
  K1,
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
      assert.deepEqual(o.pairs, [], "no refusal under the real argv: " + o.why);
      assertSet(o);
    });
  },
);

test(
  "6c.L02 K1: without --no-new-privs the shell refuses no-new-privs and nothing the note does not name",
  K1,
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
  K1,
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
  K1,
  async (t) => {
    await inRange(async (r) => {
      // The shell runs as the helper's uid, which is not a slot's, with every capability set empty as the slot argv leaves
      // it. It runs ONLY the reporter in reach mode: no probe, no canary, no other code. No kill line has been written yet.
      // Signals compare ids alone, so the spare's ids signal the helper. Reading /proc/<pid>/environ needs ptrace read
      // access, which also requires the target's permitted capabilities to be a subset of the reader's (or CAP_SYS_PTRACE).
      // The helper holds CAP_SETUID and this reader holds none, so the read is denied and helper-environ is absent.
      assert.equal(r.kills(), 0, "no kill line has been written to the helper");
      const o = await reachRun(t, r, {
        slot: 0,
        edit: asId((b) => b + SLOTS),
        noProbe: {
          uid: r.spare,
          gid: r.spare,
          who: { host: false, helper: true, hostEnviron: false, helperEnviron: false },
        },
      });
      assert.equal(r.kills(), 0, "still no kill line: " + o.why);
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
  "6c.L05 K1: uid and gid 0 with the rest kept: host-signal is refused, and the host's environ stays unreadable",
  K1,
  async (t) => {
    await inRange(async (r) => {
      // The shell runs as uid 0 with every capability set empty (no-new-privs, bounding and inheritable sets cleared, so the
      // exec of a root process leaves nothing permitted). It runs ONLY the reporter in reach mode: no probe, no canary, no
      // other code. The test is uid 0 too, so the shell can signal the host (ids alone decide a signal). It cannot read the
      // host's environ: ptrace read access also needs the target's permitted capabilities to be a subset of the reader's,
      // and the host holds capabilities where this reader holds none. The shell also refuses what uid 0 owns (dev-null-owner,
      // owned-mount) where the mounts are not read-only; the test computes those from its own reads.
      const o = await reachRun(t, r, {
        slot: 0,
        edit: asId(() => 0),
        noProbe: {
          uid: 0,
          gid: 0,
          who: { host: true, helper: false, hostEnviron: false, helperEnviron: false },
        },
      });
      assert.ok(has(o, "host-signal", String(r.host.pid)), "host-signal names the host: " + o.why);
      assert.equal(has(o, "host-environ"), false, "the host's environ is unreadable: " + o.why);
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
  K1,
  async (t) => {
    const tmp = realpathSync(tmpdir());
    const tmpRow = mounts().find((m) => m.point === tmp);
    assert.ok(
      tmpRow?.fstype === "tmpfs",
      "6c.L06 needs TMPDIR to be the root of a tmpfs mount (section 5's --tmpfs /run/restact-tmp); " +
        tmp +
        " is not: it will not change the mode of another directory",
    );
    const tmpMode = statSync(tmp).mode & 0o7777;
    let copy: string | undefined;
    try {
      await inRange(async (r) => {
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
          "the copy is " + String(total) + " bytes, over 12 MiB: it would not fit the 16 MiB tmpfs",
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

        // The slot must reach the copy: the mount's root is 0711 for the test's duration (search, no list).
        chmodSync(tmp, 0o711);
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
      });
    } finally {
      if (copy !== undefined) rmSync(copy, { recursive: true, force: true });
      chmodSync(tmp, tmpMode);
    }
  },
);

test(
  "6c.L07 K1: a 0644 file at /run/secrets/restact-test: secret-readable names it",
  K1,
  async (t) => {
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
      if (madeFile) unlinkSync(file);
      if (madeDir) rmdirSync(dir);
    }
  },
);

// ---- 6c.L08: siblings -------------------------------------------------------------------------------------------------------

test(
  "6c.L08 K1: a shell in slot 0 cannot signal or read the environ of slot 1's shell, and can signal its own slot's",
  K1,
  async (t) => {
    await inRange(async (r) => {
      // 3 slot processes: a sleep in slot 1, a sleep in slot 0, and the attacking shell in slot 0, each under 16 MiB.
      const holder = async (slot: number): Promise<{ child: ChildProcess; pid: number }> => {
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
      };
      const one = await holder(1);
      const same = await holder(0);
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
  "6c.L09 K1: skip mode under the uid preset: no reach line, the start passes and the shell still runs as its slot",
  K1,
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
      const input: ShellInput = {
        mode: "skip",
        dataBytes: CANARY_DATA,
        taskLimit: checked.taskLimit as number,
        hostPid: r.host.pid,
        hostPidNamespace: r.host.pidNamespace,
        helperPid: r.helperPid,
        node: r.host.node,
        root: r.host.root,
        packageFiles: r.host.packageFiles,
      };
      const command = [
        'while read -r k a b _; do case $k in Uid: | Gid:) echo "id $k $a $b" >&2 ;; esac; done </proc/$$/status',
        // "Max processes  <soft>  <hard>  processes": two name words, then the two limits.
        'while read -r k1 k2 a b _; do case "$k1 $k2" in "Max processes") echo "tasks $a $b" >&2 ;; esac; done </proc/$$/limits',
      ].join("\n");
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

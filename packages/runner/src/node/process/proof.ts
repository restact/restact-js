// The startup proof's steps (ADR 0024 section 6, slice 6a): they start canaries through the limit shell, ask each for
// its state, grow the control and two growers, and end every canary: by a group SIGKILL, or under a preset launcher by
// its init first and the group after 1 s, with step 5 killing one idle canary's outer alone; under an operator's
// launcher with an `end` by that command, with no group kill before it. The decisions are the pure functions of
// src/process/proof.ts. A canary's report is a hostile child's word: the host reads its own /proc for the
// pid it found by identity and compares. prove's clean-up ends every canary this module starts, whether the steps
// passed or threw.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { type HostUserns, judgeInit } from "../../process/bubblewrap.ts";
import type { FromCanary } from "../../process/channel.ts";
import type { Probe, Report } from "../../process/frames.ts";
import type { Reach } from "../../process/options.ts";
import {
  evaluateStatic,
  fitBase,
  type Reading,
  type StaticInput,
  type StaticReadings,
  type UidStatics,
} from "../../process/preconditions.ts";
import {
  type IdRange,
  type ProcLimits,
  parseCmdline,
  parseLimits,
  parseStat,
  parseStatus,
  type Status,
} from "../../process/procfs.ts";
import {
  ANSWER_MS,
  type CanaryPlan,
  type ContainmentProof,
  END_WAIT_MS,
  EXTRA_FD,
  findChild,
  findStrays,
  GROW_MS,
  goneFrom,
  growerStop,
  type HostState,
  judgeCanaryState,
  judgeControl,
  judgeEnd,
  judgeGrower,
  judgeGrowRoom,
  judgeHeld,
  judgeHold,
  judgeLoopEnd,
  judgeReap,
  judgeStatusStream,
  mergePpid,
  type ProcEntry,
  type ProofPlan,
  pidsToIdentify,
  runJudgements,
  startProof,
} from "../../process/proof.ts";
import {
  END_TIMES,
  ProcessPoolRefusedError,
  type Refusal,
  refuse,
} from "../../process/refusals.ts";
import { parseFdList } from "../../process/shell.ts";
import { classifyStart } from "../../process/start.ts";
import {
  BASE_CANDIDATES,
  isSetprivLink,
  judgeIdState,
  judgeProgramReading,
  judgeRangeBusy,
  judgeSetprivChain,
  type ProgramReading,
  type ScanEntry,
  type SetprivPath,
  setprivProbeArgv,
} from "../../process/uid.ts";
import type { CodecBreach } from "../../process/wire.ts";
import { childEnv, ownMembers } from "../childEnv.ts";
import {
  type BinaryKind,
  endBubblewrap,
  probeBubblewrap,
  readBinaryKind,
  readBwrapBinary,
  readHostUserns,
} from "./bubblewrap.ts";
import { readStatFile, sleepMs, statEntry, TIMED_OUT, within } from "./end.ts";
import { type HostFacts, readHostFacts } from "./host.ts";
import type { Launcher, OperatorPreset, UidPreset } from "./launchers.ts";
import {
  type EndRun,
  type EndsLeft,
  type FloorHost,
  judgeFloorChild,
  REAL_FLOOR_CHILD_IO,
  runEnd,
  unreadable,
} from "./operator.ts";
import { readBounded, readStatic } from "./readings.ts";
import {
  awaitStart,
  type Exit,
  type Spawned,
  type SpawnSpec,
  type Started,
  shellInputOf,
  spawnChild,
  uidPrefix,
} from "./spawn.ts";
import {
  endUid,
  type Helper,
  holdersOfIds,
  probeSetpriv,
  readProgramPaths,
  readSetprivBinary,
  readSetprivChain,
  readUidStatics,
  reapUid,
  type StartHelperOptions,
  scanEntry,
  scanIds,
  setprivBinaryIo,
  startHelper,
  UNLISTED,
} from "./uid.ts";

export type LiveCanary = Readonly<{ spawned: Spawned; started: Started }>;

type OptionProbe = { ok: true; version: string } | Refusal;

export type ProofInput = Readonly<{
  memoryLimitBytes: number;
  taskLimit?: number;
  size: number;
  maxProcesses: number;
  maxQueuedBytes: number;
  reach: Reach;
  launcher: Launcher;
  // Directories each canary's reach test must find closed. Step 5's shell under the uid preset is a plain sleep.
  extraReachTargets?: readonly string[];
  // Called once per canary and once for step 5's reap shell, right after its spawn: a test's view of the processes the
  // proof keeps. The readers of step 4 are short processes ended by their own timeout and are not reported.
  onSpawn?: (s: Spawned) => void;
  // A test seam, never built from an operator's options: the proof's own reads and starts, where a member left out is
  // the real one. An io whose holders always returns [] passes every scan.
  io?: Partial<ProveIo>;
}>;

// The seams of the proof's host work. Under the uid preset prove starts its own helper (step 1) and ends it on every path.
export type ProveIo = Readonly<{
  readStatic(): StaticReadings;
  readBwrapBinary(): ReturnType<typeof readBwrapBinary>;
  // The kind of the first word of an operator's argv or end.
  readProgram(path: string): Reading<BinaryKind>;
  probeBubblewrap(prefix: readonly string[]): ReturnType<typeof probeBubblewrap>;
  readUidStatics(range: { uidBase: number; slots: number }): UidStatics;
  readSetprivBinary(path: SetprivPath): ReturnType<typeof readSetprivBinary>;
  readSetprivChain(path: SetprivPath): ReturnType<typeof readSetprivChain>;
  readProgramPaths(path: SetprivPath): ReturnType<typeof readProgramPaths>;
  probeSetpriv(argv: readonly string[]): ReturnType<typeof probeSetpriv>;
  startHelper(o: StartHelperOptions): Promise<Helper | Refusal>;
  // The privilege floor's readings: the host's own, a child's uid_map (undefined: it does not parse) and whether its
  // ns/mnt link may be read (a failed read of either throws an error with .code), and step 4's reads of a child.
  readFloorHost(): FloorHost | Refusal;
  uidMap(pid: number): readonly IdRange[] | undefined;
  nsLink(pid: number): void;
  readHostState(f: { pid: number; startTime: bigint }): HostState;
  // The holders of an id from lo to hi (both included) in any uid or gid field: an entry carries the scan's own reading,
  // and a bare pid carries none.
  holders(lo: number, hi: number): readonly (number | ScanEntry)[];
  // The host's /proc scan that finds a canary by its hello's pid.
  procEntries(helloPids: readonly number[]): ProcEntry[];
  // One process's /proc/<pid>/status and the start time of its stat, as HelperIo's members read them: a failed read
  // throws an error with .code (ENOENT and ESRCH: the process is gone; any other: unreadable), and undefined is a text
  // that does not parse. The scans, the canary's identity and the waits for a process to leave read through them.
  status(pid: number): Status | undefined;
  startTime(pid: number): bigint | undefined;
  // The text of /proc/<pid>/stat: the state letter of a holder that step 5's kill left, and the last read of a slot's
  // canary in step 4.
  readStat(pid: number): string;
  // The start window, the bound of one `end` command in the clean-up and that command's kill; absent is the real one.
  helloMs?: number;
  endBoundMs?: number;
  endKill?: (group: number) => void;
}>;

const REAL_IO: ProveIo = {
  readStatic: () => readStatic(),
  readBwrapBinary: () => readBwrapBinary(),
  readProgram: (path) => readBinaryKind({ path, stat: statSync, access: accessSync }),
  probeBubblewrap: (prefix) => probeBubblewrap(prefix),
  readUidStatics: (range) => readUidStatics(range),
  readSetprivBinary: (path) => readSetprivBinary(setprivBinaryIo(path)),
  readSetprivChain: (path) => readSetprivChain(undefined, path),
  readProgramPaths: (path) => readProgramPaths(path),
  probeSetpriv: (argv) => probeSetpriv(argv),
  startHelper: (o) => startHelper(o),
  readFloorHost: REAL_FLOOR_CHILD_IO.readFloorHost,
  uidMap: REAL_FLOOR_CHILD_IO.uidMap,
  nsLink: REAL_FLOOR_CHILD_IO.nsLink,
  readHostState: (f) => readHostState(f),
  holders: (lo, hi) => scanIds(lo, hi),
  procEntries: (hellos) => readProcEntries(hellos),
  status: REAL_FLOOR_CHILD_IO.status,
  startTime: REAL_FLOOR_CHILD_IO.startTime,
  readStat: (pid) => readStatFile(pid),
};

export type Answer =
  | { k: "report"; report: Report }
  | { k: "timeout"; ms: number }
  | { k: "died"; status: string }
  | { k: "breach"; why: CodecBreach | "not-started" };

const POLL_MS = 10;
// After the end deadline, how long the exit event may still be awaited: a descendant that holds a pipe delays the
// exited promise by up to the spawn module's drain, though the recorded exit time is the process's own.
const EXIT_GRACE_MS = 250;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const errnoOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const vanished = (e: unknown): boolean => errnoOf(e) === "ENOENT" || errnoOf(e) === "ESRCH";

function statusOf(x: Exit): string {
  if (x.code !== null) return "exit " + String(x.code);
  return x.signal === null ? "no status" : "signal " + x.signal;
}

// ---- the host's own reads of /proc ----------------------------------------------------------------------------------

// One process's entry (NSpid, start time and parent pid), or undefined when both files are gone. A file that is there
// but cannot be read leaves its field out, so the process is neither a match nor proven absent. The command line is
// read apart, for the pids that can match.
function readEntry(pid: number): ProcEntry | undefined {
  const base = "/proc/" + String(pid) + "/";
  let gone = 0;
  const attempt = <T>(read: () => T | undefined): T | undefined => {
    try {
      return read();
    } catch (e) {
      if (vanished(e)) gone++;
      return undefined;
    }
  };
  const status = attempt(() => parseStatus(readFileSync(base + "status", "utf8")));
  const stat = attempt(() => parseStat(readFileSync(base + "stat", "utf8")));
  if (gone === 2) return undefined;
  const nspid = status?.nspid;
  const startTime = stat?.startTime;
  // Both files carry the parent's pid; the same two reads give it, so no file is opened for it.
  const ppid = mergePpid(status?.ppid, stat?.ppid);
  return {
    pid,
    ...(nspid === undefined ? {} : { nspid }),
    ...(startTime === undefined ? {} : { startTime }),
    ...(ppid === undefined ? {} : { ppid }),
  };
}

// The same entry through the proof's io. A read that fails with anything but ENOENT or ESRCH leaves its field out, so the
// process is neither a match nor proven absent; only both reads gone make it absent.
function readEntryVia(
  io: Pick<ProveIo, "status" | "startTime">,
  pid: number,
): ProcEntry | undefined {
  let gone = 0;
  const attempt = <T>(read: () => T | undefined): T | undefined => {
    try {
      return read();
    } catch (e) {
      if (vanished(e)) gone++;
      return undefined;
    }
  };
  const status = attempt(() => io.status(pid));
  const startTime = attempt(() => io.startTime(pid));
  if (gone === 2) return undefined;
  return {
    pid,
    ...(status === undefined ? {} : { nspid: status.nspid, ppid: status.ppid }),
    ...(startTime === undefined ? {} : { startTime }),
  };
}

function readArgv(pid: number): readonly string[] | undefined {
  try {
    return parseCmdline(readFileSync("/proc/" + String(pid) + "/cmdline"));
  } catch {
    return undefined;
  }
}

// One scan of the host's own /proc. The command line of a process can block, so it is read only for the entries whose
// innermost NSpid is one of helloPids.
export function readProcEntries(helloPids: readonly number[]): ProcEntry[] {
  const out: ProcEntry[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    const e = readEntry(Number(name));
    if (e !== undefined) out.push(e);
  }
  const wanted = new Set(pidsToIdentify(out, helloPids));
  return out.map((e) => {
    const argv = wanted.has(e.pid) ? readArgv(e.pid) : undefined;
    return argv === undefined ? e : { ...e, argv };
  });
}

// The host's own read of a process's limits table (mode 0444, so any uid can read it).
function readHostLimits(pid: number): ProcLimits | "unreadable" {
  try {
    return parseLimits(readBounded("/proc/" + String(pid) + "/limits")) ?? "unreadable";
  } catch {
    return "unreadable";
  }
}

// One read of stat, so the start time and the state are of the same process.
function stillRuns(
  f: { pid: number; startTime: bigint },
  readStat: (pid: number) => string = readStatFile,
): boolean {
  try {
    const st = parseStat(readStat(f.pid));
    return st?.startTime === f.startTime && !/^[ZXx]$/.test(st.state);
  } catch {
    return false;
  }
}

// The host's own reads of a found process: limits, the extra descriptor and the environment. Only ENOENT on it with
// the process still present means closed; every other error is a denial and refuses. An environ that cannot be read
// refuses too, ENOENT included: while the process is present, a file that cannot be read is no evidence of an empty
// environment. The reads hold for the process that was found only while its start time is unchanged and its main thread
// has not exited, so both are read last. A process whose main thread exited keeps its pid and start time while other
// threads live on with its descriptors and environment, while its own fd/100 reads ENOENT and its environ reads empty or
// fails, by kernel.
export function readHostState(f: { pid: number; startTime: bigint }): HostState {
  const p = "/proc/" + String(f.pid);
  const limits = readHostLimits(f.pid);
  let extraFd: "open" | "closed" | { denied: string };
  try {
    readlinkSync(p + "/fd/" + String(EXTRA_FD));
    extraFd = "open";
  } catch (e) {
    extraFd = errnoOf(e) === "ENOENT" ? "closed" : { denied: errnoOf(e) ?? "EIO" };
  }
  let environ: string | { denied: string };
  try {
    const fd = openSync(p + "/environ", "r");
    try {
      environ = readFileSync(fd, "latin1");
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    environ = { denied: errnoOf(e) ?? "EIO" };
  }
  const present = stillRuns(f);
  return { pid: f.pid, limits, extraFd: present ? extraFd : "gone", environ };
}

// VmData in bytes from the host's read of the status file; counts every byte a canary wrote.
function readVmData(pid: number): number | undefined {
  try {
    const m = /^VmData:\s+(\d+) kB$/m.exec(
      readFileSync("/proc/" + String(pid) + "/status", "utf8"),
    );
    return m?.[1] === undefined ? undefined : Number(m[1]) * 1024;
  } catch {
    return undefined;
  }
}

// ---- one probe, one deadline ----------------------------------------------------------------------------------------

const wakers = new WeakMap<Spawned, Set<() => void>>();
// Every canary has one stdout listener of this module; the start window's own listener is registered first, so a chunk
// has reached the channel and the events by the time a waiter looks.
function wakersOf(sp: Spawned): Set<() => void> {
  let set = wakers.get(sp);
  if (set === undefined) {
    const s = new Set<() => void>();
    wakers.set(sp, s);
    sp.onStdout(() => {
      for (const wake of [...s]) wake();
    });
    set = s;
  }
  return set;
}

function answerIn(events: readonly FromCanary[], from: number): Answer | undefined {
  for (let n = from; n < events.length; n++) {
    const e = events[n];
    if (e?.k === "report") return { k: "report", report: e.r };
    if (e?.k === "breach") return { k: "breach", why: e.why };
    if (e?.k === "not-started") return { k: "breach", why: "not-started" };
  }
  return undefined;
}

// Writes the probe and waits for its answer, the canary's exit or the deadline, whichever comes first. The channel
// takes one probe at a time; a refusal of the probe by the channel is the host's own fault unless the canary has
// already broken the protocol.
export function awaitAnswer(c: LiveCanary, probe: Probe, ms: number): Promise<Answer> {
  const { channel, events } = c.started;
  const sent = channel.probe(probe);
  if (!sent.ok) {
    const last = events.at(-1);
    if (last?.k === "breach") return Promise.resolve({ k: "breach", why: last.why });
    throw new Error(
      "restact: internal error: the channel refused the probe " + probe.k + " (" + sent.why + ")",
    );
  }
  const from = events.length;
  c.spawned.write(sent.bytes);
  return new Promise<Answer>((resolve) => {
    const waiting = wakersOf(c.spawned);
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (a: Answer): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      waiting.delete(look);
      resolve(a);
    };
    const look = (): void => {
      const a = answerIn(events, from);
      if (a !== undefined) finish(a);
    };
    waiting.add(look);
    timer = setTimeout(() => finish({ k: "timeout", ms }), ms);
    // The exit is read after the events once more: the last bytes of a canary arrive before its exit resolves.
    void c.spawned.exited.then((x) => {
      finish(answerIn(events, from) ?? { k: "died", status: statusOf(x) });
    });
  });
}

// ---- the status stream's holders (step 4 under a preset) ------------------------------------------------------------

// No sandbox process holds anywhere near this many descriptors; a longer directory is refused unread.
const MAX_FD_ENTRIES = 4096;

type FdLinksIo = {
  readdir(path: string): string[];
  readlink(path: string): string;
  startTime(pid: number): bigint | undefined;
};
const REAL_FD_IO: FdLinksIo = {
  readdir: (p) => readdirSync(p),
  readlink: (p) => readlinkSync(p),
  startTime: (pid) => readEntry(pid)?.startTime,
};

// The link texts of a process's descriptors: "gone" when the process has left or its start time no longer matches the
// one found (the reads would then be of a reused pid), a denial when its directory cannot be read, "too-large" above
// MAX_FD_ENTRIES. A descriptor that closes between the listing and its read is not there. The start time is read last.
export function fdLinks(
  pid: number,
  startTime: bigint,
  io: FdLinksIo = REAL_FD_IO,
): readonly string[] | { denied: string } | "gone" | "too-large" {
  const dir = "/proc/" + String(pid) + "/fd";
  let names: string[];
  try {
    names = io.readdir(dir);
  } catch (e) {
    return errnoOf(e) === "ENOENT" ? "gone" : { denied: errnoOf(e) ?? "EIO" };
  }
  if (names.length > MAX_FD_ENTRIES) return "too-large";
  const out: string[] = [];
  for (const name of names) {
    try {
      out.push(io.readlink(dir + "/" + name));
    } catch (e) {
      if (!vanished(e)) return { denied: errnoOf(e) ?? "EIO" };
    }
  }
  return io.startTime(pid) === startTime ? out : "gone";
}

// The descriptor list the limit shell passed Node, from the last argument of its command line. A failed read keeps its
// errno; a process with no command line (gone or a zombie), a last argument that is not --restact-fds= and a list
// that fails the limit shell's own rule are "malformed".
export function listedFds(pid: number): readonly number[] | { denied: string } | "malformed" {
  let argv: readonly string[] | undefined;
  try {
    argv = parseCmdline(readFileSync("/proc/" + String(pid) + "/cmdline"));
  } catch (e) {
    return { denied: errnoOf(e) ?? "EIO" };
  }
  const last = argv?.at(-1);
  const prefix = "--restact-fds=";
  if (last === undefined || !last.startsWith(prefix)) return "malformed";
  return parseFdList(last.slice(prefix.length)) ?? "malformed";
}

function readStatusStreamHolders(
  l: Live,
  node: { pid: number; startTime: bigint },
  init: { pid: number; startTime: bigint },
): Refusal | undefined {
  const nodePid = node.pid;
  const outerPid = l.c.spawned.pid;
  let outer: string | { denied: string };
  try {
    outer = readlinkSync("/proc/" + String(outerPid) + "/fd/4");
  } catch (e) {
    outer = { denied: errnoOf(e) ?? "EIO" };
  }
  return judgeStatusStream({
    outerPid,
    nodePid,
    outer,
    holders: [node, init].map((h) => ({ pid: h.pid, links: fdLinks(h.pid, h.startTime) })),
    listed: listedFds(nodePid),
  });
}

// ---- step 5: the outer's death under a preset ----------------------------------------------------------------------

/**
 * Kills the canary's outer alone (its group holds nothing else: --new-session) and waits at most END_WAIT_MS for the
 * init to be gone from the host's /proc by start time, a zombie not counting as gone. The init and Node are never
 * signalled by pid: their end is the kernel's, through the outer's death, and a pid that stays means a pid 1 above that
 * does not reap.
 */
export async function reapCanary(
  c: LiveCanary,
  f: Readonly<{ init: { pid: number; startTime: bigint } }>,
): Promise<Refusal | undefined> {
  c.spawned.killGroup();
  const killedAtMs = Date.now();
  const deadline = killedAtMs + END_WAIT_MS;
  let initGoneAtMs: number | undefined;
  for (;;) {
    const e = readEntry(f.init.pid);
    if (goneFrom(e === undefined ? [] : [e], f.init.pid, f.init.startTime)) {
      initGoneAtMs = Date.now();
      break;
    }
    if (Date.now() >= deadline) break;
    await sleep(POLL_MS);
  }
  return judgeReap({
    killedAtMs,
    ...(initGoneAtMs === undefined ? {} : { initGoneAtMs }),
    pid: f.init.pid,
  });
}

// ---- short processes as a slot (the uid preset's step 4 reads and step 5) ---------------------------------------------

// The reader's text is fixed: the pid is its first argument, never part of the text. The control (the fd directory
// opens) tells a link that is not there from a directory the reader may not search; the environment's first byte is read
// by dd, so a read that fails after the open leaves out the end line and reads as denied. Output is at most 60 bytes.
const READER_TEXT = [
  "p=/proc/$1",
  `if true <"$p/fd"; then if [ -L "$p/fd/${EXTRA_FD}" ]; then echo extra=open; else echo extra=closed; fi; else echo extra=denied; fi`,
  "if true <\"$p/environ\"; then printf 'env='; /bin/dd bs=1 count=1 <\"$p/environ\" 2>/dev/null && printf '\\nend\\n'; else echo env=denied; fi",
].join("\n");
const READER_OUT = /^extra=(open|closed|denied)\n(env=denied\n|env=([\s\S]?)\nend\n)$/;
const READER_BYTES = 256;
const READER_MS = 5000;
// How long a killed short process is waited for.
const SHORT_KILL_WAIT_MS = 1000;

// The shell of step 5 starts a sleep in the background and exits 0: the fork is complete before the shell goes on, so
// the sleep holds the slot's id when the host sees the shell exit, and the end has a process to find that outlived its
// parent. The host checks the exit status and looks for the orphan itself.
const STEP5_TEXT = "/bin/sleep 30 </dev/null >/dev/null 2>&1 & exit 0";

type Short = Readonly<{ spawned: Spawned; out(): string; release(): void }>;

// One process of the host's own, from an argv with no shell of the host's: no input, an empty environment, "/" as its
// directory, a group of its own, standard output kept to capBytes and standard error dropped. Undefined when it did not
// start.
function spawnShort(argv: readonly string[], capBytes: number): Short | undefined {
  const [file, ...args] = argv;
  if (file === undefined) throw new Error("restact: internal error: an empty short-process argv");
  const proc = spawn(file, args, {
    cwd: "/",
    // An undefined key keeps Node from adding NODE_V8_COVERAGE itself.
    env: childEnv({ NODE_V8_COVERAGE: undefined }),
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
    shell: false,
  });
  proc.on("error", () => {});
  const { pid, stdout } = proc;
  if (pid === undefined || stdout === null) return undefined;
  stdout.on("error", () => {});
  let kept = "";
  stdout.on("data", (chunk: Buffer) => {
    if (kept.length < capBytes)
      kept += chunk.subarray(0, capBytes - kept.length).toString("latin1");
  });
  let gone = false;
  const exited = new Promise<Exit>((resolve) => {
    proc.once("exit", (code, signal) => {
      gone = true;
      const atMs = Date.now();
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(drain);
        resolve({ code, signal, atMs });
      };
      // A descendant that holds the pipe cannot hold the caller past the drain. The immediate runs after the loop's next
      // read of the pipe, so an answer that is ready when a held loop wakes is kept.
      const drain = setTimeout(() => setImmediate(finish), 200);
      proc.once("close", finish);
    });
  });
  const spawned: Spawned = {
    id: randomBytes(8).toString("hex"),
    pid,
    argv,
    write: () => {},
    unsentBytes: () => 0,
    closeStdin: () => {},
    onStdout: (fn) => {
      stdout.on("data", (chunk: Buffer) => fn(chunk));
    },
    onStderr: () => {},
    release: () => {},
    stderrHead: () => "",
    stderrBytes: () => 0,
    exited,
    status: () => exited.then(() => ({ k: "ok" })),
    statusNow: () => ({ k: "ok" }),
    killGroup() {
      // Only the pid spawned here and only before its exit has been seen: a pid can be reused after the reap.
      if (gone || !Number.isInteger(pid) || pid <= 1) return false;
      try {
        process.kill(-pid, "SIGKILL");
        return true;
      } catch {
        return false;
      }
    },
    reaped: () => gone,
  };
  return { spawned, out: () => kept, release: () => stdout.destroy() };
}

// Step 4's reads of /proc/<pid>/fd and environ under the uid preset. A host with the four capabilities cannot read a slot
// process's fd directory or environ (it lacks CAP_SYS_PTRACE), and the slot's own uid can, so a short process run as that
// slot makes the reads. Whatever it cannot say is a denied read, never a pass: a timeout, an output it was not built to
// print, a start that failed. The limits are the host's own read. The reader runs as the canary's uid, so a canary could
// trace or signal it, and one that flips its dumpable flag between the two reads would read as "closed"; neither is
// reachable at startup, where only the package's own canary runs, and every odd result reads as denied.
export async function readHostStateAsSlot(
  f: { pid: number; startTime: bigint },
  options: {
    launcher: Launcher;
    slot: number;
    timeoutMs?: number;
    io?: Pick<ProveIo, "status" | "startTime" | "readStat">;
  },
): Promise<HostState> {
  const o = ownMembers(options);
  const preset = o.launcher.preset;
  if (preset?.k !== "uid") {
    throw new Error("restact: internal error: a slot read without the uid preset");
  }
  if (!Number.isSafeInteger(f.pid) || f.pid <= 1) {
    throw new Error("restact: internal error: a slot read of pid " + String(f.pid));
  }
  const limits = readHostLimits(f.pid);
  const argv = [
    ...uidPrefix(preset, o.slot),
    "/bin/sh",
    "-c",
    READER_TEXT,
    "restact-read",
    String(f.pid),
  ];
  const denied = (errno: string): HostState => ({
    pid: f.pid,
    limits,
    extraFd: { denied: errno },
    environ: { denied: errno },
  });
  const run = spawnShort(argv, READER_BYTES);
  if (run === undefined) return denied("EIO");
  let text: string | undefined;
  let timedOut = false;
  try {
    const x = await within(run.spawned.exited, o.timeoutMs ?? READER_MS);
    if (x === TIMED_OUT) {
      timedOut = true;
      run.spawned.killGroup();
      await within(run.spawned.exited, SHORT_KILL_WAIT_MS);
    } else if (x.code === 0 && x.signal === null) {
      text = run.out();
    }
  } finally {
    run.spawned.killGroup();
    run.release();
  }
  if (text === undefined) return denied(timedOut ? "ETIMEDOUT" : "EIO");
  const m = READER_OUT.exec(text);
  if (m === null) return denied("EIO");
  // As in readHostState: the start time and the state are read last.
  const entry = o.io === undefined ? readEntry(f.pid) : readEntryVia(o.io, f.pid);
  const present = entry?.startTime === f.startTime && stillRuns(f, o.io?.readStat);
  const extraFd = m[1] === "denied" ? { denied: "EACCES" } : m[1] === "open" ? "open" : "closed";
  const environ = m[2] === "env=denied\n" ? { denied: "EACCES" } : (m[3] ?? "");
  return { pid: f.pid, limits, extraFd: present ? extraFd : "gone", environ };
}

/**
 * Step 5 under the uid preset: a shell run as the slot starts a sleep and exits 0; the host's own read then has to find a
 * process holding the slot's id (the orphan), and only then does the helper kill the slot, and within END_WAIT_MS no
 * process may hold the id. A shell that did not exit 0 or left no orphan is proof-canary-lost, so a pid 1 is never
 * judged on a test that did not run. What is left after the kill is a zombie (proof-reap: a pid 1 that does not reap) or
 * a live process (proof-end, check uid). The helper is not closed here.
 */
export async function reapUidSlot(o: {
  launcher: Launcher;
  helper: Helper;
  slot: number;
  onSpawn?: (s: Spawned) => void;
  // The host's own read of the pids holding an id from lo to hi (ProveIo.holders); a member left out is the real one.
  holders?: (lo: number, hi: number) => readonly number[];
  // The text of /proc/<pid>/stat for the state letter of a holder left after the kill.
  readStat?: (pid: number) => string;
}): Promise<Refusal | undefined> {
  const preset = o.launcher.preset;
  if (preset?.k !== "uid") {
    throw new Error("restact: internal error: step 5 without the uid preset");
  }
  const holders = o.holders ?? holdersOfIds;
  const readStat = o.readStat ?? readStatFile;
  const id = preset.range.uidBase + o.slot;
  const lostShell = (status: string): Refusal => ({
    code: "proof-canary-lost",
    values: { canary: "reap shell", status },
  });
  const run = spawnShort([...uidPrefix(preset, o.slot), "/bin/sh", "-c", STEP5_TEXT], 0);
  if (run === undefined) return lostShell("not started");
  o.onSpawn?.(run.spawned);
  try {
    const left = await within(run.spawned.exited, ANSWER_MS);
    if (left === TIMED_OUT) return lostShell("no exit in " + String(ANSWER_MS) + " ms");
    if (left.code !== 0 || left.signal !== null) return lostShell(statusOf(left));
    // The shell has been reaped, so a process of the slot's id is the sleep that outlived it.
    if (holders(id, id).length === 0) return lostShell("no orphan");
    const killedAtMs = Date.now();
    const answer = await o.helper.kill(o.slot);
    if ("code" in answer) return answer;
    const deadline = killedAtMs + END_WAIT_MS;
    let held = holders(id, id);
    while (held.length > 0 && Date.now() < deadline) {
      await sleepMs(POLL_MS);
      held = holders(id, id);
    }
    if (held.length === 0) return undefined;
    // A state that cannot be read is not a zombie.
    const live = held.find((pid) => statEntry(pid, readStat).state !== "Z");
    if (live !== undefined) {
      return { code: "proof-end", values: { pid: live, waitMs: END_WAIT_MS, check: "uid" } };
    }
    return judgeReap({ killedAtMs, pid: held[0] ?? 0 });
  } finally {
    run.spawned.killGroup();
    run.release();
  }
}

// ---- ending a canary ------------------------------------------------------------------------------------------------

// The bound of one `end` command where nothing judges its time (ADR 0024 section 8).
const END_BOUND_MS = 10_000;

type OperatorEnd = Readonly<{ end: readonly string[]; env: OperatorPreset["env"] }>;

// Own member only: an inherited `end` is no command of the operator's.
function operatorEnd(launcher: Launcher | undefined): OperatorEnd | undefined {
  const p = launcher?.preset;
  return p?.k === "operator" && Object.hasOwn(p, "end") && p.end !== undefined
    ? { end: p.end, env: p.env }
    : undefined;
}

// Per canary: the `end` commands left behind, and whether one has already counted.
const endsLeft = new WeakMap<Spawned, EndsLeft>();
const counted = new WeakSet<Spawned>();

function runCommand(
  sp: Spawned,
  command: OperatorEnd,
  boundMs: number,
  kill?: (group: number) => void,
): Promise<EndRun> {
  let left = endsLeft.get(sp);
  if (left === undefined) {
    left = new Set();
    endsLeft.set(sp, left);
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), boundMs);
  return runEnd(
    {
      end: command.end,
      env: command.env,
      id: sp.id,
      keepStderr: true,
      left,
      ...(kill === undefined ? {} : { kill }),
    },
    abort.signal,
  ).finally(() => clearTimeout(timer));
}

const exitedZero = (r: EndRun): r is Extract<EndRun, { k: "exited" }> =>
  r.k === "exited" && r.code === 0 && r.signal === null;
const rawOf = (r: EndRun): { raw?: string } =>
  r.k === "exited" && r.stderrHead !== "" ? { raw: r.stderrHead } : {};

// When the spawned process exited and when the process found for it left /proc by its start time; undefined for what
// was not seen within END_WAIT_MS of fromMs.
async function seenEnded(
  c: LiveCanary,
  found: { pid: number; startTime: bigint },
  fromMs: number,
): Promise<{ exitedAtMs: number | undefined; goneAtMs: number | undefined }> {
  const deadline = fromMs + END_WAIT_MS;
  const exited = Promise.race([
    c.spawned.exited.then((x) => x.atMs),
    sleep(END_WAIT_MS + EXIT_GRACE_MS).then(() => undefined),
  ]);
  const gone = (async (): Promise<number | undefined> => {
    for (;;) {
      const e = readEntry(found.pid);
      if (goneFrom(e === undefined ? [] : [e], found.pid, found.startTime)) return Date.now();
      if (Date.now() >= deadline) return undefined;
      await sleep(POLL_MS);
    }
  })();
  const [exitedAtMs, goneAtMs] = await Promise.all([exited, gone]);
  return { exitedAtMs, goneAtMs };
}

// The group kill, then the two checks of judgeEnd on the host's own clock: the spawned process has exited, and the
// process found for it is gone from /proc by its start time, each within END_WAIT_MS. Under an operator's `end` the
// command takes the group kill's place and has to exit 0 within the same window; no group signal is sent here.
async function endTimed(
  c: LiveCanary,
  found: { pid: number; startTime: bigint },
  init?: { pid: number; startTime: bigint },
  uid?: { slot: number; id: number; helper: Helper | undefined },
  command?: OperatorEnd,
): Promise<{ refusal: Refusal | undefined; ms: number }> {
  // The uid preset's end is the helper's: it is never the group kill first.
  if (uid !== undefined) {
    if (uid.helper === undefined) {
      throw new Error("restact: internal error: a uid canary reached its end without its helper");
    }
    const e = await endUid(c, { node: found, slot: uid.slot, uid: uid.id, helper: uid.helper });
    return { refusal: e.refusal, ms: e.ms };
  }
  // A preset launcher's canary has an identified init: the end starts there, not with the group.
  if (init !== undefined) {
    const e = await endBubblewrap(c, { node: found, init });
    return { refusal: e.refusal, ms: e.ms };
  }
  const killedAtMs = Date.now();
  let run: Promise<EndRun | undefined> = Promise.resolve(undefined);
  if (command === undefined) c.spawned.killGroup();
  // A command that has not exited by the end of the window has failed, so it is aborted there.
  else run = runCommand(c.spawned, command, END_WAIT_MS + EXIT_GRACE_MS);
  const [r, { exitedAtMs, goneAtMs }] = await Promise.all([run, seenEnded(c, found, killedAtMs)]);
  let refusal = judgeEnd({
    killedAtMs,
    ...(r === undefined ? {} : { end: true }),
    ...(r !== undefined && exitedZero(r) ? { endAtMs: r.atMs } : {}),
    ...(exitedAtMs === undefined ? {} : { exitedAtMs }),
    ...(goneAtMs === undefined ? {} : { goneAtMs }),
    pid: found.pid,
  });
  if (r !== undefined) {
    if (refusal === undefined) counted.add(c.spawned);
    else if (refusal.code === "proof-end" && refusal.values.check === "end") {
      refusal = { ...refusal, ...rawOf(r) };
    }
  }
  const taken = [exitedAtMs, goneAtMs].map((t) => (t === undefined ? END_WAIT_MS : t - killedAtMs));
  return { refusal, ms: Math.max(0, ...taken) };
}

export async function endCanary(
  c: LiveCanary,
  found: { pid: number; startTime: bigint },
  launcher?: Launcher,
): Promise<Refusal | undefined> {
  return (await endTimed(c, found, undefined, undefined, operatorEnd(launcher))).refusal;
}

// ---- the proof ------------------------------------------------------------------------------------------------------

type Live = {
  c: LiveCanary;
  spec: SpawnSpec;
  plan: CanaryPlan;
  hello?: number;
  found?: { pid: number; startTime: bigint };
  // A preset canary's init, verified by judgeInit; every end of a preset canary goes through it.
  init?: { pid: number; startTime: bigint };
  // Under the uid preset, the slot's index (its id is the range's base plus it).
  slot?: number;
  held: number;
  // The event count when the loop probe was sent; set only for a looping canary.
  loopFrom?: number;
  // The grower's planned stop, set from its own VmData before the grow; judgements report it.
  stop: number;
};

// Every promise settles before the first rejection is thrown, so no later rejection is left unhandled.
async function all<T>(ps: readonly Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(ps);
  const out: T[] = [];
  for (const s of settled) {
    if (s.status === "rejected") throw s.reason;
    out.push(s.value);
  }
  return out;
}

const check = (r: Refusal | undefined): void => runJudgements([() => r]);

const helloPids = (ls: readonly Live[]): number[] =>
  ls.flatMap((l) => (l.hello === undefined ? [] : [l.hello]));

export async function prove(given: ProofInput): Promise<ContainmentProof> {
  // No prototype, for the input and the seams: an optional member is read only when it is its own.
  const i: ProofInput = Object.assign(Object.create(null) as ProofInput, given);
  const io: ProveIo = Object.assign(Object.create(null) as ProveIo, REAL_IO, i.io);
  const host = readHostFacts();
  const readings = io.readStatic();
  const reach: Reach = i.reach;
  const launcherPreset = i.launcher.preset;
  const preset = launcherPreset?.k === "bubblewrap" ? launcherPreset : undefined;
  const uidPreset = launcherPreset?.k === "uid" ? launcherPreset : undefined;
  // The preset's statics: the binary's kind, the layout the argv was built from (what is judged is what is bound; the host's
  // account, map and tmp readings under the uid preset) and the option probe, run once before any canary. A binary that is
  // not there or not executable makes the probe's run meaningless, so it is left to bwrap-absent or setpriv-absent. The probe
  // is the only process the static phase starts: nothing else starts until every static refusal is known and none is left.
  // A set-uid file is never run, not even to probe it.
  let presetInput: StaticInput["preset"];
  let version: string | undefined;
  if (preset !== undefined) {
    const binary = io.readBwrapBinary();
    let probe: OptionProbe | undefined;
    if (binary.k === "ok" && binary.v === "executable") {
      probe = await io.probeBubblewrap(i.launcher.prefix);
      if ("ok" in probe) version = probe.version;
    }
    // No prototype: the checks tell the presets apart by k and by which members are there.
    presetInput = {
      __proto__: null,
      binary,
      layout: preset.layout,
      ...(probe === undefined ? {} : { probe }),
    } as StaticInput["preset"];
  }
  let uidStatics: UidStatics | undefined;
  if (uidPreset !== undefined) {
    const { range, setpriv } = uidPreset;
    const binary = io.readSetprivBinary(setpriv);
    const runnable = binary.k === "ok" && binary.v === "executable";
    // A binary that is not there to run has no probe, and a chain only where its path is a link to be refused as one.
    const read =
      runnable || (binary.k !== "unreadable" && i.launcher.setprivMayBeLink === true)
        ? io.readSetprivChain(setpriv)
        : undefined;
    const chain = runnable || (read?.k === "ok" && isSetprivLink(read.v)) ? read : undefined;
    let programs: ProgramReading | undefined;
    let probe: OptionProbe | undefined;
    // The probe is the first run of setpriv with the host's four capabilities, so it waits for a chain, and for loaded
    // files, that only root can write.
    if (runnable && chain?.k === "ok" && judgeSetprivChain(chain.v) === undefined) {
      programs = await io.readProgramPaths(setpriv);
      if (programs.k === "ok" && judgeProgramReading(programs) === undefined) {
        probe = await io.probeSetpriv(setprivProbeArgv(range.uidBase + range.slots, setpriv));
        if ("ok" in probe) version = probe.version;
      }
    }
    uidStatics = io.readUidStatics(range);
    presetInput = {
      __proto__: null,
      k: "uid",
      setpriv,
      statics: uidStatics,
      binary,
      ...(chain === undefined ? {} : { chain }),
      ...(programs === undefined ? {} : { programs }),
      ...(probe === undefined ? {} : { probe }),
    } as StaticInput["preset"];
  }
  if (launcherPreset?.k === "operator") {
    // launcherFor gives the argv as the prefix, and the options refuse an empty one.
    const program = (words: readonly string[]) => {
      const path = words[0] as string;
      return { path, binary: io.readProgram(path) };
    };
    presetInput = Object.freeze({
      __proto__: null,
      k: "operator" as const,
      argv: program(i.launcher.prefix),
      ...(launcherPreset.end === undefined ? {} : { end: program(launcherPreset.end) }),
    });
  }
  const staticInput: StaticInput = Object.freeze({
    __proto__: null,
    memoryLimitBytes: i.memoryLimitBytes,
    maxProcesses: i.maxProcesses,
    ...(i.taskLimit === undefined ? {} : { taskLimit: i.taskLimit }),
    maxQueuedBytes: i.maxQueuedBytes,
    reach,
    node: i.launcher.node,
    root: i.launcher.root,
    ...(presetInput === undefined ? {} : { preset: presetInput }),
  });
  const plan = startProof({
    // An operator's launcher has no step of its own in the plan.
    ...(launcherPreset === undefined || launcherPreset.k === "operator"
      ? {}
      : { preset: launcherPreset.k }),
    memoryLimitBytes: i.memoryLimitBytes,
    size: i.size,
    maxProcesses: i.maxProcesses,
    staticRefusals: evaluateStatic(readings, staticInput),
  });
  if (uidPreset !== undefined) {
    return proveUid(i, io, {
      host,
      plan,
      readings,
      preset: uidPreset,
      statics: uidStatics,
      version: version ?? "unknown",
    });
  }
  const lives: Live[] = [];
  let proof: ContainmentProof | undefined;
  let failed = false;
  let failure: unknown;
  try {
    proof = await steps(
      i,
      io,
      host,
      plan,
      lives,
      readings,
      preset === undefined ? undefined : readHostUserns(),
      undefined,
    );
  } catch (e) {
    failed = true;
    failure = e;
  }
  const added = await reapAll(lives, io);
  if (failed) {
    if (failure instanceof ProcessPoolRefusedError && added.length > 0) {
      // A canary's end that failed the same way in a step and in the clean-up is told once.
      const first = failure.refusals;
      const more = added.filter((a) => !first.some((f) => sameRefusal(f, a)));
      if (more.length > 0) throw refuse([...first, ...more]);
    }
    throw failure;
  }
  // No proof passes with a canary whose end never counted.
  if (added.length > 0) throw refuse(added);
  if (proof === undefined) throw new Error("restact: internal error: a proof with no result");
  return preset === undefined
    ? proof
    : { ...proof, preset: { name: "bubblewrap", version: version ?? "unknown" } };
}

// What the steps of a proof under the uid preset share: its helper, the slots not in use, the helper's own death and
// what step 5 started.
type UidRun = {
  helper: Helper;
  preset: UidPreset;
  io: ProveIo;
  free: Set<number>;
  // Set when the helper exits before the proof ends it; no step runs after that.
  gone: Refusal | undefined;
  closing: boolean;
  dead: Promise<Refusal>;
  // Step 5's shell and its slot, for the cleanup.
  extra: { spawned: Spawned[]; slots: number[] };
};

const helperExit = (x: { code: number | null; signal: string | null }): string =>
  x.signal !== null ? "signal " + x.signal : "exit " + String(x.code);

// The slots from 0 up to the range's slot count, all free.
const slotsOf = (range: { slots: number }): Set<number> =>
  new Set(Array.from({ length: range.slots }, (_, n) => n));

// pid 0 is a /proc that could not be listed. Undefined: the process is gone.
const holderEntry = (io: ProveIo, pid: number): ScanEntry | undefined =>
  pid === 0 ? UNLISTED : scanEntry(pid, () => io.status(pid));

// The ends of a proof wait only for pids to leave.
const holderPids = (io: ProveIo, lo: number, hi: number): readonly number[] =>
  io.holders(lo, hi).map((h) => (typeof h === "number" ? h : h.pid));

// Step 2: no process but the proof's own helper may hold an id of the range, and the helper only the spare. Any other
// holder is another pool's or a process a past end left behind. A holder's ids are read through the io: a process
// that is gone is no holder, one whose status cannot be read is a holder of no known id.
function scanRange(
  io: ProveIo,
  helper: Helper,
  range: { uidBase: number; slots: number },
  status: StaticReadings["status"],
  statics: UidStatics | undefined,
): Refusal | undefined {
  const lo = range.uidBase;
  const hi = range.uidBase + range.slots;
  const busy = judgeRangeBusy(
    io.holders(lo, hi).flatMap((h) => {
      if (typeof h === "number") return holderEntry(io, h) ?? [];
      // An entry the scan could not read stays one; a read one is read again, and dropped if gone.
      return "unreadable" in h ? h : (holderEntry(io, h.pid) ?? []);
    }),
    Array.from({ length: range.slots + 1 }, (_, n) => lo + n),
    helper.pid,
  );
  // A holder of the range that could not be read gets no figure either, whatever a later read of it would say.
  if (busy?.code !== "uid-range-busy" || statics === undefined) return busy;
  if (String(busy.values.ids).split(",").includes("unreadable")) return busy;
  const fitUidBase = freeBaseNow(io, status, statics);
  return fitUidBase === undefined ? busy : { ...busy, values: { ...busy.values, fitUidBase } };
}

// One pass of /proc over every candidate's range. A /proc that cannot be listed or a status that cannot be read could
// hide a holder, so it gives no figure; neither does any failure here, which must not take the refusal's place.
function freeBaseNow(
  io: ProveIo,
  status: StaticReadings["status"],
  statics: UidStatics,
): number | undefined {
  try {
    const lo = Math.min(...BASE_CANDIDATES);
    const hi = Math.max(...BASE_CANDIDATES) + statics.range.slots;
    const held = new Set<number>();
    for (const h of io.holders(lo, hi)) {
      const e = typeof h === "number" ? holderEntry(io, h) : h;
      if (e === undefined) continue;
      if ("unreadable" in e) return undefined;
      for (const id of [...e.uid, ...e.gid]) held.add(id);
    }
    return fitBase(status, statics, held);
  } catch {
    return undefined;
  }
}

// Steps 1 and 2, then the canaries, and on every path the end of the range: each slot used is killed by the helper, the
// helper is closed, and the range is read again. A refusal of that end joins the primary refusal in the rejection; with
// none it is the rejection. A proof that holds uid-range-busy found processes it did not start: it sends the helper no
// kill line and no end of file (a kill reaches every process of the slot's uid and of the spare, the sweep every slot),
// abandons the helper, SIGKILLs only its own unreaped groups, and reads the used slots' ids; a survivor joins the refusal.
async function proveUid(
  i: ProofInput,
  io: ProveIo,
  c: {
    host: HostFacts;
    plan: ProofPlan;
    readings: ReturnType<typeof readStatic>;
    preset: UidPreset;
    statics: UidStatics | undefined;
    version: string;
  },
): Promise<ContainmentProof> {
  const { range } = c.preset;
  // Every wait of the helper is bounded by END_WAIT_MS: a kill answers in milliseconds, and the close adds the sweep.
  const started = await io.startHelper({
    node: i.launcher.node,
    root: i.launcher.root,
    range,
    setpriv: c.preset.setpriv,
    id: randomBytes(16).toString("hex"),
    replyMs: END_WAIT_MS,
  });
  if ("code" in started) throw refuse([started]);
  const helper = started;
  const run: UidRun = {
    helper,
    preset: c.preset,
    io,
    free: slotsOf(range),
    gone: undefined,
    closing: false,
    dead: helper.exited.then((x) => {
      const r: Refusal = {
        code: "helper-start",
        values: { status: helperExit(x), step: "exit" },
      };
      // The helper's exit after the proof asked for it is the close, not a fault.
      if (run.closing) return new Promise<Refusal>(() => {});
      run.gone = r;
      return r;
    }),
    extra: { spawned: [], slots: [] },
  };
  const lives: Live[] = [];
  let proof: ContainmentProof | undefined;
  let failure: unknown;
  try {
    const busy = scanRange(io, helper, range, c.readings.status, c.statics);
    if (busy !== undefined) throw refuse([busy]);
    proof = await steps(i, io, c.host, c.plan, lives, c.readings, undefined, run);
  } catch (e) {
    failure = e;
  }
  run.closing = true;
  const busyRange =
    failure instanceof ProcessPoolRefusedError &&
    failure.refusals.some((r) => r.code === "uid-range-busy");
  let ended: { refusal?: Refusal; holders: readonly number[] } | undefined;
  let endFailure: unknown;
  try {
    ended = await reapUidAll(lives, run, busyRange ? "abandon" : "close");
  } catch (e) {
    endFailure = e;
  }
  const more = ended?.refusal === undefined ? [] : [ended.refusal];
  if (failure !== undefined) {
    // One order for the refusals and the message: the catalogue's, which refuse() gives.
    if (failure instanceof ProcessPoolRefusedError && more.length > 0) {
      throw refuse([...failure.refusals, ...more]);
    }
    throw failure;
  }
  if (endFailure !== undefined) throw endFailure;
  if (more.length > 0) throw refuse(more);
  if (proof === undefined) throw new Error("restact: internal error: a proof with no result");
  return {
    ...proof,
    preset: { name: "uid", version: c.version, uidBase: range.uidBase, slots: range.slots },
  };
}

const killIfSame = (pid: number, startTime: bigint): void => {
  // The start time guards against a reused pid: only the process that was found is signalled.
  if (readEntry(pid)?.startTime !== startTime) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Gone already.
  }
};

// Waits at most END_WAIT_MS for every canary's spawned process to exit and for the process found for it to leave /proc.
async function waitGone(
  lives: readonly Pick<Live, "c" | "found">[],
  read: (pid: number) => ProcEntry | undefined = readEntry,
): Promise<void> {
  await Promise.all(
    lives.map(async (l) => {
      const f = l.found;
      const end = Date.now() + END_WAIT_MS;
      const exited = Promise.race([l.c.spawned.exited.catch(() => undefined), sleep(END_WAIT_MS)]);
      const gone = (async () => {
        if (f === undefined) return;
        while (Date.now() < end) {
          const e = read(f.pid);
          if (goneFrom(e === undefined ? [] : [e], f.pid, f.startTime)) return;
          await sleep(POLL_MS);
        }
      })();
      await Promise.all([exited, gone]);
    }),
  );
}

// What the clean-up needs of a canary.
type Reapable = Pick<Live, "c" | "spec" | "found" | "init" | "hello">;
type EndSeams = Pick<ProveIo, "endBoundMs" | "endKill">;

// A canary under an operator's `end` (ADR 0024 section 8): the command runs first and alone; after 1 s the group gets
// SIGKILL where the spawned process has not exited. A command that did not exit 0, or began before that kill, does not
// count and one more runs. A canary no command counted for is told as proof-end (end).
async function endByCommand(
  l: Reapable,
  command: OperatorEnd,
  seams: EndSeams,
): Promise<Refusal | undefined> {
  const sp = l.c.spawned;
  const run = (): Promise<EndRun> =>
    runCommand(sp, command, seams.endBoundMs ?? END_BOUND_MS, seams.endKill);
  const exitWithin = (): Promise<unknown> =>
    Promise.race([sp.exited.catch(() => undefined), sleep(END_WAIT_MS)]);
  const first = run();
  const killed = (async (): Promise<boolean> => {
    await exitWithin();
    if (sp.reaped()) return false;
    sp.killGroup();
    await exitWithin();
    return true;
  })();
  const [a, wasKilled] = await Promise.all([first, killed]);
  if (exitedZero(a) && !wasKilled) return undefined;
  // An end that began while the spawned process still ran says nothing of what that process leaves.
  const exitedBefore = sp.reaped();
  const b = await run();
  if (exitedBefore && exitedZero(b)) return undefined;
  return endNeverCounted(l, rawOf(b));
}

const endNeverCounted = (l: Reapable, raw: { raw?: string }): Refusal => ({
  code: "proof-end",
  values: { pid: l.found?.pid ?? l.c.spawned.pid, waitMs: END_WAIT_MS, check: "end" },
  ...raw,
});

// Equal code, Raw line and values: the pid among the values keeps two canaries apart. The times of an end are left out:
// a step's refusal holds them and the clean-up's has none, and the two are still one failure.
function sameRefusal(a: Refusal, b: Refusal): boolean {
  const told = (r: Refusal): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(r.values).filter(([k]) => !(END_TIMES as readonly string[]).includes(k)),
    );
  const x = told(a);
  const y = told(b);
  const keys = Object.keys(x);
  return (
    a.code === b.code &&
    a.raw === b.raw &&
    keys.length === Object.keys(y).length &&
    keys.every((k) => Object.hasOwn(y, k) && x[k] === y[k])
  );
}

// A canary that said hello but was never identified is looked for by its spawned argv, which carries its random id.
function killStrays(lives: readonly Reapable[]): void {
  const unidentified = lives.filter((l) => l.found === undefined && l.hello !== undefined);
  if (unidentified.length === 0) return;
  try {
    const entries = readProcEntries(unidentified.map((l) => l.hello ?? 0));
    for (const l of unidentified) {
      for (const s of findStrays(entries, l.c.spawned.argv)) killIfSame(s.pid, s.startTime);
    }
  } catch {
    // The scan failed; the ends and group kills above are what remains.
  }
}

// Ends every canary still alive and waits for all of them, each wait bounded. Each one has its stdin closed (an idle
// child that left the group exits at end of file). Under an operator's `end` the command ends it (endByCommand) before
// any other signal; one that a command already counted for is left alone. A preset canary with a verified init is ended
// by it (endBubblewrap signals only what it verified, and the group only after 1 s); every other canary has the group
// kill. The process found for a canary gets a signal when its start time still matches, and strays are looked for. The
// result is what the clean-up adds to the rejection.
export async function reapAll(
  lives: readonly Reapable[],
  seams: EndSeams = {},
): Promise<Refusal[]> {
  // Own members only: a value on Object.prototype never becomes a bound or a kill.
  const o = Object.assign(Object.create(null) as EndSeams, seams);
  const viaInit: Promise<unknown>[] = [];
  const commanded: Reapable[] = [];
  const signalled: Reapable[] = [];
  const byCommand: Promise<Refusal | undefined>[] = [];
  for (const l of lives) {
    l.c.spawned.closeStdin();
    const command = operatorEnd(l.spec.launcher);
    if (command !== undefined) {
      if (counted.has(l.c.spawned)) continue;
      commanded.push(l);
      byCommand.push(
        endByCommand(l, command, o).catch(() => {
          l.c.spawned.killGroup();
          return endNeverCounted(l, {});
        }),
      );
      continue;
    }
    signalled.push(l);
    if (l.found !== undefined && l.init !== undefined) {
      // An end that fails leaves the group kill as the only signal left.
      viaInit.push(
        endBubblewrap(l.c, { node: l.found, init: l.init }).catch(() => l.c.spawned.killGroup()),
      );
      continue;
    }
    l.c.spawned.killGroup();
    if (l.found !== undefined) killIfSame(l.found.pid, l.found.startTime);
  }
  killStrays(signalled);
  const added = (await Promise.all(byCommand)).filter((r) => r !== undefined);
  for (const l of commanded) {
    if (l.found !== undefined) killIfSame(l.found.pid, l.found.startTime);
  }
  killStrays(commanded);
  await Promise.all(viaInit);
  await waitGone(lives);
  return added;
}

// The end of a proof under the uid preset: the helper kills each slot used, in order, and is closed; after uid-range-busy
// the helper sends no kill and is abandoned instead. Each spawned process still unreaped gets its group SIGKILL (the only signal by pid, and only to a process this host spawned and has not
// reaped); the range is read for at most END_WAIT_MS. No process is signalled by a pid read from /proc. The result is
// reapUid's: a refusal or a holder left means the proof rejects and the range is not reused.
async function reapUidAll(
  lives: readonly Live[],
  run: UidRun,
  end: "close" | "abandon",
): Promise<{ refusal?: Refusal; holders: readonly number[] }> {
  for (const l of lives) l.c.spawned.closeStdin();
  const spawned = [...lives.map((l) => l.c.spawned), ...run.extra.spawned];
  const slots = [
    ...new Set([
      ...lives.flatMap((l) => (l.slot === undefined ? [] : [l.slot])),
      ...run.extra.slots,
    ]),
  ];
  const { range } = run.preset;
  let reaped: { refusal?: Refusal; holders: readonly number[] } | undefined;
  let thrown: unknown;
  try {
    reaped = await reapUid(
      { helper: run.helper, slots, range, spawned, end },
      { holders: (base, count) => holderPids(run.io, base, base + count - 1) },
    );
  } catch (e) {
    thrown = e;
    for (const s of spawned) if (!s.reaped()) s.killGroup();
  }
  await waitGone(lives, (pid) => readEntryVia(run.io, pid));
  if (thrown !== undefined) throw thrown;
  return reaped ?? { holders: [] };
}

async function steps(
  i: ProofInput,
  io: ProveIo,
  host: HostFacts,
  plan: ProofPlan,
  lives: Live[],
  readings: ReturnType<typeof readStatic>,
  // The host's user-namespace readings, present under a preset: they classify a first start that never ran.
  userns: HostUserns | undefined,
  // Under the uid preset: the helper and the slots.
  uid: UidRun | undefined,
): Promise<ContainmentProof> {
  const limit = i.memoryLimitBytes;
  const preset = i.launcher.preset?.k === "bubblewrap";
  const ended = { count: 0, slowestMs: 0 };

  // A helper that exited stops the proof: no canary starts and no end is asked of it after that.
  const alive = (): void => {
    if (uid?.gone !== undefined) throw refuse([uid.gone]);
  };

  // A free slot, taken in order, whose id no process holds: a slot that is free to the proof can still have a process
  // of another pool or one a past end left, and a canary started over it would share its uid.
  const claim = (u: UidRun): number => {
    alive();
    const slot = Math.min(...u.free);
    if (!Number.isInteger(slot)) {
      throw new Error("restact: internal error: no free slot for a canary");
    }
    const id = u.preset.range.uidBase + slot;
    // The scan's verdict stands, so a holder gone by now still refuses. A bare pid has no reading: it is named as
    // holding the id unless its status cannot be read.
    const entries = io.holders(id, id).map((h): ScanEntry => {
      if (typeof h !== "number") return h;
      const e = holderEntry(io, h);
      return e !== undefined && "unreadable" in e ? e : { pid: h, uid: [id], gid: [] };
    });
    const busy = judgeRangeBusy(entries, [id]);
    if (busy !== undefined) throw refuse([busy]);
    u.free.delete(slot);
    return slot;
  };
  // A slot is free again only after its end passed.
  const release = (l: Live): void => {
    if (uid !== undefined && l.slot !== undefined) uid.free.add(l.slot);
  };

  const floorHost = (): FloorHost => {
    const h = io.readFloorHost();
    if (Object.hasOwn(h, "code")) throw refuse([h as Refusal]);
    return h as FloorHost;
  };

  const begin = (p: CanaryPlan): Live => {
    // Read before the slot is claimed: a refused reading claims nothing.
    const floor = i.reach === "floor" ? floorHost() : undefined;
    const slot = uid === undefined ? undefined : claim(uid);
    const spec: SpawnSpec = {
      launcher: i.launcher,
      host,
      mode: i.reach,
      ...(floor === undefined ? {} : { floorSkips: floor.skips }),
      ...(i.extraReachTargets === undefined ? {} : { extraReachTargets: i.extraReachTargets }),
      dataBytes: p.dataBytes,
      ...(i.taskLimit === undefined ? {} : { taskLimit: i.taskLimit }),
      ...(uid === undefined || slot === undefined ? {} : { slot, helperPid: uid.helper.pid }),
      // Section 6 step 4: every canary carries one extra descriptor, which it closes before it says hello.
      extraDescriptor: true,
    };
    const spawned = spawnChild(spec);
    const started = awaitStart(spawned, host, {
      // An operator's `end` has to be the first thing that ends the child, also after a refused start.
      kill: operatorEnd(i.launcher) === undefined,
      ...(io.helloMs === undefined ? {} : { windowMs: io.helloMs }),
    });
    // No prototype: the members set later are absent until then.
    const live: Live = Object.assign(Object.create(null) as Live, {
      c: { spawned, started },
      spec,
      plan: p,
      held: 0,
      stop: 0,
      ...(slot === undefined ? {} : { slot }),
    });
    lives.push(live);
    i.onSpawn?.(spawned);
    return live;
  };

  // The hello's pid, or the refusals that the start outcome stands for (a reach refusal, a shell refusal, a task
  // limit).
  const ready = async (l: Live): Promise<void> => {
    const o = await l.c.started.outcome;
    if (o.k === "ready") {
      l.hello = o.pid;
      return;
    }
    // The status is read after the outer's exit (status(), never statusNow()): only then is the stream complete.
    const refusals = classifyStart(o, {
      shell: shellInputOf(l.spec),
      userNamespace: host.userNamespace,
      ...(userns !== undefined && o.k === "exited"
        ? { preset: { status: await l.c.spawned.status(), host: userns } }
        : {}),
    });
    if (refusals.length === 0) {
      throw new Error("restact: internal error: a start that failed gave no refusal");
    }
    throw refuse(refusals);
  };

  // The child is the one process of the host's /proc with the spawned command line and an NSpid ending in the hello's
  // pid.
  const identify = async (entries: readonly ProcEntry[], l: Live): Promise<void> => {
    const f = findChild(entries, l.c.spawned.argv, l.hello ?? 0);
    if (f.k === "one") {
      l.found = { pid: f.pid, startTime: f.startTime };
      if (preset) await identifyInit(entries, l, f.pid);
      if (uid !== undefined) check(uidIdentity(l, f));
      // Before step 4, whose reads the kernel refuses for a child with another uid or more capabilities than the host.
      if (i.reach === "floor") check(judgeFloorChild(f, l.plan.role, io));
      return;
    }
    throw refuse([
      {
        code: "proof-identity",
        values: {
          id: l.c.spawned.id,
          matches: f.k === "none" ? 0 : f.count,
          nspid: l.hello ?? 0,
        },
      },
    ]);
  };

  // The canary's status under the uid preset: its slot's id in all eight fields, no group, no capability and no new
  // privileges (judgeIdState), read by the host. A process that left is lost; a status that cannot be read refuses.
  const uidIdentity = (l: Live, f: { pid: number; startTime: bigint }): Refusal | undefined => {
    if (uid === undefined || l.slot === undefined) {
      throw new Error("restact: internal error: a uid identity without its slot");
    }
    const lostNow: Refusal = {
      code: "proof-canary-lost",
      values: { canary: l.plan.role, status: "gone" },
    };
    const path = "/proc/" + String(f.pid) + "/status";
    let status: Status | undefined;
    try {
      status = io.status(f.pid);
    } catch (e) {
      return vanished(e) ? lostNow : unreadable(path, e);
    }
    if (status === undefined) {
      return { code: "host-file-unreadable", values: { path, reason: "malformed" } };
    }
    // The status holds for the process that was found only while its start time is unchanged, so that is read last.
    if (readEntryVia(io, f.pid)?.startTime !== f.startTime) return lostNow;
    return judgeIdState(
      status,
      { id: uid.preset.range.uidBase + l.slot, caps: 0n, ppid: process.pid },
      "canary",
    );
  };

  // The init the outer's status names, judged against the same scan: the outer is its parent, its innermost NSpid is 1
  // and Node's parent is it. A child-pid that names another process never reaches a signal.
  const identifyInit = async (
    entries: readonly ProcEntry[],
    l: Live,
    nodePid: number,
  ): Promise<void> => {
    // The outer writes child-pid before the child runs, but the hello and the status come on two pipes: the status may
    // be read a moment later. At most 200 polls of 10 ms.
    let childPid: number | undefined;
    for (let n = 0; n < 200; n++) {
      const s = l.c.spawned.statusNow();
      childPid = s.k === "ok" ? s.childPid : undefined;
      if (childPid !== undefined) break;
      await sleep(POLL_MS);
    }
    if (childPid === undefined) {
      throw refuse([{ code: "bwrap-init", values: { childPid: 0, check: "status" } }]);
    }
    const init = judgeInit(entries, l.c.spawned.pid, childPid, nodePid);
    if ("code" in init) throw refuse([init]);
    l.init = init;
  };

  // A report that the canary was asked for, or the refusal for what else happened.
  const ask = async (l: Live, probe: Probe, ms: number): Promise<Report | { died: string }> => {
    const asked = awaitAnswer(l.c, probe, ms);
    // A helper that died ends the wait: the canary is ended at the cleanup and no other starts.
    const first = uid === undefined ? await asked : await Promise.race([asked, uid.dead]);
    if ("code" in first) throw refuse([first]);
    const a = first;
    switch (a.k) {
      case "report":
        return a.report;
      case "died":
        return { died: a.status };
      case "timeout":
        throw refuse([
          {
            code: "canary-timeout",
            values: { probe: probe.k, step: l.plan.role, waitMs: a.ms },
          },
        ]);
      case "breach":
        throw refuse([{ code: "canary-breach", values: { probe: probe.k, fault: a.why } }]);
    }
  };

  const lost = (l: Live, status: string): never => {
    throw refuse([{ code: "proof-canary-lost", values: { canary: l.plan.role, status } }]);
  };

  const mismatch = (probe: string): never => {
    throw refuse([{ code: "canary-breach", values: { probe, fault: "wrong-report" } }]);
  };

  // Step 4: the state report against the launcher, then the host's own reads of the same facts.
  const state = async (l: Live): Promise<void> => {
    const f = l.found;
    if (f === undefined)
      throw new Error("restact: internal error: a state check before the identity");
    const r = await ask(l, { k: "report", fds: [EXTRA_FD] }, ANSWER_MS);
    if ("died" in r) return lost(l, r.died);
    if (r.k !== "state") return mismatch("report");
    const want = {
      fds: [EXTRA_FD],
      dataLimit: l.plan.dataBytes,
      ...(i.taskLimit === undefined ? {} : { taskLimit: i.taskLimit }),
      ...(i.launcher.preset?.k === "operator" ? { launcher: "operator" as const } : {}),
    };
    if (uid !== undefined) {
      if (l.slot === undefined) {
        throw new Error(
          "restact: internal error: a uid canary reached its state check without its slot",
        );
      }
      // The host's reads of the extra descriptor and the environment are made by a short process run as the slot's uid.
      const host = await readHostStateAsSlot(f, { launcher: i.launcher, slot: l.slot, io });
      check(judgeCanaryState(r, want, host));
      return;
    }
    check(judgeCanaryState(r, want, io.readHostState(f)));
    if (preset) {
      if (l.init === undefined) {
        throw new Error(
          "restact: internal error: a preset canary reached its state check without its init",
        );
      }
      check(readStatusStreamHolders(l, f, l.init));
    }
  };

  // A preset canary is ended by its verified init, never by the group alone.
  const endOf = (l: Live, f: { pid: number; startTime: bigint }): ReturnType<typeof endTimed> => {
    if (preset && l.init === undefined) {
      throw new Error("restact: internal error: a preset canary reached its end without its init");
    }
    if (uid !== undefined) {
      alive();
      if (l.slot === undefined) {
        throw new Error("restact: internal error: a uid canary reached its end without its slot");
      }
      return endTimed(l.c, f, undefined, {
        slot: l.slot,
        id: uid.preset.range.uidBase + l.slot,
        helper: uid.helper,
      });
    }
    return endTimed(l.c, f, l.init, undefined, operatorEnd(i.launcher));
  };

  const end = async (l: Live): Promise<void> => {
    const f = l.found;
    if (f === undefined) throw new Error("restact: internal error: an end before the identity");
    const e = await endOf(l, f);
    ended.count++;
    ended.slowestMs = Math.max(ended.slowestMs, e.ms);
    check(e.refusal);
    release(l);
    if (l.loopFrom !== undefined) check(judgeLoopEnd(sinceLoop(l, l.loopFrom)));
  };

  // What a looping canary has said since its loop probe: bytes buffered, events after it.
  const sinceLoop = (l: Live, from: number): { buffered: number; after: number } => ({
    buffered: l.c.started.channel.buffered,
    after: l.c.started.events.length - from,
  });

  // The grow answer as the judges take it.
  const grow = async (
    l: Live,
    stopBytes: number,
  ): Promise<{ reachedBytes: number; refused: boolean } | { died: string }> => {
    const r = await ask(l, { k: "grow", stopBytes }, GROW_MS);
    if ("died" in r) return { died: r.died };
    if (r.k !== "grown") return mismatch("grow");
    return { reachedBytes: r.reachedBytes, refused: r.refused };
  };

  // The host's own VmData read of a grower, for judgeHeld.
  const vmOf = (l: Live): number | undefined => readVmData(l.found?.pid ?? 0);

  // Step 1: the control, with no data limit, has to reach 1.25 times the limit.
  const control = begin(plan.control);
  await ready(control);
  await identify(io.procEntries(helloPids([control])), control);
  await state(control);
  const reachedControl = await grow(control, plan.control.stopBytes ?? 0);
  check(judgeControl(reachedControl, limit));
  const controlBytes = "reachedBytes" in reachedControl ? reachedControl.reachedBytes : 0;
  check(
    judgeHeld(
      readVmData(control.found?.pid ?? 0),
      controlBytes,
      "unlimited",
      plan.control.stopBytes ?? 0,
      "control",
    ),
  );
  await end(control);

  // Step 2: two growers at the limit, grown at once; each has to be refused inside the band and then hold what it grew.
  const growers = plan.growers.map((p) => begin(p));
  await all(growers.map(ready));
  const scan = io.procEntries(helloPids(growers));
  for (const g of growers) await identify(scan, g);
  await all(growers.map(state));
  // Each stop comes from the host's own read of the canary's VmData, never from its report.
  for (const g of growers) {
    const v0 = readVmData(g.found?.pid ?? 0);
    if (v0 === undefined) throw lost(g, "no VmData");
    g.stop = growerStop(limit, v0);
    check(judgeGrowRoom(limit, g.stop, v0));
  }
  const grown = await all(growers.map((g) => grow(g, g.stop)));
  const reachedGrowers: number[] = [];
  for (const [n, g] of growers.entries()) {
    const r = grown[n];
    if (r === undefined) throw new Error("restact: internal error: a grower has no answer");
    check(judgeGrower(r, limit, g.stop));
    if (!("reachedBytes" in r)) continue;
    g.held = r.reachedBytes;
    reachedGrowers.push(r.reachedBytes);
    check(judgeHeld(vmOf(g), r.reachedBytes, limit, g.stop, g.plan.role));
  }
  const holds = await all(growers.map((g) => ask(g, { k: "ping" }, ANSWER_MS)));
  for (const [n, g] of growers.entries()) {
    const p = holds[n];
    if (p === undefined) throw new Error("restact: internal error: a grower has no pong");
    if (!("died" in p) && p.k !== "pong") mismatch("ping");
    check(judgeHold(g.held, "died" in p ? p : p.k === "pong" ? p : { died: "no pong" }));
    check(judgeHeld(vmOf(g), g.held, limit, g.stop, g.plan.role));
  }

  // Step 3: the first grower loops and is ended, the second still answers and is ended, then the end canaries.
  const [first, second] = growers;
  if (first === undefined || second === undefined)
    throw new Error("restact: internal error: no growers");
  loop(first);
  await end(first);
  const again = await ask(second, { k: "ping" }, ANSWER_MS);
  if (!("died" in again) && again.k !== "pong") mismatch("ping");
  check(
    judgeHold(
      second.held,
      "died" in again ? again : again.k === "pong" ? again : { died: "no pong" },
    ),
  );
  await end(second);

  const ends: Live[] = [];
  for (const batch of plan.batches) {
    const started = batch.map((p) => begin(p));
    ends.push(...started);
    await all(started.map(ready));
  }
  const entries = io.procEntries(helloPids(ends));
  for (const l of ends) await identify(entries, l);
  await all(ends.map(state));
  for (const l of ends) if (l.plan.loops) loop(l);
  const results = await all(
    ends.map((l) => {
      const f = l.found;
      if (f === undefined)
        throw new Error("restact: internal error: an end canary has no identity");
      return endOf(l, f);
    }),
  );
  for (const r of results) {
    ended.count++;
    ended.slowestMs = Math.max(ended.slowestMs, r.ms);
  }
  for (const r of results) check(r.refusal);
  for (const l of ends) release(l);
  for (const l of ends) {
    if (l.loopFrom !== undefined) check(judgeLoopEnd(sinceLoop(l, l.loopFrom)));
  }

  // Step 5, under a preset only: one idle canary whose outer is killed alone.
  if (plan.reap !== undefined && uid !== undefined) {
    // Under the uid preset step 5 is a shell as a free slot that leaves a sleep, then the helper's kill of that slot.
    const slot = claim(uid);
    uid.extra.slots.push(slot);
    const refusal = await reapUidSlot({
      launcher: i.launcher,
      helper: uid.helper,
      slot,
      holders: (lo, hi) => holderPids(io, lo, hi),
      readStat: io.readStat,
      onSpawn: (s) => {
        uid.extra.spawned.push(s);
        i.onSpawn?.(s);
      },
    });
    alive();
    check(refusal);
    uid.free.add(slot);
  } else if (plan.reap !== undefined) {
    const idle = begin(plan.reap);
    await ready(idle);
    await identify(io.procEntries(helloPids([idle])), idle);
    if (idle.init === undefined) {
      throw new Error("restact: internal error: the reap canary has no init");
    }
    await state(idle);
    check(await reapCanary(idle.c, { init: idle.init }));
  }

  const level = readings.cgroup.k === "ok" ? readings.cgroup.v[0] : undefined;
  const [g1, g2] = reachedGrowers;
  if (g1 === undefined || g2 === undefined)
    throw new Error("restact: internal error: a grower did not report");
  return {
    reach: i.reach === "test" ? "tested" : i.reach === "floor" ? "floor" : "skipped",
    dataLimitBytes: limit,
    ...(i.taskLimit === undefined ? {} : { taskLimit: i.taskLimit }),
    control: { reachedBytes: controlBytes },
    growers: [{ reachedBytes: g1 }, { reachedBytes: g2 }],
    ended,
    host: {
      pid: host.pid,
      pidNamespace: host.pidNamespace,
      ...(level === undefined ? {} : { cgroupV2: level.path }),
      oomGroup: level?.oomGroup.k === "ok" && level.oomGroup.v === 1,
    },
  };
}

// A loop has no answer and nothing is written after it: the canary is ended by the group kill that follows.
function loop(l: Live): void {
  l.loopFrom = l.c.started.events.length;
  const e = l.c.started.channel.probe({ k: "loop" });
  if (!e.ok)
    throw new Error("restact: internal error: the channel refused the loop probe (" + e.why + ")");
  l.c.spawned.write(e.bytes);
}

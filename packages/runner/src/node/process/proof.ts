// The startup proof's steps (ADR 0024 section 6, slice 6a): they start canaries through the limit shell, ask each for
// its state, grow the control and two growers, and end every canary: by a group SIGKILL, or under a preset launcher by
// its init first and the group after 1 s, with step 5 killing one idle canary's outer alone. The decisions are the pure
// functions of src/process/proof.ts. A canary's report is a hostile child's word: the host reads its own /proc for the
// pid it found by identity and compares. Every canary this module starts is ended in the finally of prove, on every
// path.
import { closeSync, openSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { type HostUserns, judgeInit } from "../../process/bubblewrap.ts";
import type { FromCanary } from "../../process/channel.ts";
import type { Probe, Report } from "../../process/frames.ts";
import type { Reach } from "../../process/options.ts";
import { evaluateStatic, type StaticInput } from "../../process/preconditions.ts";
import {
  type ProcLimits,
  parseCmdline,
  parseLimits,
  parseStat,
  parseStatus,
} from "../../process/procfs.ts";
import {
  ANSWER_MS,
  type CanaryPlan,
  type ContainmentProof,
  END_WAIT_MS,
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
import { type Refusal, refuse } from "../../process/refusals.ts";
import { parseFdList } from "../../process/shell.ts";
import { classifyStart } from "../../process/start.ts";
import type { CodecBreach } from "../../process/wire.ts";
import { endBubblewrap, probeBubblewrap, readBwrapBinary, readHostUserns } from "./bubblewrap.ts";
import { type HostFacts, readHostFacts } from "./host.ts";
import type { Launcher } from "./launchers.ts";
import { readBounded, readStatic } from "./readings.ts";
import {
  awaitStart,
  type Exit,
  type Spawned,
  type SpawnSpec,
  type Started,
  shellInputOf,
  spawnChild,
} from "./spawn.ts";
import { endUid, type Helper, reapUid } from "./uid.ts";

export type LiveCanary = Readonly<{ spawned: Spawned; started: Started }>;

export type ProofInput = Readonly<{
  memoryLimitBytes: number;
  taskLimit?: number;
  size: number;
  maxProcesses: number;
  maxQueuedBytes: number;
  reach: "test" | "skip";
  launcher: Launcher;
  // Called once per canary right after its spawn: a test's view of every process the proof starts.
  onSpawn?: (s: Spawned) => void;
  // The uid preset's helper, started by the pool; every end under that preset goes through it.
  helper?: Helper;
}>;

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

// The host's own reads of a found process: limits, descriptor 3 and the environment. Only ENOENT on descriptor 3 with
// the process still present means closed; every other error is a denial and refuses. An environ that cannot be read
// refuses too, ENOENT included: while the process is present, a file that cannot be read is no evidence of an empty
// environment. The reads hold for the process that was found only while its start time is unchanged, so that is read
// last.
export function readHostState(f: { pid: number; startTime: bigint }): HostState {
  const p = "/proc/" + String(f.pid);
  let limits: ProcLimits | "unreadable";
  try {
    limits = parseLimits(readBounded(p + "/limits")) ?? "unreadable";
  } catch {
    limits = "unreadable";
  }
  let fd3: "open" | "closed" | { denied: string };
  try {
    readlinkSync(p + "/fd/3");
    fd3 = "open";
  } catch (e) {
    fd3 = errnoOf(e) === "ENOENT" ? "closed" : { denied: errnoOf(e) ?? "EIO" };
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
  const present = readEntry(f.pid)?.startTime === f.startTime;
  return { pid: f.pid, limits, fd3: present ? fd3 : "gone", environ };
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

// ---- ending a canary ------------------------------------------------------------------------------------------------

// The group kill, then the two checks of judgeEnd on the host's own clock: the spawned process has exited, and the
// process found for it is gone from /proc by its start time, each within END_WAIT_MS.
async function endTimed(
  c: LiveCanary,
  found: { pid: number; startTime: bigint },
  init?: { pid: number; startTime: bigint },
  uid?: { slot: number; id: number; helper: Helper | undefined },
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
  c.spawned.killGroup();
  const deadline = killedAtMs + END_WAIT_MS;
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
  const refusal = judgeEnd({
    killedAtMs,
    ...(exitedAtMs === undefined ? {} : { exitedAtMs }),
    ...(goneAtMs === undefined ? {} : { goneAtMs }),
    pid: found.pid,
  });
  const taken = [exitedAtMs, goneAtMs].map((t) => (t === undefined ? END_WAIT_MS : t - killedAtMs));
  return { refusal, ms: Math.max(0, ...taken) };
}

export async function endCanary(
  c: LiveCanary,
  found: { pid: number; startTime: bigint },
): Promise<Refusal | undefined> {
  return (await endTimed(c, found)).refusal;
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

export async function prove(i: ProofInput): Promise<ContainmentProof> {
  // The proof has no uid steps yet; a uid launcher fails here, before any read or spawn, rather than by a later slot check.
  // The kind is read as a plain string so that the checks further down still see both kinds.
  const kind: string | undefined = i.launcher.preset?.k;
  if (kind === "uid") {
    throw new Error(
      "restact: the proof under the uid preset is not implemented yet (ADR 0024 slice 6c)",
    );
  }
  const host = readHostFacts();
  const readings = readStatic();
  const reach: Reach = i.reach;
  // Only a bubblewrap launcher has a status stream, an init and an outer; the uid preset runs none of those steps.
  const preset = i.launcher.preset?.k === "bubblewrap" ? i.launcher.preset : undefined;
  // The preset's statics: the binary's kind, the layout the argv was built from (what is judged is what is bound) and
  // the option probe, run once before any canary. A binary that is not there or not executable makes the probe's run
  // meaningless, so it is left to bwrap-absent.
  let presetInput: StaticInput["preset"];
  let version: string | undefined;
  if (preset !== undefined) {
    const binary = readBwrapBinary();
    let probe: NonNullable<StaticInput["preset"]>["probe"];
    if (binary.k === "ok" && binary.v === "executable") {
      probe = await probeBubblewrap(i.launcher.prefix);
      if ("ok" in probe) version = probe.version;
    }
    presetInput = { binary, layout: preset.layout, ...(probe === undefined ? {} : { probe }) };
  }
  const staticInput: StaticInput = {
    memoryLimitBytes: i.memoryLimitBytes,
    maxProcesses: i.maxProcesses,
    ...(i.taskLimit === undefined ? {} : { taskLimit: i.taskLimit }),
    maxQueuedBytes: i.maxQueuedBytes,
    reach,
    node: i.launcher.node,
    root: i.launcher.root,
    ...(presetInput === undefined ? {} : { preset: presetInput }),
  };
  const plan = startProof({
    ...(preset === undefined ? {} : { preset: true }),
    memoryLimitBytes: i.memoryLimitBytes,
    size: i.size,
    maxProcesses: i.maxProcesses,
    staticRefusals: evaluateStatic(readings, staticInput),
  });
  const lives: Live[] = [];
  try {
    const proof = await steps(
      i,
      host,
      plan,
      lives,
      readings,
      preset === undefined ? undefined : readHostUserns(),
    );
    return preset === undefined
      ? proof
      : { ...proof, preset: { name: "bubblewrap", version: version ?? "unknown" } };
  } finally {
    await reapAll(
      lives,
      i.launcher.preset?.k === "uid"
        ? { helper: i.helper, range: i.launcher.preset.range }
        : undefined,
    );
  }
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

// Ends every canary still alive and waits at most END_WAIT_MS for all of them. Each one has its stdin closed (an idle
// child that left the group exits at end of file). A preset canary with a verified init is ended by it (endBubblewrap
// signals only what it verified, and the group only after 1 s); every other canary has the group kill and a signal to
// the process found for it when its start time still matches. A canary that said hello but was never identified is
// looked for by its spawned argv, which carries its random id.
// Under the uid preset the result is reapUid's: a refusal or a holder left in the range means the proof rejects and the
// range is not reused (the caller's part, task 6c.6).
async function reapAll(
  lives: readonly Live[],
  uid?: { helper: Helper | undefined; range: { uidBase: number; slots: number } },
): Promise<{ refusal?: Refusal; holders: readonly number[] } | undefined> {
  const viaInit: Promise<unknown>[] = [];
  let reaped: { refusal?: Refusal; holders: readonly number[] } | undefined;
  let missingHelper = false;
  if (uid !== undefined) {
    // Under the uid preset the helper kills each slot and is closed; no process is signalled by a pid read from /proc, and
    // the group kill of each spawned process is reapUid's. Without a helper the group kill is all that is left.
    for (const l of lives) l.c.spawned.closeStdin();
    const spawned = lives.map((l) => l.c.spawned);
    if (uid.helper === undefined) {
      for (const s of spawned) if (!s.reaped()) s.killGroup();
      missingHelper = true;
    } else {
      const slots = lives.flatMap((l) => (l.slot === undefined ? [] : [l.slot]));
      reaped = await reapUid({ helper: uid.helper, slots, range: uid.range, spawned }).catch(() => {
        for (const s of spawned) if (!s.reaped()) s.killGroup();
        return undefined;
      });
    }
  }
  for (const l of uid === undefined ? lives : []) {
    l.c.spawned.closeStdin();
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
  const unidentified = (uid === undefined ? lives : []).filter(
    (l) => l.found === undefined && l.hello !== undefined,
  );
  if (unidentified.length > 0) {
    try {
      const entries = readProcEntries(unidentified.map((l) => l.hello ?? 0));
      for (const l of unidentified) {
        for (const s of findStrays(entries, l.c.spawned.argv)) killIfSame(s.pid, s.startTime);
      }
    } catch {
      // The scan failed; the group kill above is what remains.
    }
  }
  await Promise.all(viaInit);
  await Promise.all(
    lives.map(async (l) => {
      const f = l.found;
      const end = Date.now() + END_WAIT_MS;
      const exited = Promise.race([l.c.spawned.exited.catch(() => undefined), sleep(END_WAIT_MS)]);
      const gone = (async () => {
        if (f === undefined) return;
        while (Date.now() < end) {
          const e = readEntry(f.pid);
          if (goneFrom(e === undefined ? [] : [e], f.pid, f.startTime)) return;
          await sleep(POLL_MS);
        }
      })();
      await Promise.all([exited, gone]);
    }),
  );
  if (missingHelper) {
    throw new Error("restact: internal error: a uid canary reached its reap without its helper");
  }
  return reaped;
}

async function steps(
  i: ProofInput,
  host: HostFacts,
  plan: ProofPlan,
  lives: Live[],
  readings: ReturnType<typeof readStatic>,
  // The host's user-namespace readings, present under a preset: they classify a first start that never ran.
  userns: HostUserns | undefined,
): Promise<ContainmentProof> {
  const limit = i.memoryLimitBytes;
  const preset = i.launcher.preset?.k === "bubblewrap";
  const ended = { count: 0, slowestMs: 0 };

  const begin = (p: CanaryPlan): Live => {
    const spec: SpawnSpec = {
      launcher: i.launcher,
      host,
      mode: i.reach,
      dataBytes: p.dataBytes,
      ...(i.taskLimit === undefined ? {} : { taskLimit: i.taskLimit }),
      // Section 6 step 4: every canary carries one extra descriptor, which it closes before it says hello.
      extraDescriptor: true,
    };
    const spawned = spawnChild(spec);
    const live: Live = {
      c: { spawned, started: awaitStart(spawned, host) },
      spec,
      plan: p,
      held: 0,
      stop: 0,
    };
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
    const a = await awaitAnswer(l.c, probe, ms);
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
    const r = await ask(l, { k: "report", fds: [3] }, ANSWER_MS);
    if ("died" in r) return lost(l, r.died);
    if (r.k !== "state") return mismatch("report");
    check(
      judgeCanaryState(
        r,
        {
          fds: [3],
          dataLimit: l.plan.dataBytes,
          ...(i.taskLimit === undefined ? {} : { taskLimit: i.taskLimit }),
        },
        readHostState(f),
      ),
    );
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
    const p = i.launcher.preset;
    if (p?.k === "uid") {
      if (l.slot === undefined) {
        throw new Error("restact: internal error: a uid canary reached its end without its slot");
      }
      return endTimed(l.c, f, undefined, {
        slot: l.slot,
        id: p.range.uidBase + l.slot,
        helper: i.helper,
      });
    }
    return endTimed(l.c, f, l.init);
  };

  const end = async (l: Live): Promise<void> => {
    const f = l.found;
    if (f === undefined) throw new Error("restact: internal error: an end before the identity");
    const e = await endOf(l, f);
    ended.count++;
    ended.slowestMs = Math.max(ended.slowestMs, e.ms);
    check(e.refusal);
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
  await identify(readProcEntries(helloPids([control])), control);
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
  const scan = readProcEntries(helloPids(growers));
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
  const entries = readProcEntries(helloPids(ends));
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
  for (const l of ends) {
    if (l.loopFrom !== undefined) check(judgeLoopEnd(sinceLoop(l, l.loopFrom)));
  }

  // Step 5, under a preset only: one idle canary whose outer is killed alone.
  if (plan.reap !== undefined) {
    const idle = begin(plan.reap);
    await ready(idle);
    await identify(readProcEntries(helloPids([idle])), idle);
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
    reach: i.reach === "test" ? "tested" : "skipped",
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

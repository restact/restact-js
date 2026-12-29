// The proof's pure part (ADR 0024 section 6): the plan of canaries and the judgements over what the host measured.
// Every function here decides from numbers, parsed /proc text or synthetic entries; the steps that start a canary live
// in src/node/process/proof.ts. A report from a child is untrusted: a judgement refuses on anything it cannot parse
// and compares against the host's own read where it is given one.

import { CANARY_STEP_BYTES, type Report } from "./frames.ts";
import { MIB, STACK_LIMIT_BYTES } from "./options.ts";
import { type ProcLimit, type ProcLimits, parseLimits } from "./procfs.ts";
import { type Refusal, refuse } from "./refusals.ts";

// ADR 0024 section 5: the part of the data limit that Node's code range can take without being resident.
export const CODE_RANGE_BYTES = 512 * MIB;
// What a grower keeps free below its limit after its last step, so V8's collector can still map pages when the kernel
// refuses the final request.
export const CANARY_HEADROOM_BYTES = 32 * MIB;
// A step's cost in VmData: the buffer and a page of allocator overhead.
export const CANARY_STEP_COST_BYTES = CANARY_STEP_BYTES + 4096;
// How long a process has to exit, and to leave the host's /proc, after its group is killed.
export const END_WAIT_MS = 1000;
// The sandbox end's poll step and how long the outer's exit is awaited past END_WAIT_MS, for the report only.
export const END_POLL_MS = 10;
export const END_EXIT_GRACE_MS = 250;
// Waits for a ping or report answer, and for a grow.
export const ANSWER_MS = 10_000;
export const GROW_MS = 30_000;

// Every figure below is a whole number of bytes below 2^53: the limit is at most 2688 MiB, so 5 * limit is under
// 1.5e10 and a reached figure that the host has checked against its own read is under the limit plus one step.
export type CanaryPlan = Readonly<{
  role: "control" | "grower" | "end" | "reap";
  dataBytes: number | "unlimited";
  stopBytes?: number;
  loops: boolean;
}>;
export type ProofPlan = Readonly<{
  control: CanaryPlan;
  growers: readonly [CanaryPlan, CanaryPlan];
  batches: readonly (readonly CanaryPlan[])[];
  // A preset's step 5 canary (under the uid preset, the idle shell of step 5): started after step 3, outside the batches.
  reap?: CanaryPlan;
}>;

// The control's stop and pass mark: ceil(5 * limit / 4), in integers so no rounding enters.
const controlStop = (limit: number): number => Math.floor((5 * limit + 3) / 4);
// A grower's stop, planned by the host from the canary's own VmData at its start (v0): whole steps that leave the
// headroom below the limit, at least one step. The request that follows is larger than the headroom, so the kernel
// refuses it.
export function growerStop(limit: number, v0: number): number {
  const steps = Math.floor((limit - v0 - CANARY_HEADROOM_BYTES) / CANARY_STEP_COST_BYTES);
  return CANARY_STEP_BYTES * Math.max(1, steps);
}

// The launcher presets whose plan has a step 5 shell.
export type ProofPreset = "bubblewrap" | "uid";

// The control has no data limit; two growers sit at the limit; maxProcesses end canaries come in batches of at most
// size, and the first size of them loop.
export function planProof(i: {
  memoryLimitBytes: number;
  size: number;
  maxProcesses: number;
  preset?: ProofPreset;
}): ProofPlan {
  const limit = i.memoryLimitBytes;
  const grower = (): CanaryPlan => ({
    role: "grower",
    dataBytes: limit,
    loops: false,
  });
  const loopers = Math.min(i.size, i.maxProcesses);
  const ends: CanaryPlan[] = [];
  for (let n = 0; n < i.maxProcesses; n++) {
    ends.push({ role: "end", dataBytes: limit, loops: n < loopers });
  }
  const batches: CanaryPlan[][] = [];
  for (let at = 0; at < ends.length; at += i.size) batches.push(ends.slice(at, at + i.size));
  return {
    control: {
      role: "control",
      dataBytes: "unlimited",
      stopBytes: controlStop(limit),
      loops: false,
    },
    growers: [grower(), grower()],
    batches,
    // An inherited preset would plan a step 5 nobody asked for.
    ...(Object.hasOwn(i, "preset") && i.preset !== undefined
      ? { reap: { role: "reap", dataBytes: limit, loops: false } as CanaryPlan }
      : {}),
  };
}

// A static refusal rejects before any canary is planned.
export function startProof(i: {
  memoryLimitBytes: number;
  size: number;
  maxProcesses: number;
  preset?: ProofPreset;
  staticRefusals: readonly Refusal[];
}): ProofPlan {
  if (i.staticRefusals.length > 0) throw refuse(i.staticRefusals);
  return planProof(i);
}

// The behavioural steps stop at the first refusal, which is the whole rejection; a later step never runs.
export function runJudgements(steps: readonly (() => Refusal | undefined)[]): void {
  for (const step of steps) {
    const r = step();
    if (r !== undefined) throw refuse([r]);
  }
}

type Outcome = { reachedBytes: number; refused: boolean } | { died: string };

// reached is a child's figure: a huge one only compares above the mark, and the products below stay exact for every
// figure near the mark, which is under 1.5e10.
export function judgeControl(r: Outcome, limit: number): Refusal | undefined {
  const controlBytes = controlStop(limit);
  if ("died" in r) {
    return { code: "proof-control", values: { reached: 0, controlBytes, died: "yes" } };
  }
  if (!r.refused && 4 * r.reachedBytes >= 5 * limit) return undefined;
  return {
    code: "proof-control",
    values: { reached: r.reachedBytes, controlBytes, died: "no" },
  };
}

// The band is compared in whole bytes: refused with 2 * reached < limit - R is low; the printed low edge rounds up.
// stop is the host's planned stop for this grower. A grant of the final request, or a figure above the limit, shows
// that no limit held.
export function judgeGrower(r: Outcome, limit: number, stop: number): Refusal | undefined {
  if ("died" in r) {
    return { code: "proof-canary-lost", values: { canary: "grower", status: r.died } };
  }
  // A grower never writes past the stop it was given, so a figure above it is not the host's plan.
  if (!r.refused || r.reachedBytes > limit || r.reachedBytes > stop) {
    return {
      code: "proof-memory-unlimited",
      values: { reached: r.reachedBytes, stop, limit },
    };
  }
  if (2 * r.reachedBytes < limit - CODE_RANGE_BYTES) {
    return {
      code: "proof-memory-low",
      values: {
        reached: r.reachedBytes,
        bandLow: Math.ceil((limit - CODE_RANGE_BYTES) / 2),
        bandHigh: limit,
      },
    };
  }
  return undefined;
}

// With no room for the band the grow is refused before it starts: the stop's double lies below the band's low edge, so
// no honest refusal could land inside the band. v0 is the start the canary counted, which the refusal names.
export function judgeGrowRoom(limit: number, stop: number, v0: number): Refusal | undefined {
  if (2 * stop >= limit - CODE_RANGE_BYTES) return undefined;
  return {
    code: "proof-memory-start",
    values: {
      start: v0,
      stop,
      bandLow: Math.ceil((limit - CODE_RANGE_BYTES) / 2),
      bandHigh: limit,
    },
  };
}

// The host's own VmData read of a canary against the figure it reported: at least the report (a forged figure has no
// pages behind it) and, for a limited canary, at most the limit (above it no limit held). No read is not a pass.
export function judgeHeld(
  vm: number | undefined,
  reported: number,
  limit: number | "unlimited",
  stop: number,
  canary = "grower",
): Refusal | undefined {
  if (vm === undefined) {
    return { code: "proof-canary-lost", values: { canary, status: "no VmData" } };
  }
  if (limit !== "unlimited" && vm > limit) {
    return { code: "proof-memory-unlimited", values: { reached: vm, stop, limit } };
  }
  if (vm < reported) {
    return { code: "canary-breach", values: { probe: "grow", fault: "wrong-report" } };
  }
  return undefined;
}

// A looping canary writes nothing after its loop probe: bytes still buffered on its channel, or an event that arrived
// after the probe, is a breach.
export function judgeLoopEnd(e: { buffered: number; after: number }): Refusal | undefined {
  if (e.buffered === 0 && e.after === 0) return undefined;
  return { code: "canary-breach", values: { probe: "loop", fault: "bad-frame" } };
}

// A grower still holds what it grew, and the death is the host's own exit status.
export function judgeHold(
  grown: number,
  pong: { heldBytes: number } | { died: string },
): Refusal | undefined {
  if ("died" in pong) {
    return { code: "proof-canary-lost", values: { canary: "grower", status: pong.died } };
  }
  if (pong.heldBytes >= grown) return undefined;
  return {
    code: "proof-canary-lost",
    values: {
      canary: "grower",
      status: "held " + String(pong.heldBytes) + " of " + String(grown) + " bytes",
    },
  };
}

export type ProcEntry = Readonly<{
  pid: number;
  argv?: readonly string[];
  nspid?: readonly number[];
  startTime?: bigint;
  // The parent's pid in the pid namespace the host reads: the bubblewrap init's cross-check needs it.
  ppid?: number;
}>;

// The parent's pid from the status file and the stat file. Two values that differ are trusted by neither: the reads are
// not atomic, and a reparent between them gives two parents.
export function mergePpid(
  status: number | undefined,
  stat: number | undefined,
): number | undefined {
  return status !== undefined && stat !== undefined && status !== stat
    ? undefined
    : (status ?? stat);
}

// The pids whose command line a scan has to read: only an entry whose innermost NSpid is a pid a hello reported can
// match, and reading the command line of any other process can block.
export function pidsToIdentify(
  entries: Iterable<{ readonly pid: number; readonly nspid?: readonly number[] }>,
  helloPids: readonly number[],
): number[] {
  const out: number[] = [];
  for (const e of entries) {
    const inner = e.nspid?.[e.nspid.length - 1];
    if (inner !== undefined && helloPids.includes(inner)) out.push(e.pid);
  }
  return out;
}

// Entries whose command line starts with the spawned argv (which carries the random id): what a reap signals for a
// canary that was never identified. An entry without a start time cannot be signalled safely.
export function findStrays(
  entries: Iterable<ProcEntry>,
  argv: readonly string[],
): { pid: number; startTime: bigint }[] {
  const out: { pid: number; startTime: bigint }[] = [];
  for (const e of entries) {
    const { argv: theirs, startTime } = e;
    if (theirs === undefined || startTime === undefined) continue;
    if (theirs.length < argv.length || !argv.every((a, n) => theirs[n] === a)) continue;
    out.push({ pid: e.pid, startTime });
  }
  return out;
}

// A child is the one process whose command line starts with the spawned argv (a launcher's client holds that argv
// after its own, so it does not match) and whose innermost NSpid is the pid the hello reported. An entry without a
// readable command line, NSpid or start time cannot be told from a stranger and is not a match.
export function findChild(
  entries: Iterable<ProcEntry>,
  argv: readonly string[],
  helloPid: number,
): { k: "one"; pid: number; startTime: bigint } | { k: "none" } | { k: "many"; count: number } {
  const found: { pid: number; startTime: bigint }[] = [];
  for (const e of entries) {
    const { argv: theirs, nspid, startTime } = e;
    if (theirs === undefined || nspid === undefined || startTime === undefined) continue;
    if (theirs.length < argv.length || !argv.every((a, n) => theirs[n] === a)) continue;
    if (nspid[nspid.length - 1] !== helloPid) continue;
    found.push({ pid: e.pid, startTime });
  }
  const [first] = found;
  if (first === undefined) return { k: "none" };
  return found.length === 1 ? { k: "one", ...first } : { k: "many", count: found.length };
}

// The pid is gone when no entry holds it, or the entry holds another start time (a reused pid). An entry whose start
// time was unreadable is not proof of absence.
export function goneFrom(entries: Iterable<ProcEntry>, pid: number, startTime: bigint): boolean {
  for (const e of entries) {
    if (e.pid !== pid) continue;
    // An entry with no start time of its own could not be read, so it is not gone.
    if (!Object.hasOwn(e, "startTime") || e.startTime === undefined || e.startTime === startTime)
      return false;
  }
  return true;
}

// Times are differences from the kill, on the host's own clock. An exit before the kill is a canary that ended by
// itself, unless the process found for it outlives the kill: that one is a survivor, and the end check says so.
//
// With initPid (a bubblewrap sandbox) the init must also be gone within END_WAIT_MS of the kill: Node's exit alone
// does not prove the sandbox's namespace is empty.
//
// With uid true (the uid preset) the id of the slot must also be clear of /proc within END_WAIT_MS: the spawned process's
// exit does not prove that nothing else runs as the slot. uidClearAtMs absent is an id still held at the deadline, and
// uidPid is the process left.
//
// sent false means no signal reached the sandbox, so the times are read against the call's own time: an end whose parts
// all fall inside the window is a canary that ended by itself, and anything missing is judged by the order below.
// sent absent is 6a's group kill.
//
// end true means an operator's `end` command did the ending: killedAtMs is its start, and endAtMs, present only when it
// exited 0, has to be within END_WAIT_MS as well. That check comes first.
export function judgeEnd(input: {
  killedAtMs: number;
  exitedAtMs?: number;
  goneAtMs?: number;
  pid: number;
  initPid?: number;
  initGoneAtMs?: number;
  sent?: boolean;
  uid?: boolean;
  uidClearAtMs?: number;
  uidPid?: number;
  end?: boolean;
  endAtMs?: number;
}): Refusal | undefined {
  // No prototype: an inherited time would show as gone what was never seen to leave.
  const e = Object.assign(Object.create(null) as typeof input, input);
  const within = (at: number | undefined): boolean =>
    at !== undefined && at - e.killedAtMs <= END_WAIT_MS;
  const ms = (at: number | undefined): number | "not seen" =>
    at === undefined ? "not seen" : at - e.killedAtMs;
  const refuseEnd = (check: string, pid: number | "none" = e.pid): Refusal => ({
    code: "proof-end",
    values: {
      pid,
      waitMs: END_WAIT_MS,
      check,
      ...(e.end === true ? { endMs: ms(e.endAtMs) } : {}),
      exitMs: ms(e.exitedAtMs),
      goneMs: ms(e.goneAtMs),
      ...(e.initPid === undefined ? {} : { initMs: ms(e.initGoneAtMs) }),
      // Neither a clear time nor a pid left: the helper confirmed no kill, so nothing looked for the id.
      ...(e.uid === true && (e.uidClearAtMs !== undefined || e.uidPid !== undefined)
        ? { uidMs: ms(e.uidClearAtMs) }
        : {}),
    },
  });
  if (e.end === true && !within(e.endAtMs)) {
    return refuseEnd("end");
  }
  const initEnd = (): Refusal | undefined =>
    e.initPid !== undefined && !within(e.initGoneAtMs) ? refuseEnd("init", e.initPid) : undefined;
  const uidEnd = (): Refusal | undefined =>
    e.uid === true && !within(e.uidClearAtMs)
      ? refuseEnd("uid", e.uidPid ?? (e.uidClearAtMs === undefined ? "none" : e.pid))
      : undefined;
  const lost: Refusal = {
    code: "proof-canary-lost",
    values: { canary: "end", status: "exited before the kill" },
  };
  if (
    e.sent === false &&
    within(e.exitedAtMs) &&
    within(e.goneAtMs) &&
    initEnd() === undefined &&
    uidEnd() === undefined
  ) {
    return lost;
  }
  if (e.exitedAtMs !== undefined && e.exitedAtMs < e.killedAtMs) {
    if (!within(e.goneAtMs)) {
      return refuseEnd("gone");
    }
    // Something that outlives the end is the worse fact; a lost canary is one where everything is gone.
    const init = initEnd() ?? uidEnd();
    if (init !== undefined) return init;
    return lost;
  }
  if (!within(e.exitedAtMs)) {
    return refuseEnd("exit");
  }
  if (!within(e.goneAtMs)) {
    return refuseEnd("gone");
  }
  return initEnd() ?? uidEnd();
}

// Step 5: the outer alone was killed, and the init has to leave the host's /proc (a zombie is still there) within
// END_WAIT_MS. An absent time is an init still there at the deadline.
export function judgeReap(input: {
  killedAtMs: number;
  initGoneAtMs?: number;
  pid: number;
}): Refusal | undefined {
  const e = Object.assign(Object.create(null) as typeof input, input);
  if (e.initGoneAtMs !== undefined && e.initGoneAtMs - e.killedAtMs <= END_WAIT_MS)
    return undefined;
  return { code: "proof-reap", values: { pid: e.pid, waitMs: END_WAIT_MS } };
}

// The sandbox's end starts with the init's SIGKILL, and only for the init that was identified: the outer still running
// and the init's start time unchanged. Anything else waits and signals nothing, since a reused pid is not ours to kill.
export function planEnd(e: {
  outerExited: boolean;
  initStartNow?: bigint;
  initStart: bigint;
}): "kill-init" | "wait" {
  return !e.outerExited && e.initStartNow === e.initStart ? "kill-init" : "wait";
}

const CPU_SECONDS = 300n;
const shown = (l: ProcLimit["soft"]): string => (l === "unlimited" ? l : String(l));

// One row must read the wanted value, soft and hard alike.
function limitRow(name: string, row: ProcLimit, wanted: bigint | "unlimited"): Refusal | undefined {
  if (row.soft === wanted && row.hard === wanted) return undefined;
  return {
    code: "proof-limits",
    values: { limit: name, wanted: shown(wanted), soft: shown(row.soft), hard: shown(row.hard) },
  };
}

function judgeLimits(
  p: ProcLimits,
  c: { dataLimit: number | "unlimited"; taskLimit?: number },
): Refusal | undefined {
  return (
    limitRow("cpu", p.cpu, CPU_SECONDS) ??
    limitRow("core", p.core, 0n) ??
    limitRow("data", p.data, c.dataLimit === "unlimited" ? c.dataLimit : BigInt(c.dataLimit)) ??
    limitRow("stack", p.stack, BigInt(STACK_LIMIT_BYTES)) ??
    limitRow("file size", p.fileSize, 0n) ??
    (!Object.hasOwn(c, "taskLimit") || c.taskLimit === undefined
      ? undefined
      : limitRow("processes", p.processes, BigInt(c.taskLimit)))
  );
}

// The number the proof plants its extra descriptor on: high, since a file the runtime opens takes the lowest free one
// and a read by number would take that file for the planted one.
export const EXTRA_FD = 100;

// A canary's state report: descriptors, then environment, then limits. The report and the host's own read of
// /proc/<pid>/limits must each hold every wanted row; a missing record, an unparseable text, a differing read or no
// host read refuses, since a child can print any text.
export function judgeState(
  s: Report & { k: "state" },
  c: {
    fds: readonly number[];
    dataLimit: number | "unlimited";
    taskLimit?: number;
    hostLimits: ProcLimits | "unreadable";
  },
): Refusal | undefined {
  for (const fd of c.fds) {
    const record = s.fds.find((f) => f.fd === fd);
    if (record === undefined || record.open) {
      return { code: "proof-descriptors", values: { descriptor: fd, read: "child" } };
    }
  }
  if (s.env.length > 0) {
    // Only the name reaches the refusal: the text after '=' is a value that may be a secret.
    const names = s.env.map((e) => {
      const at = e.indexOf("=");
      return at < 0 ? e : e.slice(0, at);
    });
    return {
      code: "proof-environment",
      values: { count: names.length, names: names.join(",") },
    };
  }
  const reported = parseLimits(s.limits);
  if (reported === undefined || c.hostLimits === "unreadable") {
    return {
      code: "proof-limits",
      values: {
        limit: "limits",
        wanted: "a readable table",
        soft: "unreadable",
        hard: "unreadable",
      },
    };
  }
  return judgeLimits(reported, c) ?? judgeLimits(c.hostLimits, c);
}

// The host's own reads of the extra descriptor and the environment. A read that is denied refuses: a launcher that
// makes the child non-dumpable would otherwise leave the report as the only word.
export function judgeHostState(
  h: {
    pid: number;
    extraFd: "open" | "closed" | "gone" | { denied: string };
    environ: string | { denied: string };
  },
  launcher?: "operator",
): Refusal | undefined {
  const unreadable = (file: string, errno: string): Refusal => ({
    code: "host-file-unreadable",
    values: {
      path: "/proc/" + String(h.pid) + "/" + file,
      reason: errno === "EACCES" || errno === "EPERM" ? "permission" : "io-error",
      errno,
      ...(launcher === undefined ? {} : { launcher }),
    },
  });
  if (h.extraFd === "gone") {
    return { code: "proof-canary-lost", values: { canary: "canary", status: "gone" } };
  }
  if (typeof h.extraFd === "object") return unreadable("fd/" + String(EXTRA_FD), h.extraFd.denied);
  if (h.extraFd === "open") {
    return { code: "proof-descriptors", values: { descriptor: EXTRA_FD, read: "host" } };
  }
  if (typeof h.environ === "object") return unreadable("environ", h.environ.denied);
  const names = h.environ
    .split("\0")
    .filter((e) => e.length > 0)
    .map((e) => (e.indexOf("=") < 0 ? e : e.slice(0, e.indexOf("="))));
  if (names.length === 0) return undefined;
  return { code: "proof-environment", values: { count: names.length, names: names.join(",") } };
}

// The host's own reads of a found canary: its limits table, the extra descriptor and its environment.
export type HostState = Readonly<{
  pid: number;
  limits: ProcLimits | "unreadable";
  extraFd: "open" | "closed" | "gone" | { denied: string };
  environ: string | { denied: string };
}>;

// The state step's one decision: a process that is gone is lost; otherwise the canary's report against the host's own
// read, then the host's own descriptor and environment reads. The limits compared with the report are the host's,
// never the report's own.
export function judgeCanaryState(
  report: Report & { k: "state" },
  ctx: {
    fds: readonly number[];
    dataLimit: number | "unlimited";
    taskLimit?: number;
    launcher?: "operator";
  },
  host: HostState,
): Refusal | undefined {
  if (host.extraFd === "gone") return judgeHostState(host);
  // Own member only: an inherited name never picks the Fix.
  const launcher = Object.hasOwn(ctx, "launcher") ? ctx.launcher : undefined;
  return judgeState(report, { ...ctx, hostLimits: host.limits }) ?? judgeHostState(host, launcher);
}

// Descriptor 4 of a preset's canary is the status stream, which nothing in the sandbox may hold. The host shows it
// from its own reads: the outer's descriptor 4 names the stream by identity (a descriptor inherited from it links to
// the same inode), neither Node's nor the init's descriptors link to it, and the descriptor list the limit shell
// passed Node does not name 4. A number alone proves nothing, since Node opens its own handles at the lowest free
// numbers.
export function judgeStatusStream(h: {
  outerPid: number;
  nodePid: number;
  outer: string | { denied: string };
  holders: readonly {
    pid: number;
    links: readonly string[] | { denied: string } | "gone" | "too-large";
  }[];
  listed: readonly number[] | { denied: string } | "malformed";
}): Refusal | undefined {
  const unreadable = (path: string, errno: string): Refusal => ({
    code: "host-file-unreadable",
    values: {
      path,
      reason: errno === "EACCES" || errno === "EPERM" ? "permission" : "io-error",
      errno,
    },
  });
  const outerPath = "/proc/" + String(h.outerPid) + "/fd/4";
  if (typeof h.outer === "object") return unreadable(outerPath, h.outer.denied);
  if (!/^(pipe|socket):\[\d+\]$/.test(h.outer)) {
    return { code: "host-file-unreadable", values: { path: outerPath, reason: "malformed" } };
  }
  for (const holder of h.holders) {
    if (holder.links === "gone") {
      return { code: "proof-canary-lost", values: { canary: "canary", status: "gone" } };
    }
    if (holder.links === "too-large") {
      return {
        code: "host-file-unreadable",
        values: { path: "/proc/" + String(holder.pid) + "/fd", reason: "too-large" },
      };
    }
    if ("denied" in holder.links) {
      return unreadable("/proc/" + String(holder.pid) + "/fd", holder.links.denied);
    }
    if (holder.links.includes(h.outer)) {
      return { code: "proof-descriptors", values: { descriptor: 4, read: "host" } };
    }
  }
  const listPath = "/proc/" + String(h.nodePid) + "/cmdline";
  if (h.listed === "malformed") {
    return { code: "host-file-unreadable", values: { path: listPath, reason: "malformed" } };
  }
  if ("denied" in h.listed) return unreadable(listPath, h.listed.denied);
  if (h.listed.includes(4))
    return { code: "proof-descriptors", values: { descriptor: 4, read: "host" } };
  return undefined;
}

// What the proof reports to the containment report of slice 7.
export type ContainmentProof = Readonly<{
  // "floor": no reach test, and every canary passed the privilege floor.
  reach: "tested" | "floor" | "skipped";
  dataLimitBytes: number;
  taskLimit?: number;
  control: { reachedBytes: number };
  growers: readonly [{ reachedBytes: number }, { reachedBytes: number }];
  ended: { count: number; slowestMs: number };
  host: { pid: number; pidNamespace: string; cgroupV2?: string; oomGroup: boolean };
  // Present under a preset launcher; version is the first line of the launcher's --version. The uid preset also names
  // its range.
  preset?:
    | { name: "bubblewrap"; version: string }
    | { name: "uid"; version: string; uidBase: number; slots: number };
}>;

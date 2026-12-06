// The process executor's static preconditions (ADR 0024 section 6, slice 6a). Pure: no node: import. The host reads its
// own files once (src/node/process/readings.ts); this module takes those readings and the options and returns every
// refusal that holds, in catalogue order, so that one rejection lists each failure. A reading that is unreadable or
// malformed refuses on its own, and the checks that need its figure are not made.

import { BWRAP, judgeLayout, type SystemLayout } from "./bubblewrap.ts";
import { MAX_FRAME_BYTES } from "./frames.ts";
import type { Reach } from "./options.ts";
import { MEMORY_LIMIT, TASK_LIMIT } from "./options.ts";
import type { Status } from "./procfs.ts";
import type { Refusal } from "./refusals.ts";

export type Reading<T> =
  | { k: "ok"; v: T }
  | { k: "absent" }
  | { k: "unreadable"; path: string; errno: string }
  | { k: "malformed"; path: string }
  // The host's files say there is nothing trustworthy to read (no mountinfo, no cgroup2 mount, a cgroup path above the root).
  | { k: "refused"; path: string; reason: "absent" | "no-cgroup2-mount" | "outside-cgroup-root" };

export type CgroupLevel = Readonly<{
  path: string; // relative to the cgroup2 mount, "/" for its root
  // The level's directory, to name a file that is not there; absent in a level built without a reader.
  dir?: string;
  // A level without cgroup.controllers is not a cgroup the host can read.
  controllers: Reading<true>;
  pidsMax: Reading<number | "max">;
  pidsCurrent: Reading<number>;
  memoryMax: Reading<number | "max">;
  memoryCurrent: Reading<number>;
  memoryStat: Reading<{ inactiveFile?: number }>;
  oomGroup: Reading<0 | 1>;
}>;

export type StaticReadings = Readonly<{
  platform: string;
  hostPid: number;
  status: Reading<Status>;
  meminfo: Reading<{ memAvailable: number }>;
  // The host's cgroup first, then each ancestor; "absent" on cgroup v1 alone.
  cgroup: Reading<readonly CgroupLevel[]>;
}>;

export type StaticInput = Readonly<{
  memoryLimitBytes: number;
  maxProcesses: number;
  taskLimit?: number;
  maxQueuedBytes: number;
  reach: Reach;
  node: string;
  root: string;
  // Present for the bubblewrap preset: the launcher binary's kind and the system layout the argv was built from.
  preset?:
    | Readonly<{
        binary: Reading<"executable" | "not-regular" | "not-executable">;
        layout: SystemLayout;
        // probeBubblewrap's result: a refusal joins the list, a pass adds nothing.
        probe?: { ok: true; version: string } | Refusal;
      }>
    | undefined;
}>;

// Each child's memory limit is for the engine's heap; the frame buffer a child can hold comes on top of it.
const PER_PROCESS_OVERHEAD = MAX_FRAME_BYTES;
const KIB = 1024;

/** maxProcesses times (memoryLimitBytes plus one frame) plus the queue: ADR 0024 "Threat model". */
export function worstCaseBytes(i: StaticInput): number {
  return i.maxProcesses * (i.memoryLimitBytes + PER_PROCESS_OVERHEAD) + i.maxQueuedBytes;
}

/** The host's levels that a child at childPath shares: the levels at or above their longest common ancestor. */
export function commonLevels(
  host: readonly CgroupLevel[],
  childPath: string,
): readonly CgroupLevel[] {
  const under = (level: string): boolean =>
    level === "/" || childPath === level || childPath.startsWith(level + "/");
  return host.filter((l) => under(l.path));
}

const levelsOf = (r: StaticReadings): readonly CgroupLevel[] =>
  r.cgroup.k === "ok" ? r.cgroup.v : [];

// The reader reports a file over its bound as this errno.
const TOO_LARGE = "EFBIG";
// Only these two mean the host's uid may not read the file; any other errno is an I/O failure.
const DENIED = new Set(["EACCES", "EPERM"]);

function unusable(rd: Reading<unknown>): Refusal | undefined {
  switch (rd.k) {
    case "unreadable":
      return {
        code: "host-file-unreadable",
        values:
          rd.errno === TOO_LARGE
            ? { path: rd.path, reason: "too-large" }
            : {
                path: rd.path,
                reason: DENIED.has(rd.errno) ? "permission" : "io-error",
                errno: rd.errno,
              },
      };
    case "malformed":
      return { code: "host-file-unreadable", values: { path: rd.path, reason: "malformed" } };
    case "refused":
      return { code: "host-file-unreadable", values: { path: rd.path, reason: rd.reason } };
    default:
      return undefined;
  }
}

// A file a pool needs that is not there is a refusal too. A level's limit files are the exception on their own (the root
// level has none, and a controller that is off at a level has no file); they refuse only where a file they pair with is there.
function missing(path: string): Refusal {
  return { code: "host-file-unreadable", values: { path, reason: "absent" } };
}

const present = (rd: Reading<unknown>): boolean => rd.k !== "absent";

// The first file of a level that the host cannot use, in a fixed order: one refusal per level keeps the message's room for
// the other codes.
function levelRefusal(l: CgroupLevel): Refusal | undefined {
  const at = (name: string): string => (l.dir ?? (l.path === "/" ? "" : l.path)) + "/" + name;
  const files: [string, Reading<unknown>, boolean][] = [
    ["cgroup.controllers", l.controllers, true],
    ["pids.max", l.pidsMax, present(l.pidsCurrent)],
    ["pids.current", l.pidsCurrent, present(l.pidsMax)],
    ["memory.max", l.memoryMax, present(l.memoryCurrent) || present(l.oomGroup)],
    ["memory.current", l.memoryCurrent, present(l.memoryMax) || present(l.oomGroup)],
    ["memory.stat", l.memoryStat, present(l.memoryMax) || present(l.oomGroup)],
    ["memory.oom.group", l.oomGroup, false],
  ];
  for (const [name, rd, needed] of files) {
    const bad = unusable(rd);
    if (bad) return bad;
    if (rd.k === "absent" && needed) return missing(at(name));
  }
  return undefined;
}

function fileRefusals(r: StaticReadings): Refusal[] {
  const out: Refusal[] = [];
  const push = (x: Refusal | undefined) => {
    if (x) out.push(x);
  };
  if (r.status.k === "absent") out.push(missing("/proc/self/status"));
  else push(unusable(r.status));
  if (r.meminfo.k === "absent") out.push(missing("/proc/meminfo"));
  else push(unusable(r.meminfo));
  push(unusable(r.cgroup));
  for (const l of levelsOf(r)) push(levelRefusal(l));
  return out;
}

const hasBadChar = (p: string): boolean => /[\s\\]/.test(p);

// The room a level leaves for pids: pids.max less pids.current, at a level that has a number for both.
function pidsRoom(l: CgroupLevel): number | undefined {
  if (l.pidsMax.k !== "ok" || l.pidsMax.v === "max" || l.pidsCurrent.k !== "ok") return undefined;
  return l.pidsMax.v - l.pidsCurrent.v;
}

function pidsRefusal(r: StaticReadings, i: StaticInput): Refusal | undefined {
  if (i.taskLimit === undefined) return undefined;
  let tight: { l: CgroupLevel; room: number } | undefined;
  for (const l of levelsOf(r)) {
    const room = pidsRoom(l);
    if (room !== undefined && (tight === undefined || room < tight.room)) tight = { l, room };
  }
  const need = i.maxProcesses * (i.taskLimit + 1);
  if (!tight || need <= tight.room) return undefined;
  const { l, room } = tight;
  const fitProcesses = Math.floor(room / (i.taskLimit + 1));
  const fitTask = Math.floor(room / i.maxProcesses) - 1;
  return {
    code: "cgroup-pids",
    values: {
      cgroup: l.path,
      pidsMax: (l.pidsMax as { v: number }).v,
      pidsCurrent: (l.pidsCurrent as { v: number }).v,
      maxProcesses: i.maxProcesses,
      taskLimit: i.taskLimit,
      needed: need,
      // A figure is shown only inside its option's range.
      ...(fitProcesses >= 1 ? { fitMaxProcesses: fitProcesses } : {}),
      ...(fitTask >= TASK_LIMIT.min ? { fitTaskLimit: fitTask } : {}),
    },
  };
}

// The memory a level leaves: memory.max less the usage the kernel will not reclaim (memory.current less inactive_file,
// not below 0). A level whose memory.stat could not be read has no room figure: the unreadable file is refused on its own.
function memRoom(l: CgroupLevel): number | undefined {
  if (
    l.memoryMax.k !== "ok" ||
    l.memoryMax.v === "max" ||
    l.memoryCurrent.k !== "ok" ||
    l.memoryStat.k !== "ok"
  ) {
    return undefined;
  }
  return l.memoryMax.v - Math.max(0, l.memoryCurrent.v - (l.memoryStat.v.inactiveFile ?? 0));
}

const failed = (rd: Reading<unknown>): boolean =>
  rd.k === "unreadable" || rd.k === "malformed" || rd.k === "refused";

// A level whose memory figures cannot be had: the check that needs them is not made, and the file is refused on its own.
function memoryUnknown(l: CgroupLevel): boolean {
  const needsStat = present(l.memoryMax) || present(l.oomGroup);
  return (
    failed(l.memoryMax) ||
    failed(l.memoryCurrent) ||
    failed(l.oomGroup) ||
    (needsStat && l.memoryStat.k !== "ok")
  );
}

function oomRefusal(r: StaticReadings, i: StaticInput): Refusal | undefined {
  if (r.meminfo.k !== "ok") return undefined;
  const levels = levelsOf(r);
  if (levels.some(memoryUnknown)) return undefined;
  const group = levels.find((l) => l.oomGroup.k === "ok" && l.oomGroup.v === 1);
  if (!group) return undefined;
  const avail = r.meminfo.v.memAvailable;
  let tight: { l: CgroupLevel; room: number } | undefined;
  for (const l of levels) {
    const room = memRoom(l);
    if (room !== undefined && (tight === undefined || room < tight.room)) tight = { l, room };
  }
  const worst = worstCaseBytes(i);
  const cap = Math.min(avail, tight?.room ?? avail);
  if (worst <= cap) return undefined;
  const perProcess = i.memoryLimitBytes + PER_PROCESS_OVERHEAD;
  const fitProcesses = Math.floor((cap - i.maxQueuedBytes) / perProcess);
  const fitBytes =
    Math.floor(
      (Math.floor((cap - i.maxQueuedBytes) / i.maxProcesses) - PER_PROCESS_OVERHEAD) / KIB,
    ) * KIB;
  return {
    code: "cgroup-oom-group",
    values: {
      // The level that has oom.group 1, the nearest to the host's own cgroup: where one child's OOM kill ends them all.
      cgroup: group.path,
      oomGroup: 1,
      worstCase: worst,
      maxQueuedBytes: i.maxQueuedBytes,
      memAvailable: avail,
      // With no memory.max in the chain, MemAvailable is the only limit and is the room.
      room: tight?.room ?? avail,
      maxProcesses: i.maxProcesses,
      memoryLimitBytes: i.memoryLimitBytes,
      ...(fitProcesses >= 1 ? { fitMaxProcesses: fitProcesses } : {}),
      ...(fitBytes >= MEMORY_LIMIT.min && fitBytes <= MEMORY_LIMIT.max
        ? { fitMemoryLimitBytes: fitBytes }
        : {}),
    },
  };
}

/** Every static precondition that fails, in catalogue order; empty when all hold. */
export function evaluateStatic(r: StaticReadings, i: StaticInput): readonly Refusal[] {
  if (r.platform !== "linux") return [{ code: "not-linux", values: { platform: r.platform } }];
  const out: Refusal[] = [];
  if (r.meminfo.k === "ok" && r.meminfo.v.memAvailable * 2 < i.memoryLimitBytes * 5) {
    out.push({
      code: "mem-available",
      values: {
        memAvailable: r.meminfo.v.memAvailable,
        limit: i.memoryLimitBytes,
        needed: i.memoryLimitBytes * 2.5,
      },
    });
  }
  if (r.status.k === "ok") {
    const ns = r.status.v.nspid;
    if (ns.length !== 1 || ns[0] !== r.hostPid) {
      out.push({
        code: "host-pid-namespace",
        values: { nspid: ns.join(" "), hostPid: r.hostPid },
      });
    }
  }
  out.push(...fileRefusals(r));
  if (i.preset !== undefined) {
    // The binary's read can fail like any host file; that is its own refusal, and no bwrap-absent is made from it.
    const bad = unusable(i.preset.binary);
    if (bad) out.push(bad);
    // pid 1 as the host's own status reports it: the sandbox's init and the outer would not be told apart from the host.
    if (
      r.hostPid === 1 &&
      r.status.k === "ok" &&
      r.status.v.nspid.length === 1 &&
      r.status.v.nspid[0] === 1
    ) {
      out.push({ code: "host-pid-one", values: { hostPid: r.hostPid } });
    }
  }
  if (i.reach === "test") {
    for (const p of [i.node, i.root]) {
      if (hasBadChar(p)) out.push({ code: "path-chars", values: { path: p } });
    }
  }
  const pids = pidsRefusal(r, i);
  if (pids) out.push(pids);
  const oom = oomRefusal(r, i);
  if (oom) out.push(oom);
  if (i.preset !== undefined) {
    const b = i.preset.binary;
    if (b.k === "absent" || (b.k === "ok" && b.v !== "executable")) {
      out.push({
        code: "bwrap-absent",
        values: { path: BWRAP, found: b.k === "absent" ? "absent" : b.v },
      });
    }
    const probe = i.preset.probe;
    if (probe !== undefined && !("ok" in probe)) out.push(probe);
    out.push(...judgeLayout(i.preset.layout));
  }
  return out;
}

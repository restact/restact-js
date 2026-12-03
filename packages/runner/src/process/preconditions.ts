// The process executor's static preconditions (ADR 0024 section 6, slice 6a). Pure: no node: import. The host reads its
// own files once (src/node/process/readings.ts); this module takes those readings and the options and returns every
// refusal that holds, in catalogue order, so that one rejection lists each failure. A reading that is unreadable or
// malformed refuses on its own, and the checks that need its figure are not made.

import { MAX_FRAME_BYTES } from "./frames.ts";
import type { Reach } from "./options.ts";
import { MEMORY_LIMIT, TASK_LIMIT } from "./options.ts";
import type { Status } from "./procfs.ts";
import type { Refusal } from "./refusals.ts";

export type Reading<T> =
  | { k: "ok"; v: T }
  | { k: "absent" }
  | { k: "unreadable"; path: string; errno: string }
  | { k: "malformed"; path: string };

export type CgroupLevel = Readonly<{
  path: string; // relative to the cgroup2 mount, "/" for its root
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

function unusable(rd: Reading<unknown>): Refusal | undefined {
  if (rd.k === "unreadable") {
    return { code: "host-file-unreadable", values: { path: rd.path, reason: rd.errno } };
  }
  if (rd.k === "malformed") {
    return { code: "host-file-unreadable", values: { path: rd.path, reason: "malformed" } };
  }
  return undefined;
}

// A file a pool needs that is not there is a refusal too, except a level's limit files (the root level has none, and a
// controller that is off at a level has no file): those are `absent` and refuse nothing.
function missing(path: string): Refusal {
  return { code: "host-file-unreadable", values: { path, reason: "absent" } };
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
  for (const l of levelsOf(r)) {
    for (const rd of [
      l.pidsMax,
      l.pidsCurrent,
      l.memoryMax,
      l.memoryCurrent,
      l.memoryStat,
      l.oomGroup,
    ]) {
      push(unusable(rd));
    }
  }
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
// not below 0). An unreadable memory.stat counts as no inactive_file, which leaves the least room.
function memRoom(l: CgroupLevel): number | undefined {
  if (l.memoryMax.k !== "ok" || l.memoryMax.v === "max" || l.memoryCurrent.k !== "ok") {
    return undefined;
  }
  const inactive = l.memoryStat.k === "ok" ? (l.memoryStat.v.inactiveFile ?? 0) : 0;
  return l.memoryMax.v - Math.max(0, l.memoryCurrent.v - inactive);
}

function oomRefusal(r: StaticReadings, i: StaticInput): Refusal | undefined {
  if (r.meminfo.k !== "ok") return undefined;
  const levels = levelsOf(r);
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
      cgroup: (tight?.l ?? group).path,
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
  if (i.reach === "test") {
    for (const p of [i.node, i.root]) {
      if (hasBadChar(p)) out.push({ code: "path-chars", values: { path: p } });
    }
  }
  const pids = pidsRefusal(r, i);
  if (pids) out.push(pids);
  const oom = oomRefusal(r, i);
  if (oom) out.push(oom);
  return out;
}

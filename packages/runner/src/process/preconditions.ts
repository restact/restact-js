// The process executor's static preconditions (ADR 0024 section 6, slice 6a). Pure: no node: import. The host reads its
// own files once (src/node/process/readings.ts); this module takes those readings and the options and returns every
// refusal that holds, in catalogue order, so that one rejection lists each failure. A reading that is unreadable or
// malformed refuses on its own, and the checks that need its figure are not made.

import { BWRAP, judgeLayout, type SystemLayout } from "./bubblewrap.ts";
import { MAX_FRAME_BYTES } from "./frames.ts";
import type { Reach } from "./options.ts";
import { MEMORY_LIMIT, TASK_LIMIT, UID_MIN_PROCESSES } from "./options.ts";
import type { IdRange, Status } from "./procfs.ts";
import type { Refusal } from "./refusals.ts";
import {
  type ChainLink,
  freeBase,
  type IdSpan,
  isSetprivLink,
  judgeProcMount,
  judgeProgramReading,
  judgeRange,
  judgeSetprivChain,
  judgeSlotWritable,
  judgeUidHost,
  type ProcMount,
  type ProgramReading,
  SETPRIV,
  type SetprivPath,
} from "./uid.ts";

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

// The uid preset's host readings (src/node/process/uid.ts): the id range, the id maps and account files, the mounts at
// /proc and the tmp directory chains. A file that is not there is "absent" for the account files alone.
export type UidStatics = Readonly<{
  range: { uidBase: number; slots: number };
  uidMap: Reading<readonly IdRange[]>;
  gidMap: Reading<readonly IdRange[]>;
  files: Readonly<{
    passwd: Reading<readonly IdSpan[]>;
    group: Reading<readonly IdSpan[]>;
    subuid: Reading<readonly IdSpan[]>;
    subgid: Reading<readonly IdSpan[]>;
  }>;
  procMounts: Reading<readonly ProcMount[]>;
  // A chain is read by realpath and lstat, so it is never "absent".
  tmpdir: Exclude<Reading<readonly ChainLink[]>, { k: "absent" }>;
  // Undefined when the host sets no compile cache.
  compileCache: Exclude<Reading<readonly ChainLink[]>, { k: "absent" }> | undefined;
}>;

// One program of an operator's launcher: the first word of argv or end, and what the host reads of it.
export type Program = Readonly<{
  path: string;
  binary: Reading<"executable" | "not-regular" | "not-executable">;
}>;

export type StaticInput = Readonly<{
  memoryLimitBytes: number;
  maxProcesses: number;
  taskLimit?: number;
  maxQueuedBytes: number;
  reach: Reach;
  node: string;
  root: string;
  // Present for a preset: the launcher binary's kind and the probe's result (a refusal joins the list, a pass adds
  // nothing), with the system layout the argv was built from (bubblewrap) or the host's statics (uid, marked by k). An
  // operator's launcher has its programs alone.
  preset?:
    | Readonly<{
        k?: undefined;
        // A set-uid file has its own variant, with the mode to print; the option probe never runs it.
        binary:
          | Reading<"executable" | "not-regular" | "not-executable">
          | Readonly<{ k: "ok"; v: "set-uid"; mode: number }>;
        layout: SystemLayout;
        probe?: { ok: true; version: string } | Refusal;
      }>
    | Readonly<{
        k: "uid";
        // The chosen path, which binary, chain and probe are about.
        setpriv: SetprivPath;
        statics: UidStatics;
        binary: Reading<"executable" | "not-regular" | "not-executable">;
        // setpriv and each directory above it, by lstat (readSetprivChain): never "absent".
        // Required when binary reads executable. Beside any other reading only a chain whose path is a link is accepted,
        // and it takes setpriv-absent's place; any other chain there throws.
        chain?: Exclude<Reading<readonly ChainLink[]>, { k: "absent" }>;
        // What the programs load (readProgramPaths): required where the chain passes, and only there.
        programs?: ProgramReading;
        probe?: { ok: true; version: string } | Refusal;
      }>
    | Readonly<{ k: "operator"; argv: Program; end?: Program }>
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

// The uid preset's least maxProcesses is 2 (#857), so a smaller figure that fits is not offered.
function leastProcesses(i: StaticInput): number {
  return i.preset?.k === "uid" ? UID_MIN_PROCESSES : 1;
}

function pidsRefusal(r: StaticReadings, i: StaticInput): Refusal | undefined {
  if (i.taskLimit === undefined) return undefined;
  let tight: { l: CgroupLevel; room: number } | undefined;
  for (const l of levelsOf(r)) {
    const room = pidsRoom(l);
    if (room !== undefined && (tight === undefined || room < tight.room)) tight = { l, room };
  }
  // The uid preset's helper is one more process of the host's cgroup, under no task limit of its own: it counts as one
  // more slot's worth of tasks.
  const helper = i.preset?.k === "uid" ? 1 : 0;
  const need = (i.maxProcesses + helper) * (i.taskLimit + 1);
  if (!tight || need <= tight.room) return undefined;
  const { l, room } = tight;
  const fitProcesses = Math.floor(room / (i.taskLimit + 1)) - helper;
  const fitTask = Math.floor(room / (i.maxProcesses + helper)) - 1;
  return {
    code: "cgroup-pids",
    values: {
      cgroup: l.path,
      pidsMax: (l.pidsMax as { v: number }).v,
      pidsCurrent: (l.pidsCurrent as { v: number }).v,
      maxProcesses: i.maxProcesses,
      taskLimit: i.taskLimit,
      needed: need,
      ...(helper === 1 ? { helper: "yes" } : {}),
      // A figure is shown only inside its option's range.
      ...(fitProcesses >= leastProcesses(i) ? { fitMaxProcesses: fitProcesses } : {}),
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
      ...(fitProcesses >= leastProcesses(i) ? { fitMaxProcesses: fitProcesses } : {}),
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
    // A program's read can fail like any host file; that is its own refusal, and no absent code is made from it.
    // argv and end may name one program, which is refused as unreadable once.
    const binaries =
      i.preset.k === "operator"
        ? new Map(operatorPrograms(i.preset).map(([, p]) => [p.path, p.binary])).values()
        : [i.preset.binary];
    for (const b of binaries) push(out, unusable(b));
    if (i.preset.k === "uid") {
      out.push(...uidFileRefusals(i.preset.statics));
      if (i.preset.chain !== undefined) push(out, unusable(i.preset.chain));
      if (i.preset.programs?.k === "unreadable") push(out, unusable(i.preset.programs));
    }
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
  if (i.preset?.k === "operator") {
    out.push(...operatorRefusals(i.preset));
  } else if (i.preset !== undefined) {
    const p = i.preset;
    const uid = p.k === "uid";
    const b = p.binary;
    // A chain that refuses is judged before the option probe: the probe is the first run of setpriv with the host's
    // four capabilities.
    const chainRefusal =
      p.k === "uid" && p.chain?.k === "ok" ? judgeSetprivChain(p.chain.v) : undefined;
    const programRefusal =
      p.k === "uid" && p.programs !== undefined ? judgeProgramReading(p.programs) : undefined;
    if (p.k === "uid") {
      // The proof reads the chain and runs the probe only for an executable binary, and runs the probe only on a chain
      // that passes: a missing chain or probe would leave setpriv unchecked, and a probe beside anything else means
      // setpriv was run with the host's four capabilities without the check.
      const runnable = b.k === "ok" && b.v === "executable";
      if (!runnable && p.chain !== undefined && !(p.chain.k === "ok" && isSetprivLink(p.chain.v))) {
        throw new TypeError(
          "restact: the uid preset has a chain of setpriv, but its setpriv does not read executable, and the proof reads none for one that is not unless its path is a link",
        );
      }
      if (runnable && p.chain === undefined) {
        throw new TypeError(
          "restact: the uid preset's setpriv reads executable, so the chain of setpriv is required",
        );
      }
      const programsDue = runnable && p.chain?.k === "ok" && chainRefusal === undefined;
      if (programsDue && p.programs === undefined) {
        throw new TypeError(
          "restact: the uid preset's chain of setpriv passes, so the reading of what its programs load is required",
        );
      }
      if (!programsDue && p.programs !== undefined) {
        throw new TypeError(
          "restact: the uid preset has a reading of what its programs load, but its setpriv is not executable or its chain was refused or unreadable",
        );
      }
      const probeDue =
        programsDue && p.programs?.k !== "unreadable" && programRefusal === undefined;
      if (probeDue && p.probe === undefined) {
        throw new TypeError(
          "restact: the uid preset's setpriv reads executable and its chain passes, so the option probe's result is required",
        );
      }
      if (!probeDue && p.probe !== undefined) {
        throw new TypeError(
          "restact: the uid preset has an option probe's result, but its setpriv is not executable, or its chain or programs did not pass",
        );
      }
      // The range check covers statics.range; a range that is not maxProcesses leaves slot ids unchecked.
      if (p.statics.range.slots !== i.maxProcesses) {
        throw new TypeError(
          "restact: the uid preset's range has " +
            String(p.statics.range.slots) +
            " slots, and maxProcesses is " +
            String(i.maxProcesses),
        );
      }
    }
    if (uid && r.status.k === "ok") push(out, judgeUidHost(r.status.v));
    if (b.k === "ok" && b.v === "set-uid") {
      out.push({ code: "bwrap-setuid", values: { path: BWRAP, mode: b.mode.toString(8) } });
    } else if (
      (b.k === "absent" || (b.k === "ok" && b.v !== "executable")) &&
      // A link at setpriv's path is refused by the chain's judge instead.
      !(p.k === "uid" && p.chain !== undefined)
    ) {
      out.push({
        code: uid ? "setpriv-absent" : "bwrap-absent",
        values: {
          // SETPRIV also stands in for a caller outside the types.
          path: p.k === "uid" ? (p.setpriv ?? SETPRIV) : BWRAP,
          found: b.k === "absent" ? "absent" : b.v,
        },
      });
    }
    push(out, chainRefusal);
    push(out, programRefusal);
    if (p.probe !== undefined && !Object.hasOwn(p.probe, "ok")) out.push(p.probe as Refusal);
    if (p.k === "uid") out.push(...uidJudgements(r, p.statics));
    else out.push(...judgeLayout(p.layout));
  }
  return out;
}

type OperatorStatics = Extract<NonNullable<StaticInput["preset"]>, { k: "operator" }>;

const operatorPrograms = (p: OperatorStatics): readonly (readonly ["argv" | "end", Program])[] => [
  ["argv", p.argv],
  ...(p.end === undefined ? [] : [["end", p.end] as const]),
];

function operatorRefusals(p: OperatorStatics): Refusal[] {
  return operatorPrograms(p).flatMap(([member, { path, binary: b }]): Refusal[] => {
    const found =
      b.k === "absent"
        ? "absent"
        : b.k !== "ok" || b.v === "executable"
          ? undefined
          : b.v === "not-regular"
            ? "not a regular file"
            : "not executable";
    return found === undefined
      ? []
      : [{ code: "launcher-absent", values: { member, path, found } }];
  });
}

function push(out: Refusal[], x: Refusal | undefined): void {
  if (x) out.push(x);
}

// An account file that is not there is no refusal; every other reading must be there, or the host's file is refused. A
// tmp chain is read by realpath and lstat, which never report "absent": its failure is an unreadable directory.
function uidFileRefusals(s: UidStatics): Refusal[] {
  const out: Refusal[] = [];
  const need = (rd: Reading<unknown>, path: string): void => {
    if (rd.k === "absent") out.push(missing(path));
    else push(out, unusable(rd));
  };
  need(s.uidMap, "/proc/self/uid_map");
  need(s.gidMap, "/proc/self/gid_map");
  for (const rd of [s.files.passwd, s.files.group, s.files.subuid, s.files.subgid]) {
    push(out, unusable(rd));
  }
  need(s.procMounts, "/proc/self/mountinfo");
  push(out, unusable(s.tmpdir));
  if (s.compileCache !== undefined) push(out, unusable(s.compileCache));
  return out;
}

const spansOf = (rd: Reading<readonly IdSpan[]>): readonly IdSpan[] => (rd.k === "ok" ? rd.v : []);

const idFilesOf = (s: UidStatics) => ({
  passwd: spansOf(s.files.passwd),
  group: spansOf(s.files.group),
  subuid: spansOf(s.files.subuid),
  subgid: spansOf(s.files.subgid),
});

// A free base is offered only where nothing it rests on was left unread: an absent account file names no id, while an
// unreadable or malformed one could name any.
export function fitBase(
  status: StaticReadings["status"],
  s: UidStatics,
  held: ReadonlySet<number>,
): number | undefined {
  const unread = Object.values(s.files).some((f) => f.k !== "ok" && f.k !== "absent");
  if (unread || status.k !== "ok" || s.uidMap.k !== "ok" || s.gidMap.k !== "ok") return undefined;
  const maps = { uid: s.uidMap.v, gid: s.gidMap.v };
  return freeBase(s.range.slots, maps, idFilesOf(s), status.v, held);
}

// Consecutive ids with one place are one refusal, so a colliding range does not push other refusals out of the message.
function joinRuns(refused: readonly Refusal[], fitUidBase: number | undefined): Refusal[] {
  const runs: { id: number; last: number; place: string }[] = [];
  for (const r of refused) {
    if (r.code !== "uid-range") continue;
    const id = Number(r.values.id);
    const place = String(r.values.place);
    const run = runs.at(-1);
    if (run !== undefined && run.place === place && run.last + 1 === id) run.last = id;
    else runs.push({ id, last: id, place });
  }
  return runs.map(({ id, last, place }) => ({
    code: "uid-range",
    values: {
      id,
      ...(last === id ? {} : { last }),
      place,
      ...(fitUidBase === undefined ? {} : { fitUidBase }),
    },
  }));
}

// A judge whose input could not be read is not run: the unreadable file is already a refusal, so the list is never empty.
function uidJudgements(r: StaticReadings, s: UidStatics): Refusal[] {
  const out: Refusal[] = [];
  if (s.uidMap.k === "ok" && s.gidMap.k === "ok" && r.status.k === "ok") {
    const refused = judgeRange(s.range, { uid: s.uidMap.v, gid: s.gidMap.v }, idFilesOf(s), {
      uid: r.status.v.uid,
      gid: r.status.v.gid,
      groups: r.status.v.groups,
    });
    const fit = refused.length === 0 ? undefined : fitBase(r.status, s, new Set());
    out.push(...joinRuns(refused, fit));
  }
  if (s.procMounts.k === "ok") push(out, judgeProcMount(s.procMounts.v));
  if (r.status.k === "ok") {
    // The effective uid: the one that owns the files the host creates.
    const hostUid = r.status.v.uid[1];
    if (s.tmpdir.k === "ok") push(out, judgeSlotWritable("tmpdir", s.tmpdir.v, hostUid));
    if (s.compileCache?.k === "ok") {
      push(out, judgeSlotWritable("compile-cache", s.compileCache.v, hostUid));
    }
  }
  return out;
}

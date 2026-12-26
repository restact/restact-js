// The host's work for an operator's launcher: one run of its `end` command, and the host's reading of itself for the
// privilege floor.
//
// An `end` (ADR 0024 section 8) runs with no shell of the host's. It always settles: a command that cannot be killed is
// left, and counted by its process group until the group is empty.
import { spawn } from "node:child_process";
import { closeSync, constants, openSync, readFileSync, readlinkSync, statSync } from "node:fs";
import type { Socket } from "node:net";
import { judgeFloor, type Privileges, privilegesOf } from "../../process/floor.ts";
import type { OperatorLauncher } from "../../process/options.ts";
import {
  type IdRange,
  parseIdMap,
  parseStat,
  parseStatus,
  type Status,
} from "../../process/procfs.ts";
import { END_POLL_MS } from "../../process/proof.ts";
import type { Refusal } from "../../process/refusals.ts";
import type { FloorSkip } from "../../process/shell.ts";
import { goneBy, readStatFile } from "./end.ts";
import type { EndingChild, EndVerdict, PresetRuntime } from "./executor.ts";
import { readBounded } from "./readings.ts";

export type EndRun =
  | {
      k: "exited";
      code: number | null;
      signal: string | null;
      startedAtMs: number;
      atMs: number;
      stderrHead: string;
    }
  | { k: "not-started"; errno: string }
  | { k: "left"; pid: number } // the bound passed and the command's group still has a member, killed or not
  | { k: "full" }; // two commands are left already, so none was started

// The commands left behind for one slot, or for one canary, by process group.
export type EndsLeft = Set<number>;

const LEFT_MAX = 2;
const STDERR_MAX_BYTES = 4096;
const DRAIN_MS = 200;
// How long after the abort a group may take to empty before the command counts as left.
const ABORTED_WAIT_MS = 200;

const errnoOf = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? "EIO";
const denied = (errno: string): boolean => errno === "EACCES" || errno === "EPERM";

// The refusal for a host's own read of /proc that failed.
export function unreadable(path: string, e: unknown): Refusal {
  const errno = errnoOf(e);
  return {
    code: "host-file-unreadable",
    values: { path, reason: denied(errno) ? "permission" : "io-error", errno },
  };
}

// ESRCH alone means the group is gone: success and EPERM both mean a member is left.
function hasMember(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (e) {
    return errnoOf(e) !== "ESRCH";
  }
}

const killOwnGroup = (group: number): void => {
  process.kill(-group, "SIGKILL");
};

export function runEnd(
  options: {
    end: readonly string[];
    env: OperatorLauncher["env"];
    id: string;
    keepStderr: boolean;
    left: EndsLeft;
    kill?: (group: number) => void; // a seam for tests; it throws as process.kill does
  },
  signal: AbortSignal,
): Promise<EndRun> {
  // Own members only: a value on Object.prototype never becomes the kill.
  const o = Object.assign(Object.create(null) as typeof options, options);
  for (const group of o.left) if (!hasMember(group)) o.left.delete(group);
  if (o.left.size >= LEFT_MAX) return Promise.resolve({ k: "full" });
  const [file, ...args] = o.end.map((w) => w.replaceAll("{id}", o.id));
  if (file === undefined) throw new Error("restact: internal error: an empty end command");
  const startedAtMs = Date.now();
  let proc: ReturnType<typeof spawn>;
  try {
    proc = spawn(file, args, {
      cwd: "/",
      // No prototype: Node copies inherited names into a child's environment. An undefined NODE_V8_COVERAGE keeps Node
      // from adding the variable itself.
      env: Object.assign(
        Object.create(null) as NodeJS.ProcessEnv,
        { NODE_V8_COVERAGE: undefined },
        o.env,
      ),
      detached: true,
      stdio: ["ignore", "ignore", o.keepStderr ? "pipe" : "ignore"],
      shell: false,
    });
  } catch (e) {
    return Promise.resolve({ k: "not-started", errno: errnoOf(e) });
  }
  return new Promise<EndRun>((resolve) => {
    const { pid, stderr } = proc;
    if (pid === undefined) {
      proc.once("error", (e) => {
        stderr?.destroy();
        resolve({ k: "not-started", errno: errnoOf(e) });
      });
      return;
    }
    proc.on("error", () => {});
    // A command still running never keeps the host alive: whoever waits for it holds a timer of its own.
    proc.unref();
    const head: Buffer[] = [];
    let kept = 0;
    stderr?.on("error", () => {});
    stderr?.on("data", (chunk: Buffer) => {
      const part = chunk.subarray(0, STDERR_MAX_BYTES - kept);
      if (part.length === 0) return;
      head.push(Buffer.from(part));
      kept += part.length;
    });
    (stderr as Socket | null)?.unref();

    let done = false;
    let aborted = false;
    let exit: { code: number | null; signal: string | null; atMs: number } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (r: EndRun): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      stderr?.destroy();
      resolve(r);
    };
    const exited = (x: NonNullable<typeof exit>): EndRun => ({
      k: "exited",
      code: x.code,
      signal: x.signal,
      startedAtMs,
      atMs: x.atMs,
      stderrHead: Buffer.concat(head).toString("utf8"),
    });
    const onAbort = (): void => {
      if (exit !== undefined || done) return;
      aborted = true;
      try {
        (o.kill ?? killOwnGroup)(pid);
      } catch {
        // Refused or gone: the group is looked at below either way.
      }
      const until = Date.now() + ABORTED_WAIT_MS;
      const look = (): void => {
        const member = hasMember(pid);
        if (!member && exit !== undefined) {
          settle(exited(exit));
        } else if (Date.now() < until) {
          timer = setTimeout(look, END_POLL_MS);
        } else if (member) {
          o.left.add(pid);
          settle({ k: "left", pid });
        } else {
          // Gone with its exit not yet reported: never an exit of 0.
          settle(exited({ code: null, signal: "SIGKILL", atMs: Date.now() }));
        }
      };
      look();
    };
    proc.once("exit", (code, sig) => {
      const x = { code, signal: sig, atMs: Date.now() };
      exit = x;
      if (aborted) return;
      if (hasMember(pid)) o.left.add(pid);
      if (!stderr) return settle(exited(x));
      // A member that holds the pipe cannot hold the answer; the immediate runs after the loop's next read of it.
      const finish = (): void => settle(exited(x));
      timer = setTimeout(() => setImmediate(finish), DRAIN_MS);
      proc.once("close", finish);
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

// ---- the host's own reading for the privilege floor (ADR 0024 section 4) -------------------------------------------

// skips: the shell's floor attempts that also work for the host, so a child that makes them gained nothing.
export type FloorHost = Readonly<{ own: Privileges; skips: readonly FloorSkip[] }>;

export type FloorIo = Readonly<{
  read(path: string): string;
  openAppend(path: string): void; // opens to append and closes; throws when it cannot
  ownerOf(path: string): number;
}>;

const REAL_FLOOR_IO: FloorIo = {
  read: (path) => readBounded(path),
  // No O_CREAT, and nothing is ever written.
  openAppend: (path) => closeSync(openSync(path, constants.O_WRONLY | constants.O_APPEND)),
  ownerOf: (path) => statSync(path).uid,
};

// Read again for each child: a host may give up its uid after the pool has started. A skip that cannot be shown is not
// taken.
export function readFloorHost(io?: Partial<FloorIo>): FloorHost | Refusal {
  const r: FloorIo = Object.assign(Object.create(null) as FloorIo, REAL_FLOOR_IO, io);
  const statusPath = "/proc/self/status";
  const mapPath = "/proc/self/uid_map";
  let path = statusPath;
  let statusText: string;
  let mapText: string;
  try {
    statusText = r.read(path);
    path = mapPath;
    mapText = r.read(path);
  } catch (e) {
    return unreadable(path, e);
  }
  const status = parseStatus(statusText);
  if (status === undefined) {
    return { code: "host-file-unreadable", values: { path: statusPath, reason: "malformed" } };
  }
  const own = privilegesOf(status, parseIdMap(mapText));
  const skips: FloorSkip[] = [];
  try {
    r.openAppend("/proc/sys/kernel/core_pattern");
    skips.push("core-pattern");
  } catch {
    // The host cannot, so the child has to fail too.
  }
  try {
    const owner = r.ownerOf("/dev/null");
    const overflow = /^(0|[1-9][0-9]*)\n?$/.exec(r.read("/proc/sys/kernel/overflowuid"))?.[1];
    if (overflow !== undefined && owner === own.uids[1] && owner !== Number(overflow)) {
      skips.push("dev-null-owner");
    }
  } catch {
    // Not shown to own it, so the child is tested.
  }
  return Object.assign(Object.create(null) as FloorHost, { own, skips });
}

// ---- a child under the floor ----------------------------------------------------------------------------------------

// A failed read throws an error with .code; undefined is a text that does not parse.
export type FloorChildIo = Readonly<{
  status(pid: number): Status | undefined;
  uidMap(pid: number): readonly IdRange[] | undefined;
  // Only whether the link may be read matters, so its text is dropped.
  nsLink(pid: number): void;
  startTime(pid: number): bigint | undefined;
  readFloorHost(): FloorHost | Refusal;
}>;

// The floor's reads of the host and of a child. The proof's own reads take these members by name.
export const REAL_FLOOR_CHILD_IO: FloorChildIo = {
  status: (pid) => parseStatus(readFileSync("/proc/" + String(pid) + "/status", "utf8")),
  uidMap: (pid) => parseIdMap(readBounded("/proc/" + String(pid) + "/uid_map")),
  nsLink: (pid) => void readlinkSync("/proc/" + String(pid) + "/ns/mnt"),
  startTime: (pid) => parseStat(readFileSync("/proc/" + String(pid) + "/stat", "utf8"))?.startTime,
  readFloorHost: () => readFloorHost(),
};

// The whole judgement of one child, identified by pid and start time, against the host read right before it.
export function judgeFloorChild(
  f: { pid: number; startTime: bigint },
  role: string,
  io?: Partial<FloorChildIo>,
): Refusal | undefined {
  const r: FloorChildIo = Object.assign(
    Object.create(null) as FloorChildIo,
    REAL_FLOOR_CHILD_IO,
    io,
  );
  const lost: Refusal = { code: "proof-canary-lost", values: { canary: role, status: "gone" } };
  const base = "/proc/" + String(f.pid) + "/";
  let path = base + "status";
  let status: Status | undefined;
  let uidMap: readonly IdRange[] | undefined;
  try {
    status = r.status(f.pid);
    if (status === undefined) {
      return { code: "host-file-unreadable", values: { path, reason: "malformed" } };
    }
    path = base + "uid_map";
    uidMap = r.uidMap(f.pid);
  } catch (e) {
    const errno = errnoOf(e);
    return errno === "ENOENT" || errno === "ESRCH" ? lost : unreadable(path, e);
  }
  // The kernel's own answer: it allows this read only to a host with at least the child's authority, which the map
  // cannot show for a user namespace above the host's.
  let link: { e: unknown } | undefined;
  try {
    r.nsLink(f.pid);
  } catch (e) {
    link = { e };
  }
  // A process that has exited keeps its start time until it is reaped, so the state is read too. A stat that is gone is
  // left to the start time's read. Not read through startTime: the proof's scans count an unreaped process as there.
  let exited = false;
  try {
    const state = parseStat(readFileSync(base + "stat", "utf8"))?.state;
    exited = state === undefined || /^[ZXx]$/.test(state);
  } catch (e) {
    const errno = errnoOf(e);
    exited = errno !== "ENOENT" && errno !== "ESRCH";
  }
  // The reads hold for the process that was found only while its start time is unchanged, so that is read last.
  let startTime: bigint | undefined;
  try {
    startTime = r.startTime(f.pid);
  } catch {
    // Not shown to be the same process.
  }
  if (exited || startTime !== f.startTime) return lost;
  const host = r.readFloorHost();
  if (Object.hasOwn(host, "code")) return host as Refusal;
  const refusal = judgeFloor(privilegesOf(status, uidMap), (host as FloorHost).own);
  if (refusal !== undefined || link === undefined) return refusal;
  const errno = errnoOf(link.e);
  return denied(errno)
    ? { code: "launcher-floor", values: { check: "host-read", got: errno, host: "allowed" } }
    : unreadable(base + "ns/mnt", link.e);
}

// ---- the runtime ----------------------------------------------------------------------------------------------------

// How long after an `end` exited 0 the child's Node process may still be in /proc.
const CHILD_GONE_MS = 250;

export function operatorRuntime(options: {
  end?: readonly string[];
  env: OperatorLauncher["env"];
  floor: boolean;
  runEnd?: typeof runEnd; // a seam for tests
  readFloorHost?: () => FloorHost | Refusal;
}): PresetRuntime {
  // Own members only: a value on Object.prototype never supplies an end or a seam.
  const o = Object.assign(Object.create(null) as typeof options, options);
  const run = o.runEnd ?? runEnd;
  const readHost = o.readFloorHost;
  const { end, env } = o;
  // The `end` commands left behind, apart for each slot and kept across its children.
  const leftBySlot = new Map<number, EndsLeft>();

  const not = (why: string): EndVerdict => ({ counted: false, why });

  const endSpawned = async (
    words: readonly string[],
    c: EndingChild,
    signal: AbortSignal,
  ): Promise<EndVerdict> => {
    let left = leftBySlot.get(c.slot);
    if (left === undefined) {
      left = new Set();
      leftBySlot.set(c.slot, left);
    }
    const found = Object.hasOwn(c, "found") ? c.found : undefined;
    const reaped = c.spawned.reaped();
    const r = await run({ end: words, env, id: c.spawned.id, keepStderr: false, left }, signal);
    if (r.k === "full") return not("end-running");
    if (r.k === "not-started") return not("end-not-started");
    // A command left at the bound is the executor's own end-timeout, whatever this says.
    if (r.k === "left" || r.code !== 0 || r.signal !== null) return not("end-failed");
    if (found !== undefined) {
      const gone = await goneBy(found, Date.now() + CHILD_GONE_MS, readStatFile);
      return gone === undefined ? not("child-left") : { counted: true };
    }
    // Never identified, so there is no process to look for: a client that lives on may still be creating its child.
    // The answer waits for the client's exit, so that the next attempt begins right after it.
    if (reaped) return { counted: true };
    let onAbort = (): void => {};
    await Promise.race([
      c.spawned.exited,
      new Promise<void>((resolve) => {
        onAbort = resolve;
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    signal.removeEventListener("abort", onAbort);
    return not("child-left");
  };

  // A refusal of any kind is a security event: it says the child had too much, or that the floor cannot be judged.
  const afterHello: NonNullable<PresetRuntime["afterHello"]> = async (c) => {
    const refusal = judgeFloorChild(
      c.found,
      "child",
      readHost === undefined ? undefined : { readFloorHost: readHost },
    );
    if (refusal === undefined || refusal.code === "launcher-floor") return refusal;
    return { code: "launcher-floor", values: { check: "host-read", got: refusal.code, host: "" } };
  };

  return {
    ...(end === undefined
      ? {}
      : { endSpawned: (c: EndingChild, signal: AbortSignal) => endSpawned(end, c, signal) }),
    ...(o.floor ? { afterHello } : {}),
  };
}

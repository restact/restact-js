// The host side of the uid preset (ADR 0024 sections 7 and 8, slice 6c): the account, id-map, mount and tmp readings the
// pure judges take, the setpriv binary's kind and the option probe. Node-only, so it lives under src/node/ (ADR 0001).
import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { getCompileCacheDir } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Reading, UidStatics } from "../../process/preconditions.ts";
import {
  parseIdMap,
  parseMountinfoSuper,
  parseStat,
  parseStatus,
  type Status,
} from "../../process/procfs.ts";
import type { Refusal } from "../../process/refusals.ts";
import {
  type ChainLink,
  HELPER_CAPS,
  helperArgv,
  judgeIdState,
  MAX_RANGE_SLOTS,
  parseHelperLine,
  parseIdFile,
  SETPRIV,
} from "../../process/uid.ts";
import {
  type BinaryIo,
  type ProbeIo,
  probeRun,
  readBwrapBinary,
  realProbeIo,
} from "./bubblewrap.ts";
import { errnoOf, read, realIo, type StaticIo } from "./readings.ts";

/** The files, the directories' owners and modes, and the two directories the readings start from. */
export type UidIo = StaticIo &
  Readonly<{
    /** The canonical path, or a throw whose `code` is an errno string. */
    realpath(path: string): string;
    /** The owner and mode of the path itself (a link is not followed), or a throw as above. */
    lstat(path: string): { uid: number; mode: number };
    tmpdir(): string;
    compileCacheDir(): string | undefined;
  }>;

const realUidIo = (): UidIo => ({
  ...realIo(),
  realpath: realpathSync,
  lstat: lstatSync,
  tmpdir,
  compileCacheDir: getCompileCacheDir,
});

// Each link is the parent of the one before it: the realpath of the directory, then every ancestor up to "/". The path of
// a link is the dirname of the one below, so no ancestor is skipped. The loop stops at "/" and runs at most MAX_DEPTH times.
const MAX_DEPTH = 4096;
// A chain is read by realpath and lstat, so it is never "absent".
type ChainReading = Exclude<Reading<readonly ChainLink[]>, { k: "absent" }>;
function readChain(io: UidIo, dir: string): ChainReading {
  const out: ChainLink[] = [];
  try {
    let path = io.realpath(dir);
    if (!path.startsWith("/")) return { k: "malformed", path: dir };
    for (let n = 0; n < MAX_DEPTH; n++) {
      const s = io.lstat(path);
      out.push({ path, uid: s.uid, mode: s.mode });
      if (path === "/") return { k: "ok", v: out };
      path = path.slice(0, path.lastIndexOf("/")) || "/";
    }
    return { k: "malformed", path: dir };
  } catch (e) {
    return { k: "unreadable", path: dir, errno: errnoOf(e) };
  }
}

/**
 * The host's readings for the uid preset's judges. Synchronous, once per start. A file that cannot be read or parsed is a
 * reading the evaluator refuses on; an account file that is not there is "absent" and no refusal.
 */
export function readUidStatics(
  range: { uidBase: number; slots: number },
  io: UidIo = realUidIo(),
): UidStatics {
  const cache = io.compileCacheDir();
  return {
    range,
    uidMap: read(io, "/proc/self/uid_map", parseIdMap),
    gidMap: read(io, "/proc/self/gid_map", parseIdMap),
    files: {
      passwd: read(io, "/etc/passwd", (t) => parseIdFile(t, "passwd")),
      group: read(io, "/etc/group", (t) => parseIdFile(t, "group")),
      subuid: read(io, "/etc/subuid", (t) => parseIdFile(t, "subid")),
      subgid: read(io, "/etc/subgid", (t) => parseIdFile(t, "subid")),
    },
    // Every mount at /proc reaches the judge: the list's order does not say which one is on top.
    procMounts: read(io, "/proc/self/mountinfo", (t) =>
      parseMountinfoSuper(t)
        ?.filter((m) => m.point === "/proc")
        .map((m) => ({ point: m.point, fsType: m.fsType, superOptions: m.superOptions })),
    ),
    tmpdir: readChain(io, io.tmpdir()),
    compileCache: cache === undefined ? undefined : readChain(io, cache),
  };
}

/** The kind of /usr/bin/setpriv, read as the bubblewrap binary's is. */
export function readSetprivBinary(
  io: BinaryIo = { path: SETPRIV, stat: statSync, access: accessSync },
): Reading<"executable" | "not-regular" | "not-executable"> {
  return readBwrapBinary(io);
}

/**
 * Runs the argv (setpriv's options with --version, so setpriv checks them and exits before any id changes) once.
 * Exit 0 gives the version; any other end is setpriv-options. Never rejects, except for an argv that is not SETPRIV,
 * options that start with "--" (none of them a bare "--") and a final "--version" (a TypeError).
 */
export async function probeSetpriv(
  argv: readonly string[],
  io: ProbeIo = realProbeIo,
): Promise<{ ok: true; version: string } | Refusal> {
  // The probe runs as root. Setpriv runs the command after its options, so an argv that ends in anything but
  // --version, or holds a word that is not an option, would run that command with the ids the options set.
  const last = argv.length - 1;
  if (
    argv[0] !== SETPRIV ||
    argv[last] !== "--version" ||
    !argv.slice(1, last).every((a) => a.startsWith("--") && a !== "--")
  ) {
    throw new TypeError(
      "restact: the setpriv argv is SETPRIV, options that start with --, and --version",
    );
  }
  return probeRun(argv, SETPRIV, "setpriv-options", io);
}

// ---- the helper --------------------------------------------------------------------------------------------------

export type HelperExit = { code: number | null; signal: string | null };

/** The helper once it has said hello and its ids and capability sets have been read. */
export type Helper = Readonly<{
  pid: number;
  /** The kernel's start time of the helper's process, as /proc/<pid>/stat gives it. */
  startTime: bigint;
  /**
   * Writes the slot as a line and waits for "killed <slot>"; any other reply ends the helper and is a refusal. A slot that
   * is not a whole number from 0 is a TypeError and nothing is written; whether it is below the range is the helper's check.
   */
  kill(slot: number): Promise<{ ok: true } | Refusal>;
  /** Ends the helper's input and waits for its "end" and exit 0; any other end is a SIGKILL to its group and a refusal. */
  close(): Promise<{ ok: true } | Refusal>;
  exited: Promise<HelperExit>;
}>;

export type HelperChild = Readonly<{
  pid: number;
  stdin: { write(text: string): void; end(): void };
  /** One value a line without its "\n". */
  lines: AsyncIterable<string>;
  exited: Promise<HelperExit>;
  /** Signals the child's process group. */
  kill(signal: string): void;
  /** The first line of the child's stderr read so far, at most STDERR_BYTES bytes, or undefined when there is none. */
  stderrLine?(): string | undefined;
}>;

export type HelperIo = Readonly<{
  spawn(argv: readonly string[], env: Record<string, string>): HelperChild;
  status(pid: number): Status | undefined;
  startTime(pid: number): bigint | undefined;
}>;

export type StartHelperOptions = Readonly<{
  node: string;
  root: string;
  range: { uidBase: number; slots: number };
  id: string;
  helloMs?: number;
  /** The wait for one reply, and the base of the close's bound (CLOSE_SLOT_MS more for each slot), in ms. */
  replyMs?: number;
}>;

const HELLO_MS = 10_000;
// A reply to one kill line.
const REPLY_MS = 10_000;
/**
 * The close's wait adds this much for each slot: the helper sweeps every slot with one kill, and one kill measured 5 to
 * 6 ms (#247), doubled. A close that reaches the bound ends the helper's group; the slots not yet swept keep their
 * processes until a new helper clears the range or the container ends.
 */
export const CLOSE_SLOT_MS = 10;
// The first line of the helper's stderr is kept to this many bytes.
const STDERR_BYTES = 256;
// The helper's lines are at most a few words; a reader holds this many bytes of one line and this many lines.
const LINE_BYTES = 129;
const QUEUE_LINES = 64;

const helperStart = (status: string, step: string, raw?: string): Refusal => ({
  code: "helper-start",
  values: { status, step },
  ...(raw === undefined || raw === "" ? {} : { raw }),
});

const exitStatus = (x: HelperExit): string =>
  x.signal !== null ? "signal " + x.signal : "exit " + String(x.code);

/**
 * A bounded line queue over a pipe's chunks. When more than QUEUE_LINES lines wait, `overflow` is called once, the queue
 * is emptied and ended, and later chunks are dropped, so no queued "killed N" answers a later call.
 */
export function lineQueue(overflow: () => void): {
  push(chunk: Buffer): void;
  end(): void;
  lines: AsyncIterable<string>;
} {
  const queue: string[] = [];
  let partial = "";
  let ended = false;
  let wake: (() => void) | undefined;
  const signal = (): void => {
    const w = wake;
    wake = undefined;
    w?.();
  };
  return {
    push(chunk) {
      if (ended) return;
      partial += chunk.toString("latin1");
      for (;;) {
        const at = partial.indexOf("\n");
        if (at < 0) break;
        queue.push(partial.slice(0, at).slice(0, LINE_BYTES));
        partial = partial.slice(at + 1);
      }
      // A line with no end past the bound is kept cut, so the parse refuses it; later bytes are dropped.
      if (partial.length > LINE_BYTES) partial = partial.slice(0, LINE_BYTES);
      if (queue.length > QUEUE_LINES) {
        queue.length = 0;
        partial = "";
        ended = true;
        overflow();
      }
      signal();
    },
    end() {
      if (ended) return;
      if (partial !== "") queue.push(partial);
      partial = "";
      ended = true;
      signal();
    },
    lines: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const line = queue.shift();
          if (line !== undefined) {
            yield line;
            continue;
          }
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    },
  };
}

/**
 * The helper's child over a spawned process. `kill` is the one system call, given by the caller, so a test passes a
 * counting function; there is no default.
 */
export function helperChild(
  proc: ChildProcess,
  kill: (pid: number, signal: string) => void,
): HelperChild {
  const { pid, stdin, stdout, stderr } = proc;
  if (pid === undefined || stdin === null || stdout === null || stderr === null) {
    throw new Error("restact: the helper did not start");
  }
  const group: number = pid;
  // The first line only, cut at the bound; stderr is still drained after it so the child never blocks on a full pipe.
  let errLine = "";
  let errDone = false;
  stderr.on("data", (chunk: Buffer) => {
    if (errDone) return;
    errLine += chunk.subarray(0, STDERR_BYTES + 1 - errLine.length).toString("latin1");
    const at = errLine.indexOf("\n");
    if (at >= 0) errLine = errLine.slice(0, at);
    if (at >= 0 || errLine.length >= STDERR_BYTES) {
      errLine = errLine.slice(0, STDERR_BYTES);
      errDone = true;
    }
  });
  let gone = false;
  const queue = lineQueue(() => {
    signalGroup("SIGKILL");
  });
  stdout.on("data", (chunk: Buffer) => {
    queue.push(chunk);
  });
  stdout.on("end", () => {
    queue.end();
  });
  // Only the pid spawned here and only before its exit has been seen: a pid can be reused after the reap, and 'exit' is
  // the event that says the reap has happened.
  function signalGroup(signal: string): void {
    if (gone || !Number.isInteger(group) || group <= 1) return;
    try {
      kill(-group, signal);
    } catch {
      // already gone
    }
  }
  proc.once("exit", () => {
    gone = true;
  });
  const exited = new Promise<HelperExit>((resolve) => {
    proc.once("close", (code, signal) => {
      gone = true;
      queue.end();
      resolve({ code, signal });
    });
  });
  return {
    pid,
    stdin: {
      write: (text) => {
        stdin.write(text);
      },
      end: () => {
        stdin.end();
      },
    },
    lines: queue.lines,
    exited,
    kill: signalGroup,
    stderrLine: () => (errLine === "" ? undefined : errLine),
  };
}

/** The real spawn: setpriv's argv, no shell, a group of its own, the status and start time read from /proc. */
export function realHelperIo(): HelperIo {
  return {
    spawn(argv, env) {
      const [file, ...args] = argv;
      if (file === undefined) throw new Error("restact: internal error: an empty helper argv");
      // An argv array, no shell, a group of its own; NODE_V8_COVERAGE undefined keeps Node from adding it.
      const proc = spawn(file, args, {
        cwd: "/",
        env: { ...env, NODE_V8_COVERAGE: undefined },
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      });
      // A failed spawn (ENOENT, EACCES, EAGAIN, EMFILE) emits 'error' on the next tick; with no listener that is an
      // uncaught exception in the host. The listeners come before anything that can throw.
      proc.on("error", () => {});
      for (const stream of [proc.stdin, proc.stdout, proc.stderr]) stream.on("error", () => {});
      return helperChild(proc, (pid, signal) => {
        process.kill(pid, signal);
      });
    },
    status(pid) {
      try {
        return parseStatus(readFileSync("/proc/" + pid + "/status", "utf8"));
      } catch {
        return undefined;
      }
    },
    startTime(pid) {
      try {
        return parseStat(readFileSync("/proc/" + pid + "/stat", "utf8"))?.startTime;
      } catch {
        return undefined;
      }
    },
  };
}

// The helper's program ships beside this module (src/ or dist/); it needs its own file and the pure module it imports.
const CODE = import.meta.url.endsWith(".ts") ? "src" : "dist";
const EXT = CODE === "src" ? ".ts" : ".js";

/** Setpriv's options, then Node with the child's flags and the helper's entry, then the program's words. */
function helperCommand(o: StartHelperOptions, spare: number): readonly string[] {
  const entry = join(o.root, CODE, "node", "process", "helper" + EXT);
  const pure = join(o.root, CODE, "process", "uid" + EXT);
  return [
    ...helperArgv(spare),
    o.node,
    "--permission",
    "--allow-fs-read=" + entry,
    "--allow-fs-read=" + pure,
    "--no-addons",
    "--disallow-code-generation-from-strings",
    "--openssl-config=/dev/null",
    "--max-old-space-size=32",
    entry,
    "restact-helper",
    "1",
    String(o.range.uidBase),
    String(o.range.slots),
    o.id,
  ];
}

const TIMED_OUT = Symbol("timed out");
// The value of p, or TIMED_OUT after ms; the timer is cleared either way so none outlives the call.
async function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => {
          resolve(TIMED_OUT);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts the helper as the spare uid (uidBase + slots) and returns it after hello and a read of its own ids and
 * capability sets, or a refusal with the helper ended by SIGKILL to its group. setpriv ignores a failure of its
 * ambient-capability step, so the host reads the status itself before it sends the first line. A range of more than
 * MAX_RANGE_SLOTS slots is a TypeError before anything spawns.
 */
export async function startHelper(
  o: StartHelperOptions,
  io: HelperIo = realHelperIo(),
): Promise<Helper | Refusal> {
  const { slots } = o.range;
  if (!Number.isSafeInteger(slots) || slots < 1 || slots > MAX_RANGE_SLOTS) {
    throw new TypeError("restact: slots is a whole number from 1 to " + MAX_RANGE_SLOTS);
  }
  const spare = o.range.uidBase + slots;
  const replyMs = o.replyMs ?? REPLY_MS;
  const argv = helperCommand(o, spare);
  let child: HelperChild;
  try {
    child = io.spawn(argv, {});
  } catch {
    return helperStart("not started", "spawn");
  }
  const it = child.lines[Symbol.asyncIterator]();
  const next = async (ms: number): Promise<string | undefined | typeof TIMED_OUT> => {
    // A child that exits ends its line stream, so a wait for a line ends with the exit and needs no race against it.
    const r = await within(it.next(), ms);
    return r === TIMED_OUT ? r : r.done === true ? undefined : (r.value as string);
  };
  const ended = async (r: Refusal): Promise<Refusal> => {
    child.kill("SIGKILL");
    await within(child.exited, 1000);
    return r;
  };
  const exitedWith = async (step: string): Promise<Refusal> => {
    const x = await within(child.exited, 1000);
    return ended(
      helperStart(x === TIMED_OUT ? "no exit" : exitStatus(x), step, child.stderrLine?.()),
    );
  };

  const first = await next(o.helloMs ?? HELLO_MS);
  if (first === TIMED_OUT) return ended(helperStart("timeout", "hello", child.stderrLine?.()));
  if (first === undefined) return exitedWith("hello");
  const said = parseHelperLine(first);
  // The helper's own reason (a refuse says why) is the status; any other first line is not a hello.
  if (said?.k === "refuse") {
    return ended(helperStart("refuse " + said.why, "hello", child.stderrLine?.()));
  }
  if (said?.k !== "hello") return ended(helperStart("not hello", "hello", child.stderrLine?.()));

  // The start time is read on both sides of the status: a pid that was reused between the two reads is not the helper
  // whose ids were judged, and no kill line goes to it.
  const startTime = io.startTime(child.pid);
  if (startTime === undefined) return ended(helperStart("unreadable", "start-time"));
  const status = io.status(child.pid);
  if (status === undefined) return ended(helperStart("unreadable", "status"));
  const bad = judgeIdState(status, { id: spare, caps: HELPER_CAPS, ppid: process.pid }, "helper");
  if (bad !== undefined) return ended(bad);
  const again = io.startTime(child.pid);
  if (again === undefined) return ended(helperStart("unreadable", "start-time"));
  if (again !== startTime) return ended(helperStart("changed", "start-time"));

  // Replies come in the order the lines went out, so calls are served one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  let broken: Refusal | undefined;
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const run = queue.then(f, f);
    queue = run.catch(() => {});
    return run;
  };
  // Any fault but a refuse line is an immediate SIGKILL to the group.
  const fail = async (r: Refusal): Promise<Refusal> => {
    broken ??= r;
    return ended(r);
  };
  // A refuse line is followed by the helper's own exit 2; a signal sent first would replace that exit with SIGKILL, so
  // the group is signalled only when no exit comes within a second. Broken is set first, so no later call writes.
  const refused = async (r: Refusal): Promise<Refusal> => {
    broken ??= r;
    const x = await within(child.exited, 1000);
    return x === TIMED_OUT ? ended(r) : r;
  };
  let closing: Promise<{ ok: true } | Refusal> | undefined;
  let closed = false;
  const closeMs = replyMs + slots * CLOSE_SLOT_MS;

  return {
    pid: child.pid,
    startTime,
    exited: child.exited,
    kill: async (slot) => {
      // A line is one decimal and its "\n": a string, a fraction or a sign would write another line or none.
      if (!Number.isSafeInteger(slot) || slot < 0) {
        throw new TypeError("restact: the slot is a whole number from 0");
      }
      return serial(async () => {
        if (broken !== undefined || closed) return helperStart("ended", "kill");
        child.stdin.write(String(slot) + "\n");
        const reply = await next(replyMs);
        if (reply === TIMED_OUT) return fail(helperStart("timeout", "kill"));
        if (reply === undefined) {
          const x = await within(child.exited, 1000);
          return fail(helperStart(x === TIMED_OUT ? "no exit" : exitStatus(x), "kill"));
        }
        const line = parseHelperLine(reply);
        if (line?.k === "killed" && line.slot === slot) return { ok: true } as const;
        if (line?.k === "refuse") return refused(helperStart("refuse " + line.why, "kill"));
        return fail(helperStart("bad reply", "kill"));
      });
    },
    close: () => {
      closing ??= serial(async (): Promise<{ ok: true } | Refusal> => {
        if (broken !== undefined) return broken;
        child.stdin.end();
        // One bound for the end line and the exit together.
        const until = Date.now() + closeMs;
        const reply = await next(closeMs);
        const line = typeof reply === "string" ? parseHelperLine(reply) : undefined;
        // A refuse line is followed by the helper's own exit 2: its reason is kept, as at a kill.
        if (line?.k === "refuse") return refused(helperStart("refuse " + line.why, "close"));
        const x =
          line?.k === "end"
            ? await within(child.exited, Math.max(0, until - Date.now()))
            : TIMED_OUT;
        if (x !== TIMED_OUT && x.code === 0 && x.signal === null) {
          closed = true;
          return { ok: true } as const;
        }
        const status =
          line?.k === "end"
            ? x === TIMED_OUT
              ? "no exit"
              : exitStatus(x)
            : reply === TIMED_OUT
              ? "timeout"
              : reply === undefined
                ? "no end"
                : "bad reply";
        return fail(helperStart(status, "close"));
      });
      return closing;
    },
  };
}

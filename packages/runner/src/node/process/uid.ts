// The host side of the uid preset (ADR 0024 sections 7 and 8, slice 6c): the account, id-map, mount and tmp readings the
// pure judges take, the setpriv binary's kind and the option probe. Node-only, so it lives under src/node/ (ADR 0001).
import { spawn } from "node:child_process";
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
  /** Writes the slot as a line and waits for "killed <slot>"; any other reply ends the helper and is a refusal. */
  kill(slot: number): Promise<{ ok: true } | Refusal>;
  /** Ends the helper's input, waits for its "end" and exit 0; any other end is a SIGKILL to its group. */
  close(): Promise<void>;
  exited: Promise<HelperExit>;
  /** JSON.stringify(helper) works in a log line: the start time is written as a decimal string. */
  toJSON(): { pid: number; startTime: string };
}>;

export type HelperChild = Readonly<{
  pid: number;
  stdin: { write(text: string): void; end(): void };
  /** One value a line without its "\n". */
  lines: AsyncIterable<string>;
  exited: Promise<HelperExit>;
  /** Signals the child's process group. */
  kill(signal: string): void;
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
}>;

const HELLO_MS = 10_000;
// Close waits this long for "end" and the exit; the helper kills at most a few slots, each in a few milliseconds.
const CLOSE_MS = 10_000;
// The helper's lines are at most a few words; a reader holds this many bytes of one line and this many lines.
const LINE_BYTES = 129;
const QUEUE_LINES = 64;

const helperStart = (status: string, step: string): Refusal => ({
  code: "helper-start",
  values: { status, step },
});

const exitStatus = (x: HelperExit): string =>
  x.signal !== null ? "signal " + x.signal : "exit " + String(x.code);

/** A bounded line queue over a pipe's chunks; `overflow` is called once when more than QUEUE_LINES lines wait. */
function lineQueue(overflow: () => void): {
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
        queue.length = QUEUE_LINES;
        overflow();
      }
      signal();
    },
    end() {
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

function realHelperIo(): HelperIo {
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
      const { pid, stdin, stdout, stderr } = proc;
      if (pid === undefined || stdin === null || stdout === null || stderr === null) {
        throw new Error("restact: the helper did not start");
      }
      for (const stream of [stdin, stdout, stderr]) stream.on("error", () => {});
      proc.on("error", () => {});
      stderr.resume();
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
      // Only the pid spawned here and only before its exit has been seen: a pid can be reused after the reap.
      function signalGroup(signal: string): void {
        if (gone || !Number.isInteger(pid) || (pid as number) <= 1) return;
        try {
          process.kill(-(pid as number), signal);
        } catch {
          // already gone
        }
      }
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
      };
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
 * ambient-capability step, so the host reads the status itself before it sends the first line.
 */
export async function startHelper(
  o: StartHelperOptions,
  io: HelperIo = realHelperIo(),
): Promise<Helper | Refusal> {
  const spare = o.range.uidBase + o.range.slots;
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
    return ended(helperStart(x === TIMED_OUT ? "no exit" : exitStatus(x), step));
  };

  const first = await next(o.helloMs ?? HELLO_MS);
  if (first === TIMED_OUT) return ended(helperStart("timeout", "hello"));
  if (first === undefined) return exitedWith("hello");
  if (parseHelperLine(first)?.k !== "hello") return ended(helperStart("not hello", "hello"));

  const status = io.status(child.pid);
  if (status === undefined) return ended(helperStart("unreadable", "status"));
  const bad = judgeIdState(status, { id: spare, caps: HELPER_CAPS, ppid: process.pid }, "helper");
  if (bad !== undefined) return ended(bad);
  const startTime = io.startTime(child.pid);
  if (startTime === undefined) return ended(helperStart("unreadable", "start-time"));

  // Replies come in the order the lines went out, so calls are served one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  let broken: Refusal | undefined;
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const run = queue.then(f, f);
    queue = run.catch(() => {});
    return run;
  };
  const fail = async (r: Refusal): Promise<Refusal> => {
    broken ??= r;
    return ended(r);
  };
  let closing: Promise<void> | undefined;

  return {
    pid: child.pid,
    startTime,
    exited: child.exited,
    toJSON: () => ({ pid: child.pid, startTime: String(startTime) }),
    kill: (slot) =>
      serial(async () => {
        if (broken !== undefined) return helperStart("ended", "kill");
        child.stdin.write(String(slot) + "\n");
        const reply = await next(CLOSE_MS);
        if (reply === TIMED_OUT) return fail(helperStart("timeout", "kill"));
        if (reply === undefined) {
          const x = await within(child.exited, 1000);
          return fail(helperStart(x === TIMED_OUT ? "no exit" : exitStatus(x), "kill"));
        }
        const line = parseHelperLine(reply);
        if (line?.k === "killed" && line.slot === slot) return { ok: true } as const;
        return fail(helperStart(line?.k === "refuse" ? "refuse " + line.why : "bad reply", "kill"));
      }),
    close: () => {
      closing ??= serial(async () => {
        if (broken === undefined) {
          child.stdin.end();
          const reply = await next(CLOSE_MS);
          const line = typeof reply === "string" ? parseHelperLine(reply) : undefined;
          const x = line?.k === "end" ? await within(child.exited, CLOSE_MS) : TIMED_OUT;
          if (x === TIMED_OUT || x.code !== 0) child.kill("SIGKILL");
        }
        await child.exited;
      });
      return closing;
    },
  };
}

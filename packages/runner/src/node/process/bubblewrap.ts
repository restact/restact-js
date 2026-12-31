// The host side of the bubblewrap preset (ADR 0024 sections 7 and 8, slice 6b): the system layout, the user-namespace
// sysctls, the launcher binary's kind and the option probe. Node-only, so it lives under src/node/ (ADR 0001).
import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, readlinkSync, statSync } from "node:fs";
import type { HostUserns } from "../../process/bubblewrap.ts";
import { BWRAP, probeArgv, type SystemLayout } from "../../process/bubblewrap.ts";
import type { Reading } from "../../process/preconditions.ts";
import { END_EXIT_GRACE_MS, END_WAIT_MS, judgeEnd, planEnd } from "../../process/proof.ts";
import type { Refusal } from "../../process/refusals.ts";
import { childEnv, ownMembers } from "../childEnv.ts";
import { goneBy, readStatFile, statEntry, withinOrUndefined } from "./end.ts";
import { read, realIo, type StaticIo } from "./readings.ts";
import type { Spawned } from "./spawn.ts";

const errnoOf = (e: unknown): string => {
  const c = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof c === "string" && c.length > 0 ? c : "no-errno";
};

// ---- the system layout --------------------------------------------------------------------------------------------

export type LayoutIo = Readonly<{
  lstat(path: string): { isDirectory(): boolean; isSymbolicLink(): boolean };
  readlink(path: string): string;
}>;

const LAYOUT_PATHS = ["/usr/bin", "/usr/lib", "/usr/lib64", "/bin", "/lib", "/lib64"] as const;
const REAL_LAYOUT_IO: LayoutIo = { lstat: lstatSync, readlink: (p) => readlinkSync(p, "utf8") };

/**
 * The six system paths as lstat and readlink read them, each once. A link is never followed: its target text is what
 * the argv remakes. A read that cannot say what a path is gives "other", which the layout judgement refuses.
 */
export function readSystemLayout(io: LayoutIo = REAL_LAYOUT_IO): SystemLayout {
  return LAYOUT_PATHS.map((path) => {
    let st: ReturnType<LayoutIo["lstat"]>;
    try {
      st = io.lstat(path);
    } catch (e) {
      return { path, kind: errnoOf(e) === "ENOENT" ? ("absent" as const) : ("other" as const) };
    }
    if (st.isSymbolicLink()) {
      try {
        return { path, kind: { link: io.readlink(path) } };
      } catch {
        return { path, kind: "other" as const };
      }
    }
    return { path, kind: st.isDirectory() ? ("dir" as const) : ("other" as const) };
  });
}

// ---- the user-namespace readings ----------------------------------------------------------------------------------

const APPARMOR = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const MAX_USERNS = "/proc/sys/user/max_user_namespaces";
const OS_RELEASE = "/etc/os-release";
const USR_OS_RELEASE = "/usr/lib/os-release";

// A count the kernel writes: digits and a newline. 15 digits stay inside a safe integer.
const count = (s: string): number | undefined =>
  /^\d{1,15}\n?$/.test(s) ? Number(s.trim()) : undefined;

// A value as os-release(5) writes it: bare, or inside one pair of matching quotes. An unclosed quote is no value.
function osValue(raw: string): string | undefined {
  const q = raw[0];
  if (q !== '"' && q !== "'") return raw;
  return raw.length >= 2 && raw.endsWith(q) ? raw.slice(1, -1) : undefined;
}

// The release is "ubuntu 24.04" only for ID=ubuntu and VERSION_ID=24.04; the last assignment of a key wins.
function isUbuntu2404(text: string): boolean {
  const last = new Map<string, string | undefined>();
  for (const line of text.split("\n")) {
    const m = /^(ID|VERSION_ID)=(.*)$/.exec(line);
    if (m !== null) last.set(m[1] as string, osValue(m[2] as string));
  }
  return last.get("ID") === "ubuntu" && last.get("VERSION_ID") === "24.04";
}

/**
 * The two sysctls and the release, each read once. A sysctl that cannot be read says so ("unreadable"); the classifier
 * counts it as a restriction. /usr/lib/os-release is read only when /etc/os-release is absent.
 */
export function readHostUserns(io: StaticIo = realIo()): HostUserns {
  const a = read(io, APPARMOR, count);
  const m = read(io, MAX_USERNS, count);
  let o = read(io, OS_RELEASE, (s): string => s);
  if (o.k === "absent") o = read(io, USR_OS_RELEASE, (s): string => s);
  return {
    apparmorRestrict:
      a.k === "absent" ? "absent" : a.k === "ok" ? (a.v === 0 ? 0 : 1) : "unreadable",
    maxUserNamespaces: m.k === "absent" ? "absent" : m.k === "ok" ? m.v : "unreadable",
    release: o.k === "ok" && isUbuntu2404(o.v) ? "ubuntu 24.04" : "other",
  };
}

// ---- the launcher binary --------------------------------------------------------------------------------------------

export type BinaryKind = "executable" | "not-regular" | "not-executable";
// The set-uid reading carries the mode the refusal prints.
export type SetUidReading = Readonly<{ k: "ok"; v: "set-uid"; mode: number }>;

// node:fs constants has no name for the set-uid bit.
const S_ISUID = 0o4000;

export type BinaryIo = Readonly<{
  path: string;
  stat(path: string): { isFile(): boolean; mode: number };
  access(path: string, mode: number): void;
}>;
const REAL_BINARY_IO: BinaryIo = { path: BWRAP, stat: statSync, access: accessSync };

/** The kind of a launcher file: stat follows a link, and the execute bit is asked of the kernel for this uid. */
export function readBinaryKind<T = never>(
  io: BinaryIo,
  // Judges the mode of the same stat, before the execute bit.
  byMode?: (mode: number) => T | undefined,
): Reading<BinaryKind> | T {
  const path = io.path;
  try {
    const st = io.stat(path);
    if (!st.isFile()) return { k: "ok", v: "not-regular" };
    const judged = byMode?.(st.mode);
    if (judged !== undefined) return judged;
  } catch (e) {
    const errno = errnoOf(e);
    return errno === "ENOENT" ? { k: "absent" } : { k: "unreadable", path, errno };
  }
  try {
    io.access(path, constants.X_OK);
    return { k: "ok", v: "executable" };
  } catch (e) {
    const errno = errnoOf(e);
    return errno === "EACCES" || errno === "EPERM"
      ? { k: "ok", v: "not-executable" }
      : { k: "unreadable", path, errno };
  }
}

/** The kind of /usr/bin/bwrap. A set-uid file reads "set-uid", so the preset never runs it (issue 502). */
export function readBwrapBinary(
  io: BinaryIo = REAL_BINARY_IO,
): Reading<BinaryKind> | SetUidReading {
  return readBinaryKind(io, (mode): SetUidReading | undefined =>
    (mode & S_ISUID) === 0 ? undefined : { k: "ok", v: "set-uid", mode: mode & 0o7777 },
  );
}

// ---- the option probe -----------------------------------------------------------------------------------------------

export type ProbeRun = Readonly<{
  status: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}>;
export type ProbeIo = Readonly<{
  run(
    argv: readonly string[],
    limits: Readonly<{ env: Record<string, string>; timeoutMs: number; maxBytes: number }>,
  ): Promise<ProbeRun>;
}>;

const PROBE_TIMEOUT_MS = 5000;
const PROBE_MAX_BYTES = 4096;
const VERSION_MAX = 64;

export type SpawnFn = typeof spawn;

const KILL_GRACE_MS = 1000;
// 'exit' can come before the output is read when another child ends at the same moment; a grandchild that holds a pipe
// cannot hold the run past this.
const DRAIN_MS = 200;

/**
 * The probe's io over a spawn function. One short run: no shell, stdin /dev/null, the given environment, output kept to
 * maxBytes a stream, killed at the timeout, and settled on 'close' or a short drain after 'exit'. The 'error' listener
 * is attached before any stream is touched: under descriptor exhaustion spawn returns a child with null streams and
 * queues an 'error', which an unlistened event would turn into the host's crash.
 */
export function makeProbeIo(
  spawnFn: SpawnFn,
  opts: Readonly<{ killGraceMs?: number }> = {},
): ProbeIo {
  const graceMs = opts.killGraceMs ?? KILL_GRACE_MS;
  return {
    run(argv, limits) {
      return new Promise<ProbeRun>((resolve, reject) => {
        const file = argv[0];
        if (file === undefined || !file.startsWith("/")) {
          reject(new TypeError("restact: the probe's program is an absolute path"));
          return;
        }
        const child = spawnFn(file, argv.slice(1), {
          // glibc takes a module named by a relative path from the working directory.
          cwd: "/",
          env: childEnv(limits.env),
          stdio: ["ignore", "pipe", "pipe"],
          shell: false,
        });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        let timedOut = false;
        let done = false;
        let exit: { status: number | null; signal: string | null } | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        const stop = (): void => {
          done = true;
          clearTimeout(timer);
          clearTimeout(graceTimer);
          clearTimeout(drainTimer);
          child.stdout?.destroy();
          child.stderr?.destroy();
        };
        child.on("error", (e) => {
          // A kill refused with EPERM errors while the child runs; the grace timer settles that run as timed out.
          if (done || timedOut) return;
          stop();
          reject(e);
        });
        // Node leaves both streams undefined when the spawn got no descriptors; the queued 'error' settles the run.
        if (!child.stdout || !child.stderr) return;
        // An unlistened stream 'error' would be the host's crash. The output is lost, so the run fails; a child still
        // running is killed and no longer waited for.
        const broken = (e: Error): void => {
          // After the deadline's kill, 'exit' or the grace settles the run as timed out.
          if (done || timedOut) return;
          stop();
          child.kill("SIGKILL");
          child.unref();
          reject(e);
        };
        child.stdout.on("error", broken);
        child.stderr.on("error", broken);
        const keep = (into: Buffer[]) => {
          let n = 0;
          return (c: Buffer) => {
            // The rest is read and dropped so the child never blocks on a full pipe.
            if (n < limits.maxBytes) {
              const piece = c.subarray(0, limits.maxBytes - n);
              into.push(piece);
              n += piece.length;
            }
          };
        };
        child.stdout.on("data", keep(out));
        child.stderr.on("data", keep(err));
        const finish = (): void => {
          if (done) return;
          stop();
          resolve({
            status: exit?.status ?? null,
            signal: exit?.signal ?? null,
            timedOut,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8"),
          });
        };
        const expire = (): void => {
          if (done || exit !== undefined) return;
          timedOut = true;
          child.kill("SIGKILL");
          // A child that does not exit after the kill must not hold this run, or the host's exit, open.
          graceTimer = setTimeout(() => {
            child.unref();
            finish();
          }, graceMs);
        };
        // The immediate runs after the loop's next poll, so an 'exit' that is pending when a held loop wakes is seen
        // before the kill.
        timer = setTimeout(() => setImmediate(expire), limits.timeoutMs);
        // The process is reaped at 'exit', so the deadline no longer applies; the pipes get until 'close' or the drain.
        // The kill grace keeps running, as the outer bound.
        child.on("exit", (status, signal) => {
          exit = { status, signal };
          clearTimeout(timer);
          if (done) return;
          // The immediate runs after the loop's next read of the pipes, so output that is ready when a held loop wakes
          // is kept.
          drainTimer = setTimeout(() => setImmediate(finish), DRAIN_MS);
          child.once("close", finish);
        });
      });
    },
  };
}

/** The default io, exported for tests; not part of the package entry. */
export const realProbeIo: ProbeIo = makeProbeIo(spawn);

// The first line of the program's output with control characters dropped, so its text cannot add a line to a message.
function oneLine(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the class is every C0 control character and DEL
  const line = (text.split("\n")[0] ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  return line.slice(0, VERSION_MAX);
}

async function runOnce(
  io: ProbeIo,
  argv: readonly string[],
): Promise<ProbeRun | { threw: string }> {
  // No prototype on either shape: probeRun tells them apart by which members are there.
  try {
    return ownMembers(
      await io.run(argv, { env: {}, timeoutMs: PROBE_TIMEOUT_MS, maxBytes: PROBE_MAX_BYTES }),
    );
  } catch (e) {
    return ownMembers({ threw: errnoOf(e) });
  }
}

/**
 * Runs the prefix with its closing "--" swapped for "--version": bubblewrap parses every option and starts no command.
 * Exit 0 gives the version. Any other end is bwrap-options with the host's own reading of the end, and the version from
 * "--version" alone. Never rejects, except for a prefix that is not one (a TypeError).
 */
export async function probeBubblewrap(
  prefix: readonly string[],
  io: ProbeIo = realProbeIo,
): Promise<{ ok: true; version: string } | Refusal> {
  const argv = probeArgv(prefix);
  // A relative program would resolve against the host's working directory; it is a caller's bug, not a probe result.
  if (!(prefix[0] ?? "").startsWith("/")) {
    throw new TypeError("restact: the bubblewrap prefix starts with an absolute path");
  }
  return probeRun(argv, prefix[0] as string, "bwrap-options", io);
}

/**
 * Runs argv once; exit 0 gives the version, any other end is the refusal `code` with the host's own reading of the end
 * and the version from "<program> --version" alone. Shared by the bubblewrap and setpriv probes.
 */
export async function probeRun(
  argv: readonly string[],
  program: string,
  code: "bwrap-options" | "setpriv-options",
  io: ProbeIo,
): Promise<{ ok: true; version: string } | Refusal> {
  const r = await runOnce(io, argv);
  if ("stdout" in r && !r.timedOut && r.signal === null && r.status === 0) {
    return { ok: true, version: oneLine(r.stdout) || "unknown" };
  }
  let status: string;
  if ("threw" in r) status = "spawn failed " + r.threw;
  else if (r.timedOut) status = "timed out";
  else if (r.signal !== null) status = "signal " + r.signal.replace(/[^A-Z0-9]/g, "");
  else status = "exit " + String(r.status);
  const v = await runOnce(io, [program, "--version"]);
  const version = "stdout" in v && v.status === 0 && !v.timedOut ? oneLine(v.stdout) : "";
  return {
    code,
    values: { status, version: version === "" ? "unknown" : version },
  };
}

// ---- the end, init first -------------------------------------------------------------------------------------------

type Found = Readonly<{ pid: number; startTime: bigint }>;

// readStat reads /proc/<pid>/stat and kill signals the init; each defaults to the host's own. now is the clock fallbackAtMs
// is given on (default: the wall clock); the waits run on real timers and never read it.
export type EndIo = Readonly<{
  readStat?: (pid: number) => string;
  kill?: (pid: number, signal: "SIGKILL") => void;
  now?: () => number;
}>;

/**
 * Ends a bubblewrap sandbox by its init: SIGKILL to the init, whose death takes the pid namespace (Node included)
 * with it and the outer after it. Then the outer's exit, the init gone and Node gone are each needed within
 * END_WAIT_MS, by start time; past it the group is killed at END_WAIT_MS (ruling 7 of ADR 0024) and the end fails
 * proof-end, with fallback true when that kill sent a signal. An outer that exited or was reaped first gets no signal
 * at all: a pid read earlier may belong to someone else now. fallbackAtMs is the time of that group kill, present
 * only when it sent a signal.
 */
export async function endBubblewrap(
  c: Readonly<{ spawned: Spawned }>,
  f: Readonly<{ node: Found; init: Found }>,
  io: EndIo = {},
): Promise<{ refusal?: Refusal; ms: number; fallback: boolean; fallbackAtMs?: number }> {
  const read = io.readStat ?? readStatFile;
  // The start time is read and the SIGKILL sent with no await between them. The outer can still reap the init in that
  // gap; a pid reused there is the residual ADR 0024 section 8 names. The outer's exit promise settles up to 200 ms
  // after its 'exit', so liveness is read from the reaped flag and the outer's own state, never from that promise.
  const outer = statEntry(c.spawned.pid, read);
  const outerAlive =
    !c.spawned.reaped() &&
    outer.entry !== undefined &&
    outer.state !== undefined &&
    outer.state !== "Z";
  const init = statEntry(f.init.pid, read).entry;
  const plan = planEnd({
    outerExited: !outerAlive,
    initStart: f.init.startTime,
    ...(init?.startTime === undefined ? {} : { initStartNow: init.startTime }),
  });
  const sent = plan === "kill-init";
  if (sent) {
    try {
      (io.kill ?? process.kill.bind(process))(f.init.pid, "SIGKILL");
    } catch {
      // Gone since the read; the waits below prove it.
    }
  }
  const killedAtMs = Date.now();
  const deadline = killedAtMs + END_WAIT_MS;
  const exitSeen = c.spawned.exited.then((x) => x.atMs);
  const [exitedByDeadline, goneAtMs, initGoneAtMs] = await Promise.all([
    withinOrUndefined(exitSeen, deadline - Date.now()),
    goneBy(f.node, deadline, read),
    goneBy(f.init, deadline, read),
  ]);
  // Anything not seen by END_WAIT_MS gets the group kill now; the grace below only waits longer for the exit's report.
  const late =
    exitedByDeadline === undefined || goneAtMs === undefined || initGoneAtMs === undefined;
  const fallbackAtMs = (io.now ?? Date.now)();
  const fallback = late ? c.spawned.killGroup() : false;
  const exitedAtMs = exitedByDeadline ?? (await withinOrUndefined(exitSeen, END_EXIT_GRACE_MS));
  const refusal = judgeEnd({
    killedAtMs,
    ...(exitedAtMs === undefined ? {} : { exitedAtMs }),
    ...(goneAtMs === undefined ? {} : { goneAtMs }),
    pid: f.node.pid,
    initPid: f.init.pid,
    ...(initGoneAtMs === undefined ? {} : { initGoneAtMs }),
    sent,
  });
  const taken = [exitedAtMs, goneAtMs, initGoneAtMs].map((t) =>
    t === undefined ? END_WAIT_MS : Math.max(0, t - killedAtMs),
  );
  const ms = Math.max(0, ...taken);
  return refusal === undefined
    ? { ms, fallback: false }
    : { refusal, ms, fallback, ...(fallback ? { fallbackAtMs } : {}) };
}

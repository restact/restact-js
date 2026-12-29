// The spawn of one child (ADR 0024 sections 2, 3 and 8, slice 6a): the limit shell with the child entry as its command,
// started with no shell of the host's, an empty environment (an operator's launcher gets the one it names), "/" as its directory and a process group of its own, and
// the start window that turns what the host sees of it into one outcome. Everything a child writes is hostile data.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import type { Readable } from "node:stream";
import {
  type BwrapStatus,
  insidePath,
  parseStatusStream,
  STATUS_FD,
} from "../../process/bubblewrap.ts";
import { createProofChannel, type FromCanary, type ProofChannel } from "../../process/channel.ts";
import { EXTRA_FD } from "../../process/proof.ts";
import {
  childArgv,
  type FloorSkip,
  type Precompile,
  type ShellInput,
  shellArgs,
  spawnArgv,
} from "../../process/shell.ts";
import { STDERR_HEAD_BYTES, type StartOutcome } from "../../process/start.ts";
import { childEnv } from "../childEnv.ts";
import type { HostFacts } from "./host.ts";
import type { Launcher, UidPreset } from "./launchers.ts";

export type SpawnSpec = Readonly<{
  launcher: Launcher;
  host: HostFacts;
  mode: "test" | "floor" | "skip";
  floorSkips?: readonly FloorSkip[]; // floor mode only: the host's reading for this child
  extraReachTargets?: readonly string[]; // test mode only: directories the child must not be able to search
  dataBytes: number | "unlimited";
  taskLimit?: number;
  helperPid?: number;
  slot?: number; // the slot's index from 0, required under the uid preset; the caller gives a slot whose processes have all ended
  extraDescriptor: boolean; // section 6 step 4: canaries only
  precompile?: Precompile; // what the child compiles before its hello; absent is none
}>;

export type Exit = { code: number | null; signal: string | null; atMs: number };
export type Spawned = Readonly<{
  id: string; // the random id
  pid: number; // the spawned process's pid
  argv: readonly string[]; // childArgv's output: what the host's /proc must show
  write(bytes: Uint8Array): void;
  unsentBytes(): number; // bytes whose write Node has not reported as finished; 0 once stdin is destroyed
  closeStdin(): void;
  onStdout(fn: (chunk: Uint8Array) => void): void; // chunks as they arrive, never joined
  stderrHead(): string; // the first 4,096 bytes, raw
  onStderr(fn: (chunk: Uint8Array) => void): void; // every chunk, as it arrives, kept in the head or not
  // Destroys stdin, stdout, stderr and a preset's status stream: a descendant that holds the pipes after the exit cannot
  // keep the host reading them, and a lost child leaves no descriptor open here. The exit path takes the exit and the
  // stderr head first; the loss path calls it without. Idempotent.
  release(): void;
  stderrBytes(): number; // every stderr byte seen, kept or not
  exited: Promise<Exit>;
  // SIGKILL to the process group; true only when a signal was sent (false once the host has seen the outer exit).
  killGroup(): boolean;
  reaped(): boolean; // true once the host has seen the outer's 'exit'
  // A preset launcher's status stream (descriptor 4); with no preset it is empty, so { k: "ok" }.
  status(): Promise<BwrapStatus>; // once the outer has exited and the stream is read
  statusNow(): BwrapStatus; // the parse of what has been read so far
}>;

// The time and the timers the spawn module uses, so the start window is testable without a real wait.
export type Clock = Readonly<{
  now(): number;
  setTimer(ms: number, fn: () => void): () => void; // returns the cancel function
}>;
const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  setTimer(ms, fn) {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

export const HELLO_MS = 10_000;
// After the exit, how long the host waits for the pipes to close so the last stderr bytes arrive; a descendant that
// keeps a pipe open cannot hold the caller.
const DRAIN_MS = 200;
// What the outer writes is a few small objects; the host keeps this many bytes of the stream and counts the rest.
const STATUS_MAX_BYTES = 4096;

let limitShell: string | undefined;
// The script ships beside this module (dist/ or src/) and travels as one argument; it is never run as a file.
function limitShellText(): string {
  limitShell ??= readFileSync(new URL("./limit.sh", import.meta.url), "utf8");
  return limitShell;
}

const noop = (): void => {};

// A host path under the package root, as the child names it: the same path under the launcher's root for bubblewrap and
// an operator's launcher.
function childPath(s: SpawnSpec, hostPath: string): string {
  const k = s.launcher.preset?.k;
  return k === "bubblewrap" || k === "operator"
    ? insidePath(hostPath, s.host.root, s.launcher.root)
    : hostPath;
}

// The argv before the limit shell. The uid preset's id comes from the slot, checked here: the spare, uidBase + slots, is
// the helper's, and a spawn of the wrong slot must start nothing. An unknown kind never falls back to no wrapper.
function wrapperPrefix(s: SpawnSpec, id: string): readonly string[] {
  const p = s.launcher.preset;
  if (p === undefined || p.k === "bubblewrap") return s.launcher.prefix;
  // env -i empties what the operator's wrapper or its image exports before the limit shell reads any of it.
  if (p.k === "operator") {
    return [...s.launcher.prefix.map((w) => w.replaceAll("{id}", id)), "/usr/bin/env", "-i"];
  }
  if (p.k !== "uid") throw new Error("restact: internal error: an unknown launcher preset");
  return uidPrefix(p, s.slot);
}

// The id setpriv is given for a slot and the id the limit shell expects are this one value.
function slotIdOf(p: UidPreset, slot: number | undefined): number {
  if (slot === undefined || !Number.isInteger(slot) || slot < 0 || slot >= p.range.slots) {
    throw new Error(
      "restact: internal error: the slot " +
        String(slot) +
        " is not below " +
        String(p.range.slots),
    );
  }
  return p.range.uidBase + slot;
}

export function uidPrefix(p: UidPreset, slot: number | undefined): readonly string[] {
  return p.slotPrefix(slotIdOf(p, slot));
}

// Own members only: a value on Object.prototype never adds a skip, a slot or a limit.
const ownSpec = (s: SpawnSpec): SpawnSpec => Object.assign(Object.create(null) as SpawnSpec, s);

// What the limit shell is told for a spawn; the proof gives the same input to classifyStart for a refused start.
export function shellInputOf(spec: SpawnSpec): ShellInput {
  const s = ownSpec(spec);
  // No prototype either: its readers ask for optional members.
  return Object.assign(Object.create(null) as ShellInput, {
    mode: s.mode,
    ...(s.floorSkips === undefined ? {} : { floorSkips: s.floorSkips }),
    dataBytes: s.dataBytes,
    ...(s.taskLimit === undefined ? {} : { taskLimit: s.taskLimit }),
    hostPid: s.host.pid,
    hostPidNamespace: s.host.pidNamespace,
    ...(s.helperPid === undefined ? {} : { helperPid: s.helperPid }),
    ...(s.launcher.preset?.k === "uid" ? { slotId: slotIdOf(s.launcher.preset, s.slot) } : {}),
    node: s.launcher.node,
    root: s.launcher.root,
    packageFiles: s.host.packageFiles.map((f) => childPath(s, f)),
    ...(s.extraReachTargets === undefined ? {} : { extraReachTargets: s.extraReachTargets }),
  });
}

// An undefined NODE_V8_COVERAGE keeps Node from adding the variable itself; an operator's env may name it.
function spawnEnv(s: SpawnSpec): NodeJS.ProcessEnv {
  return childEnv(
    { NODE_V8_COVERAGE: undefined },
    s.launcher.preset?.k === "operator" ? s.launcher.preset.env : {},
  );
}

export function spawnChild(spec: SpawnSpec, clock: Clock = REAL_CLOCK): Spawned {
  const s = ownSpec(spec);
  const id = randomBytes(16).toString("hex");
  const prefix = wrapperPrefix(s, id);
  const child = childArgv({
    node: s.launcher.node,
    root: s.launcher.root,
    entry: childPath(s, s.host.entry),
    id,
    ...(s.precompile === undefined ? {} : { precompile: s.precompile }),
  });
  const input = shellInputOf(s);
  const argv = spawnArgv(prefix, limitShellText(), shellArgs(input), child);
  const [file, ...args] = argv;
  if (file === undefined) throw new Error("restact: internal error: an empty spawn argv");

  const preset = s.launcher.preset?.k === "bubblewrap";
  // The proof's extra descriptor is read-only on /dev/null; the host's copy closes once the child has its own.
  const extra = s.extraDescriptor ? openSync("/dev/null", "r") : undefined;
  // A preset's status stream is descriptor 4. "ignore" above 2 leaves a number closed. The limit shell lists every
  // descriptor it inherits and the child closes them before its first byte.
  const stdio: (number | "pipe" | "ignore")[] = ["pipe", "pipe", "pipe"];
  if (preset) stdio.push("ignore", "pipe");
  if (extra !== undefined) {
    // No holes: Node skips them, and the descriptor would land on a lower number.
    while (stdio.length < EXTRA_FD) stdio.push("ignore");
    stdio.push(extra);
  }
  let proc: ReturnType<typeof spawn>;
  try {
    // An argv array and no shell: no value is ever interpolated into a command line.
    proc = spawn(file, args, {
      cwd: "/",
      env: spawnEnv(s),
      detached: true,
      stdio,
      shell: false,
    });
  } finally {
    if (extra !== undefined) closeSync(extra);
  }
  proc.on("error", noop);
  const pid = proc.pid;
  const stdin = proc.stdin;
  const stdout = proc.stdout;
  const stderr = proc.stderr;
  if (pid === undefined || stdin === null || stdout === null || stderr === null) {
    throw new Error("restact: the child process did not start");
  }
  for (const stream of [stdin, stdout, stderr]) stream.on("error", noop);

  // The status stream is read as it arrives and never blocks the host or the outer: bytes past the bound are counted and
  // dropped, so a stream cannot hold the outer on a full pipe.
  const statusStream = preset ? (proc.stdio[STATUS_FD] as Readable | null | undefined) : undefined;
  if (preset && !statusStream) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
    throw new Error("restact: the child process did not start");
  }
  const statusHead: Buffer[] = [];
  let statusKept = 0;
  let statusSeen = 0;
  if (statusStream) {
    statusStream.on("error", noop);
    statusStream.on("data", (chunk: Buffer) => {
      statusSeen += chunk.length;
      const room = STATUS_MAX_BYTES - statusKept;
      if (room <= 0) return;
      const part = chunk.length <= room ? chunk : chunk.subarray(0, room);
      statusHead.push(Buffer.from(part));
      statusKept += part.length;
    });
  }
  const statusNow = (): BwrapStatus =>
    statusSeen > STATUS_MAX_BYTES
      ? { k: "malformed" }
      : parseStatusStream(Buffer.concat(statusHead).toString("utf8"));

  const head: Buffer[] = [];
  const stderrListeners: ((chunk: Uint8Array) => void)[] = [];
  let kept = 0;
  let seen = 0;
  stderr.on("data", (chunk: Buffer) => {
    seen += chunk.length;
    for (const fn of stderrListeners) fn(chunk);
    const room = STDERR_HEAD_BYTES - kept;
    if (room <= 0) return;
    const part = chunk.length <= room ? chunk : chunk.subarray(0, room);
    head.push(Buffer.from(part));
    kept += part.length;
  });

  let gone = false;
  const exited = new Promise<Exit>((resolve) => {
    proc.once("exit", (code, signal) => {
      gone = true;
      const atMs = clock.now();
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        cancel();
        resolve({ code, signal, atMs });
      };
      // The immediate runs after the loop's next read of the pipes, so output that is ready when a held loop wakes is
      // kept.
      const cancel = clock.setTimer(DRAIN_MS, () => setImmediate(finish));
      proc.once("close", finish);
    });
  });

  return {
    id,
    pid,
    argv: child,
    write(bytes) {
      stdin.write(bytes);
    },
    unsentBytes: () => (stdin.destroyed ? 0 : stdin.writableLength),
    closeStdin() {
      stdin.end();
    },
    onStdout(fn) {
      stdout.on("data", (chunk: Buffer) => fn(chunk));
    },
    onStderr(fn) {
      stderrListeners.push(fn);
    },
    release() {
      for (const stream of [stdin, stdout, stderr, statusStream]) stream?.destroy();
    },
    stderrHead: () => Buffer.concat(head).toString("utf8"),
    stderrBytes: () => seen,
    exited,
    status: () =>
      exited.then(() => {
        // Closed here once the exit is known; release() closes it on a path that never asks, a lost child's included.
        statusStream?.destroy();
        return statusNow();
      }),
    statusNow,
    killGroup() {
      // A negative pid signals a group: only the pid of the child spawned here, above 1, and only while the host has not
      // seen it exit, since a pid can be reused once the child is reaped.
      if (gone || !Number.isInteger(pid) || pid <= 1) return false;
      try {
        process.kill(-pid, "SIGKILL");
        return true;
      } catch {
        // The group is already gone.
        return false;
      }
    },
    reaped: () => gone,
  };
}

export type Started = Readonly<{
  outcome: Promise<StartOutcome>;
  // Every result the channel gave after "more", in order: ready, then reports, until a breach.
  events: readonly FromCanary[];
  channel: ProofChannel;
}>;

// Waits for the first child's hello. The outcome is the first of: the channel's ready or not-started, the child's
// exit, or the window. A refused start has had its group killed, unless kill is false (the caller's `end` command has to
// be the first thing that ends the child); a child that has already exited is not signalled, and a process that left the
// group is for the proof's survivor check. A breach comes only after ready, in the events.
export function awaitStart(
  // awaitStart reads neither the status stream nor reaped(), and ignores what killGroup returns.
  sp: Omit<
    Spawned,
    "status" | "statusNow" | "reaped" | "killGroup" | "onStderr" | "release" | "unsentBytes"
  > & {
    killGroup(): unknown;
  },
  host: Pick<HostFacts, "pin" | "integrity">,
  options: { windowMs?: number; clock?: Clock; kill?: boolean } = {},
): Started {
  // Own members only: a value on Object.prototype never turns the kill off.
  const o = Object.assign(Object.create(null) as typeof options, options);
  const clock = o.clock ?? REAL_CLOCK;
  const windowMs = o.windowMs ?? HELLO_MS;
  const channel = createProofChannel({ pin: host.pin, integrity: host.integrity });
  const events: FromCanary[] = [];
  let settle: (r: StartOutcome) => void = noop;
  let settled = false;
  // After a breach the channel is not read again: a flood from a hostile child adds no second breach and costs no memory.
  let breached = false;
  const outcome = new Promise<StartOutcome>((resolve) => {
    settle = (r) => {
      if (settled) return;
      settled = true;
      cancelWindow();
      if (o.kill !== false && r.k !== "ready" && r.k !== "exited") sp.killGroup();
      resolve(r);
    };
  });
  const cancelWindow = clock.setTimer(windowMs, () => {
    settle({ k: "timeout", step: "hello", ms: windowMs });
  });
  sp.onStdout((chunk) => {
    if (breached) return;
    channel.push(chunk);
    for (;;) {
      const r = channel.next();
      if (r.k === "more") return;
      events.push(r);
      if (r.k === "ready") settle({ k: "ready", pid: r.pid });
      else if (r.k === "not-started") settle({ k: "not-started", why: r.why });
      if (r.k === "breach") breached = true;
      if (r.k === "not-started" || r.k === "breach") return;
    }
  });
  void sp.exited.then((x) => {
    settle({ k: "exited", code: x.code, signal: x.signal, stderrHead: sp.stderrHead() });
  });
  return { outcome, events, channel };
}

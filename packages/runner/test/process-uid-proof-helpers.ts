// Shared by the pure tests of the proof under the uid preset (6c.R01, 6c.R02, 6c.R09 to 6c.R14 and the tests after them
// in process-proof.test.ts) and the K tests of process-uid-proof.test.ts. Nothing here starts a process: the pure driver
// replaces node:child_process's spawn for its own duration with a stand-in whose child is a few streams and an event
// emitter, and blocks every signal. The stand-in's pid, 4194305, is above Linux's largest pid_max, so a signal sent to
// it by mistake finds no process.
//
// The pure driver reads no /proc of this machine. ProveIo has two members the proof reads a process through, with the
// shapes of HelperIo's (uid.ts): status(pid): Status | undefined and startTime(pid): bigint | undefined. A read that fails
// throws an error with .code: ENOENT and ESRCH mean the process is gone, any other code means it is unreadable;
// undefined is a text that does not parse. The scan of the range and the canary's identity read through them. While
// prove runs, fs reads of /proc/<pid>/... are counted and fail the test with their paths, so a read the seam misses
// shows even where the proof catches the error.
import assert from "node:assert/strict";
import cp, { type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { mock } from "node:test";
import type { Launcher } from "../src/node/process/launchers.ts";
import type { Spawned } from "../src/node/process/spawn.ts";
import type {
  Helper,
  HelperIo,
  ProgramReading,
  StartHelperOptions,
} from "../src/node/process/uid.ts";
import { encodeHello, encodeReport, PROTOCOL_VERSION, type Report } from "../src/process/frames.ts";
import type { Reading, StaticReadings, UidStatics } from "../src/process/preconditions.ts";
import type { Status } from "../src/process/procfs.ts";
import type { ProcEntry } from "../src/process/proof.ts";
import type { Refusal } from "../src/process/refusals.ts";
import { loadLaunchers, loadProof, spyKills } from "./process-bwrap-helpers.ts";
import { hostFacts, MIB } from "./process-proof-helpers.ts";
import { NO_LAYOUT, UID_BASE, uidOptions } from "./process-uid-helpers.ts";

export const ok = <T>(v: T) => ({ k: "ok", v }) as const;

// ---- a healthy host (root by default), as the static readings and the uid statics see it ------------------------------------------

export const HOST_PID = 4242;
// The host as a uid of its own (all four ids of uid and gid) holding the four capabilities in every set, ambient
// included, as an operator's setpriv or a service's AmbientCapabilities= start leaves it: setpriv inherits only the
// ambient set of a host that is not uid 0.
export const nonRootHost = (id: number, pid = HOST_PID): Status =>
  status(pid, {
    uid: [id, id, id, id],
    gid: [id, id, id, id],
    capInh: 0x1e0n,
    capPrm: 0x1e0n,
    capEff: 0x1e0n,
    capAmb: 0x1e0n,
  });
const status = (pid: number, o: Partial<Status> = {}): Status => ({
  pid,
  ppid: 1,
  threads: 1,
  uid: [0, 0, 0, 0],
  gid: [0, 0, 0, 0],
  capInh: 0n,
  capPrm: 0n,
  // The container's root with the four capabilities (CAP_KILL, CAP_SETGID, CAP_SETUID, CAP_SETPCAP).
  capEff: 0x1e0n,
  capBnd: 0n,
  capAmb: 0n,
  groups: [],
  noNewPrivs: 0,
  nspid: [pid],
  ...o,
});
// No cgroup reading (cgroup v1 alone reads as absent), so only the checks a test names can refuse.
export const healthyReadings = (o: Partial<StaticReadings> = {}): StaticReadings => ({
  platform: "linux",
  hostPid: HOST_PID,
  status: ok(status(HOST_PID)),
  meminfo: ok({ memAvailable: 64 * 1024 * MIB }),
  cgroup: { k: "absent" },
  ...o,
});
const MAP = [{ inside: 0, outside: 0, count: 4294967295 }];
// A process of this id in all eight fields, as /proc/<pid>/status shows a process that holds it.
export const holding = (pid: number, id: number, o: Partial<Status> = {}): Status =>
  status(pid, { uid: [id, id, id, id], gid: [id, id, id, id], ...o });
// The error a failed read of /proc/<pid>/... throws.
export const errnoError = (code: string): Error =>
  Object.assign(new Error("restact-test: " + code), { code });
export const link = (path: string, uid = 0, mode = 0o755) => ({ path, uid, mode });
export const goodStatics = (
  range: { uidBase: number; slots: number },
  o: Partial<UidStatics> = {},
): UidStatics => ({
  range,
  uidMap: ok(MAP),
  gidMap: ok(MAP),
  files: {
    passwd: ok([{ first: 0, count: 1 }]),
    group: ok([{ first: 0, count: 1 }]),
    subuid: { k: "absent" },
    subgid: { k: "absent" },
  },
  procMounts: ok([{ point: "/proc", fsType: "proc", superOptions: ["rw"] }]),
  tmpdir: ok([link("/srv/tmp", 0, 0o700), link("/srv"), link("/")]),
  compileCache: undefined,
  ...o,
});
export const SETPRIV_VERSION = "setpriv from util-linux 2.42.4";
// /usr/bin/setpriv, /usr/bin, /usr and / as lstat reports them (type bits in the mode): root's, and closed to group and others.
export const SETPRIV_CHAIN_OK = [
  link("/usr/bin/setpriv", 0, 0o100755),
  link("/usr/bin", 0, 0o040755),
  link("/usr", 0, 0o040755),
  link("/", 0, 0o040755),
];
export const PROGRAMS_OK = ok([
  { program: "/usr/bin/setpriv", path: "/usr/bin/setpriv", uid: 0, mode: 0o100755 },
  { program: "/usr/bin/setpriv", path: "/", uid: 0, mode: 0o040755 },
]);
export const helperStart = (status: string, step: string): Refusal => ({
  code: "helper-start",
  values: { status, step },
});

// ---- the stand-ins ---------------------------------------------------------------------------------------------------

export type FakeHelper = Helper & {
  kills: number[];
  closes: () => number;
  // Helper.abandon (a SIGKILL of the helper's own group, no kill line, no end of file) and how often it was called.
  abandon(): Promise<void>;
  abandons: () => number;
  // Ends the helper as if it had exited by itself.
  exit(code: number): void;
};
// A helper that answers every kill and close as the test says and never exits by itself. Its pid is above pid_max.
// killThrows makes kill reject, as a slot the helper cannot be asked for does.
export function fakeHelper(
  log: string[],
  o: {
    kill?: Refusal;
    close?: Refusal;
    pid?: number;
    killThrows?: boolean;
    // The close answers this late, as a helper whose exit after end of file takes that long does (one timer a close).
    closeDelayMs?: number;
  } = {},
): FakeHelper {
  const kills: number[] = [];
  let closes = 0;
  let abandons = 0;
  let resolveExit: (x: { code: number | null; signal: string | null }) => void = () => {};
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) => {
    resolveExit = r;
  });
  return {
    pid: o.pid ?? 4_194_302,
    startTime: 5n,
    kills,
    closes: () => closes,
    abandons: () => abandons,
    exit: (code) => resolveExit({ code, signal: null }),
    kill: async (slot) => {
      kills.push(slot);
      log.push("kill " + String(slot));
      if (o.killThrows === true) throw new Error("restact-test: the kill was not answered");
      return o.kill ?? { ok: true };
    },
    close: async () => {
      closes++;
      log.push("close");
      if (o.closeDelayMs !== undefined) {
        await new Promise((r) => setTimeout(r, o.closeDelayMs));
        resolveExit({ code: 0, signal: null });
      }
      return o.close ?? { ok: true };
    },
    abandon: async () => {
      abandons++;
      log.push("abandon");
    },
    exited,
  };
}

export const FAKE_PID = 4_194_305;
// The pid a fake canary reports in its hello and the /proc entry the driver gives it.
export const FAKE_NODE_PID = 4_194_300;
export type Call = { file: string; args: readonly string[]; options: SpawnOptions };
type FakeChild = EventEmitter & {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  stdio: unknown[];
};

// Replaces spawn; a child that is "ready" writes a hello and exits after the first probe it is sent, one that is not
// exits at once with code 1. The caller restores, and asserts that the stand-in was reached.
export function stubSpawn(o: {
  hello?: { pin: string; integrity: string };
  // What the canary answers to its first probe (the state ask) before it exits; without it the canary just exits.
  report?: Report;
  // For a child with no hello: what it writes to stderr before it exits, and its exit code.
  stderr?: string;
  exitCode?: number;
  // The bubblewrap preset reads the outer's status on descriptor 4: what a child writes there.
  status?: string;
  log: string[];
}): {
  calls: Call[];
  probes: number[];
  // What the proof wrote to the canaries, in order.
  sent: Buffer[];
  restore: () => void;
} {
  const calls: Call[] = [];
  const probes: number[] = [];
  const sent: Buffer[] = [];
  const m = mock.method(cp, "spawn", (file: string, args: string[], options: SpawnOptions) => {
    calls.push({ file, args, options });
    o.log.push("spawn");
    const status = o.status === undefined ? undefined : new PassThrough();
    const f: FakeChild = Object.assign(new EventEmitter(), {
      pid: FAKE_PID,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdio: status === undefined ? [] : [null, null, null, null, status],
    });
    // Step 4's reader answers the shape READER_OUT parses, then exits 0.
    if (args.some((a) => a.includes("extra="))) {
      setImmediate(() => {
        f.stdout.write("extra=closed\nenv=denied\n");
        f.emit("exit", 0, null);
        f.emit("close", 0, null);
      });
      return f;
    }
    // Step 5's shell leaves a sleep and exits 0; every other stand-in exits 1.
    const reapShell = args.some((a) => a.includes("/bin/sleep 30"));
    const quit = (): void => {
      const code = o.exitCode ?? (reapShell ? 0 : 1);
      f.emit("exit", code, null);
      f.emit("close", code, null);
    };
    if (o.hello === undefined) {
      if (o.stderr !== undefined) f.stderr.write(o.stderr);
      if (o.status !== undefined) status?.write(o.status);
      setImmediate(quit);
    } else {
      const index = calls.length - 1;
      // A proof that never sends the probe (it refused the canary first) still ends the child, 300 ms after the hello.
      const idle = setTimeout(quit, 300);
      f.stdin.on("data", (chunk: Buffer) => {
        probes.push(index);
        sent.push(chunk);
        o.log.push("probe");
        clearTimeout(idle);
        if (o.report !== undefined) {
          const e = encodeReport(o.report);
          if (e.ok) f.stdout.write(e.bytes);
        }
        setImmediate(quit);
      });
      setImmediate(() => {
        f.stdout.write(
          encodeHello({
            version: PROTOCOL_VERSION,
            pid: FAKE_NODE_PID,
            pin: o.hello?.pin ?? "",
            integrity: o.hello?.integrity ?? "",
          }),
        );
      });
    }
    return f;
  });
  syncBuiltinESMExports();
  return {
    calls,
    probes,
    sent,
    restore: () => {
      m.mock.restore();
      syncBuiltinESMExports();
    },
  };
}

// ---- the pure driver of prove() under the uid preset -----------------------------------------------------------------

export const SLOTS_PURE = 3;
export const RANGE = { uidBase: UID_BASE, slots: SLOTS_PURE };

export type Drive = {
  readings?: Partial<StaticReadings>;
  statics?: Partial<UidStatics>;
  // What the proof's readSetprivChain() gives (6c task 8): the root-owned, closed chain of a healthy host by default. A test
  // that wants to count the reads passes chainReads: { n: 0 }; the read is not in the log, which several tests pin whole.
  chain?: Reading<readonly { path: string; uid: number; mode: number }[]>;
  chainReads?: { n: number };
  // What the proof's readSetprivBinary() gives: executable by default. Anything else must keep the proof from reading the
  // chain and from running the probe, since both are runs or reads of a file that is not there to be run.
  binary?: Reading<"executable" | "not-regular" | "not-executable">;
  // What the proof's readProgramPaths() gives: every path closed by default. Each read is put in setprivReads.
  programs?: ProgramReading;
  // What startHelper gives: the fake helper (the default), a refusal, or the real startHelper over this HelperIo.
  helper?: { refusal: Refusal } | { io: HelperIo };
  helperKill?: Refusal;
  helperClose?: Refusal;
  helperDelayMs?: number;
  // The pids holding an id from lo to hi (both included), keyed on the span asked, not on the call's place in the log: n
  // counts the calls with this exact (lo, hi) from 1. The default holds nothing, except that step 5's orphan (the sleep the
  // reap shell leaves) is held by the slot's id from the shell's spawn until the helper's kill of that slot.
  holders?: (q: { lo: number; hi: number; n: number }) => readonly number[] | undefined;
  // A scripted /proc under the proof's own holders and status, in place of the fakes above (holders, status and
  // holdersCalls are then unused), so a test does not depend on what the io's holders returns.
  proc?: { pids: readonly number[]; status: (pid: number) => string };
  // What the proof's status(pid) and startTime(pid) read; the default knows the fake canary (FAKE_NODE_PID) as a process
  // of its slot's id with no capability, and every other pid is gone (ENOENT).
  status?: (pid: number) => Status | undefined;
  startTime?: (pid: number) => bigint | undefined;
  // Kills of the helper reject.
  helperKillThrows?: boolean;
  // The helper's close answers ok this many ms after it is asked.
  helperCloseDelayMs?: number;
  // The helper exits (code 1) when the first spawn is reported.
  helperExitsAtFirstSpawn?: boolean;
  // The onSpawn callback throws this at the first spawn, as a proof's own bug would.
  onSpawnThrows?: Error;
  // A fake canary says hello, is found in the fake /proc and exits after the first probe.
  canary?: boolean;
  // With canary: the report the canary answers its state ask with, so the proof reaches the host's reader.
  stateReport?: Report;
  taskLimit?: number;
  // The proof is given no onSpawn of its own.
  noOnSpawn?: boolean;
  // The proof is given no task limit.
  noTaskLimit?: boolean;
  maxProcesses?: number;
  // A launcher built from the real one (the test wraps slotPrefix, say).
  launcher?: (real: Launcher) => Launcher;
  // The proof's extra reach targets, and what every canary with no hello writes and exits with.
  targets?: readonly string[];
  stderr?: string;
  exitCode?: number;
  // Gets the path each read and the probe of setpriv were asked for, in order.
  setprivReads?: [string, string | undefined][];
  // Leaves the two readers of setpriv to the proof's own.
  realSetprivReads?: boolean;
};

export type Driven = {
  err: unknown;
  log: string[];
  calls: Call[];
  sent: Buffer[];
  startOptions: StartHelperOptions[];
  holdersCalls: { lo: number; hi: number }[];
  // The fs reads of /proc/<pid>/... that went to the real /proc while prove ran; a test of this driver has none.
  procReads: string[];
  helper: FakeHelper | undefined;
  spawned: Spawned[];
  launcher: Launcher;
  signals: { pid: number; signal: string | number | undefined }[];
};

// The pid of the sleep step 5's shell leaves behind, above pid_max like the other stand-ins.
export const ORPHAN_PID = 4_194_298;
const gone = (pid: number): Error =>
  Object.assign(new Error("restact-test: no process " + String(pid)), { code: "ENOENT" });
const PROC_PATH = /^\/proc\/[0-9]+(\/|$)/;

export async function driveProve(d: Drive = {}): Promise<Driven> {
  const { prove } = await loadProof();
  const { launcherFor } = await loadLaunchers();
  const { startHelper } = await import("../src/node/process/uid.ts");
  const host = await hostFacts();
  const maxProcesses = d.maxProcesses ?? SLOTS_PURE;
  const range = { uidBase: UID_BASE, slots: maxProcesses };
  const real = launcherFor(uidOptions(), host, NO_LAYOUT, maxProcesses);
  const launcher = d.launcher === undefined ? real : d.launcher(real);
  const log: string[] = [];
  const startOptions: StartHelperOptions[] = [];
  const holdersCalls: { lo: number; hi: number }[] = [];
  const spans = new Map<string, number>();
  const spawned: Spawned[] = [];
  let helper: FakeHelper | undefined;
  let stub: ReturnType<typeof stubSpawn> | undefined;
  const reapShellSpawned = (): boolean =>
    stub?.calls.some((c) => c.args.some((a) => a.includes("/bin/sleep 30"))) === true;
  // The id the latest slot start asked for: the fake canary's status carries it in all eight fields.
  const lastSlotId = (): number => {
    for (const c of [...(stub?.calls ?? [])].reverse()) {
      const a = c.args.find((x) => x.startsWith("--reuid="));
      if (a !== undefined) return Number(a.slice("--reuid=".length));
    }
    return -1;
  };
  const io = {
    readStatic: () => healthyReadings(d.readings),
    readUidStatics: () => goodStatics(range, d.statics),
    readSetprivBinary: (path?: string) => {
      d.setprivReads?.push(["binary", path]);
      return d.binary ?? ok("executable" as const);
    },
    readSetprivChain: (path?: string) => {
      d.setprivReads?.push(["chain", path]);
      if (d.chainReads !== undefined) d.chainReads.n += 1;
      return d.chain ?? ok(SETPRIV_CHAIN_OK);
    },
    readProgramPaths: async (path: string) => {
      d.setprivReads?.push(["programs", path]);
      return d.programs ?? PROGRAMS_OK;
    },
    probeSetpriv: async (argv: readonly string[]) => {
      d.setprivReads?.push(["probe", argv[0]]);
      log.push("probe-setpriv");
      return { ok: true as const, version: SETPRIV_VERSION };
    },
    startHelper: async (o: StartHelperOptions) => {
      startOptions.push(o);
      log.push("startHelper");
      if (d.helper !== undefined && "io" in d.helper) {
        const r = await startHelper(o, d.helper.io);
        log.push("helper-resolved");
        return r;
      }
      if (d.helperDelayMs !== undefined) await new Promise((r) => setTimeout(r, d.helperDelayMs));
      log.push("helper-resolved");
      if (d.helper !== undefined) return d.helper.refusal;
      helper = fakeHelper(log, {
        ...(d.helperKill === undefined ? {} : { kill: d.helperKill }),
        ...(d.helperClose === undefined ? {} : { close: d.helperClose }),
        ...(d.helperKillThrows === true ? { killThrows: true } : {}),
        ...(d.helperCloseDelayMs === undefined ? {} : { closeDelayMs: d.helperCloseDelayMs }),
      });
      return helper;
    },
    holders: (lo: number, hi: number) => {
      holdersCalls.push({ lo, hi });
      log.push("scan");
      const key = String(lo) + "-" + String(hi);
      const n = (spans.get(key) ?? 0) + 1;
      spans.set(key, n);
      const given = d.holders?.({ lo, hi, n });
      if (given !== undefined) return given;
      // Step 5's orphan: held by the slot's id from the shell's spawn until the helper's kill of that slot.
      if (lo === hi && reapShellSpawned() && helper?.kills.includes(lo - range.uidBase) !== true) {
        return [ORPHAN_PID];
      }
      return [];
    },
    procEntries: (_hellos: readonly number[]): ProcEntry[] => {
      log.push("procEntries");
      return spawned.map((s) => ({
        pid: FAKE_NODE_PID,
        nspid: [FAKE_NODE_PID],
        startTime: 1n,
        ppid: process.pid,
        argv: s.argv,
      }));
    },
    status: (pid: number): Status | undefined => {
      if (d.status !== undefined) return d.status(pid);
      if (pid !== FAKE_NODE_PID) throw gone(pid);
      const id = lastSlotId();
      return status(pid, {
        ppid: process.pid,
        uid: [id, id, id, id],
        gid: [id, id, id, id],
        capEff: 0n,
        noNewPrivs: 1,
      });
    },
    startTime: (pid: number): bigint | undefined => {
      if (d.startTime !== undefined) return d.startTime(pid);
      return pid === FAKE_NODE_PID ? 1n : undefined;
    },
    // The canary's main thread runs, with the start time of its entry.
    readStat: (pid: number): string => {
      if (pid !== FAKE_NODE_PID) throw gone(pid);
      const p = String(pid);
      return p + " (node) S 1 " + p + " " + p + " 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n";
    },
  };
  if (d.realSetprivReads === true) {
    const own = io as Record<string, unknown>;
    delete own["readSetprivBinary"];
    delete own["readSetprivChain"];
  }
  if (d.proc !== undefined) {
    const own = io as Record<string, unknown>;
    delete own["holders"];
    delete own["status"];
  }
  stub = stubSpawn({
    log,
    ...(d.canary === true ? { hello: { pin: host.pin, integrity: host.integrity } } : {}),
    ...(d.stateReport === undefined ? {} : { report: d.stateReport }),
    ...(d.stderr === undefined ? {} : { stderr: d.stderr }),
    ...(d.exitCode === undefined ? {} : { exitCode: d.exitCode }),
  });
  // The guard on the real /proc: a read of /proc/<pid>/... is recorded and throws, so a seam the proof missed fails loudly.
  const procReads: string[] = [];
  const originals = {
    readFileSync: fs.readFileSync,
    readdirSync: fs.readdirSync,
    openSync: fs.openSync,
    readlinkSync: fs.readlinkSync,
  };
  const guards = (Object.keys(originals) as (keyof typeof originals)[]).map((name) =>
    mock.method(fs, name, (...a: unknown[]) => {
      const p = a[0];
      if (d.proc !== undefined && name === "readdirSync" && p === "/proc") {
        return d.proc.pids.map(String);
      }
      const scripted = /^\/proc\/([0-9]+)\/status$/.exec(String(p))?.[1];
      if (name === "readFileSync" && d.proc?.pids.includes(Number(scripted)) === true) {
        return d.proc.status(Number(scripted));
      }
      // The host reads the canary's limits table itself (mode 0444, no io member); the fake canary's pid has none.
      if (p === "/proc/" + String(FAKE_NODE_PID) + "/limits") {
        throw Object.assign(new Error("restact-test: no such process"), { code: "ENOENT" });
      }
      if (typeof p === "string" && PROC_PATH.test(p)) {
        procReads.push(name + " " + p);
        throw Object.assign(new Error("restact-test: the real /proc was read: " + p), {
          code: "EIO",
        });
      }
      return (originals[name] as (...x: unknown[]) => unknown).apply(fs, a);
    }),
  );
  syncBuiltinESMExports();
  const kills = spyKills(() => false);
  let err: unknown;
  try {
    err = await prove({
      memoryLimitBytes: 896 * MIB,
      ...(d.noTaskLimit === true ? {} : { taskLimit: d.taskLimit ?? 32 }),
      size: 2,
      maxProcesses,
      maxQueuedBytes: 256 * MIB,
      reach: "test",
      launcher,
      ...(d.targets === undefined ? {} : { extraReachTargets: d.targets }),
      ...(d.noOnSpawn === true
        ? {}
        : {
            onSpawn: (s: Spawned) => {
              spawned.push(s);
              log.push("onSpawn");
              if (d.helperExitsAtFirstSpawn === true && spawned.length === 1) helper?.exit(1);
              if (d.onSpawnThrows !== undefined && spawned.length === 1) throw d.onSpawnThrows;
            },
          }),
      io,
    } as never).then(
      () => undefined,
      (e: unknown) => e,
    );
  } finally {
    kills.restore();
    stub.restore();
    for (const g of guards) g.mock.restore();
    syncBuiltinESMExports();
  }
  // The list is cut to its first five: a proof that scans the real /proc reads one entry for every process.
  assert.deepEqual(
    procReads.slice(0, 5),
    [],
    "prove read this machine's /proc " +
      String(procReads.length) +
      " times instead of through the io's status and startTime (first five shown)",
  );
  assert.ok(
    log.includes("startHelper") || err !== undefined,
    "the io's startHelper was reached, or prove rejected before it",
  );
  return {
    err,
    log,
    calls: stub.calls,
    sent: stub.sent,
    startOptions,
    holdersCalls,
    procReads,
    helper,
    spawned,
    launcher,
    signals: kills.sent,
  };
}

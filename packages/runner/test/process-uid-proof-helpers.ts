// Shared by the pure tests of the proof under the uid preset (6c.R01, 6c.R02, 6c.R09 to 6c.R14 in
// process-proof.test.ts) and the K tests of process-uid-proof.test.ts. Nothing here starts a process: the pure driver
// replaces node:child_process's spawn for its own duration with a stand-in whose child is a few streams and an event
// emitter, and blocks every signal. The stand-in's pid, 4194305, is above Linux's largest pid_max, so a signal sent to
// it by mistake finds no process.
import assert from "node:assert/strict";
import cp, { type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { mock } from "node:test";
import type { Launcher } from "../src/node/process/launchers.ts";
import type { Spawned } from "../src/node/process/spawn.ts";
import type { Helper, HelperIo, StartHelperOptions } from "../src/node/process/uid.ts";
import { encodeHello, PROTOCOL_VERSION } from "../src/process/frames.ts";
import type { StaticReadings, UidStatics } from "../src/process/preconditions.ts";
import type { Status } from "../src/process/procfs.ts";
import type { ProcEntry } from "../src/process/proof.ts";
import type { Refusal } from "../src/process/refusals.ts";
import { loadLaunchers, loadProof, spyKills } from "./process-bwrap-helpers.ts";
import { hostFacts, MIB } from "./process-proof-helpers.ts";
import { NO_LAYOUT, UID_BASE, uidOptions } from "./process-uid-helpers.ts";

export const ok = <T>(v: T) => ({ k: "ok", v }) as const;

// ---- a healthy root host, as the static readings and the uid statics see it ------------------------------------------

export const HOST_PID = 4242;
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
export const helperStart = (status: string, step: string): Refusal => ({
  code: "helper-start",
  values: { status, step },
});

// ---- the stand-ins ---------------------------------------------------------------------------------------------------

export type FakeHelper = Helper & { kills: number[]; closes: () => number };
// A helper that answers every kill and close as the test says and never exits by itself. Its pid is above pid_max.
export function fakeHelper(
  log: string[],
  o: { kill?: Refusal; close?: Refusal; pid?: number } = {},
): FakeHelper {
  const kills: number[] = [];
  let closes = 0;
  return {
    pid: o.pid ?? 4_194_302,
    startTime: 5n,
    kills,
    closes: () => closes,
    kill: async (slot) => {
      kills.push(slot);
      log.push("kill " + String(slot));
      return o.kill ?? { ok: true };
    },
    close: async () => {
      closes++;
      log.push("close");
      return o.close ?? { ok: true };
    },
    exited: new Promise<never>(() => {}),
  };
}

const FAKE_PID = 4_194_305;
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
export function stubSpawn(o: { hello?: { pin: string; integrity: string }; log: string[] }): {
  calls: Call[];
  probes: number[];
  restore: () => void;
} {
  const calls: Call[] = [];
  const probes: number[] = [];
  const m = mock.method(cp, "spawn", (file: string, args: string[], options: SpawnOptions) => {
    calls.push({ file, args, options });
    o.log.push("spawn");
    const f: FakeChild = Object.assign(new EventEmitter(), {
      pid: FAKE_PID,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdio: [],
    });
    const quit = (): void => {
      f.emit("exit", 1, null);
      f.emit("close", 1, null);
    };
    if (o.hello === undefined) {
      setImmediate(quit);
    } else {
      const index = calls.length - 1;
      // A proof that never sends the probe (it refused the canary first) still ends the child, 300 ms after the hello.
      const idle = setTimeout(quit, 300);
      f.stdin.on("data", () => {
        probes.push(index);
        o.log.push("probe");
        clearTimeout(idle);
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
  // What startHelper gives: the fake helper (the default), a refusal, or the real startHelper over this HelperIo.
  helper?: { refusal: Refusal } | { io: HelperIo };
  helperKill?: Refusal;
  helperClose?: Refusal;
  helperDelayMs?: number;
  // The scan's pids for its n-th call (from 1); the default is a range that holds nothing.
  holders?: (n: number, lo: number, hi: number) => readonly number[];
  // A fake canary says hello, is found in the fake /proc and exits after the first probe.
  canary?: boolean;
  taskLimit?: number;
  maxProcesses?: number;
  // A launcher built from the real one (the test wraps slotPrefix, say).
  launcher?: (real: Launcher) => Launcher;
};

export type Driven = {
  err: unknown;
  log: string[];
  calls: Call[];
  startOptions: StartHelperOptions[];
  holdersCalls: { lo: number; hi: number }[];
  helper: FakeHelper | undefined;
  spawned: Spawned[];
  launcher: Launcher;
  signals: { pid: number; signal: string | number | undefined }[];
};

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
  const spawned: Spawned[] = [];
  let helper: FakeHelper | undefined;
  const io = {
    readStatic: () => healthyReadings(d.readings),
    readUidStatics: () => goodStatics(range, d.statics),
    readSetprivBinary: () => ok("executable" as const),
    probeSetpriv: async () => {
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
      });
      return helper;
    },
    holders: (lo: number, hi: number) => {
      holdersCalls.push({ lo, hi });
      log.push("scan");
      return d.holders?.(holdersCalls.length, lo, hi) ?? [];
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
  };
  const stub = stubSpawn({
    log,
    ...(d.canary === true ? { hello: { pin: host.pin, integrity: host.integrity } } : {}),
  });
  const kills = spyKills(() => false);
  let err: unknown;
  try {
    err = await prove({
      memoryLimitBytes: 896 * MIB,
      taskLimit: d.taskLimit ?? 32,
      size: 2,
      maxProcesses,
      maxQueuedBytes: 256 * MIB,
      reach: "test",
      launcher,
      onSpawn: (s: Spawned) => {
        spawned.push(s);
        log.push("onSpawn");
      },
      io,
    } as never).then(
      () => undefined,
      (e: unknown) => e,
    );
  } finally {
    kills.restore();
    stub.restore();
  }
  assert.ok(
    log.includes("startHelper") || err !== undefined,
    "the io's startHelper was reached, or prove rejected before it",
  );
  return {
    err,
    log,
    calls: stub.calls,
    startOptions,
    holdersCalls,
    helper,
    spawned,
    launcher,
    signals: kills.sent,
  };
}

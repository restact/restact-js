// The bubblewrap preset at run time (ADR 0024 section 8, the init kill first). afterHello finds the sandbox's init by the
// status stream and checks it against the host's /proc; end kills that init before anything else.
import { classifyPresetStart, type HostUserns, judgeInit } from "../../process/bubblewrap.ts";
import { goneFrom, type ProcEntry } from "../../process/proof.ts";
import type { Refusal } from "../../process/refusals.ts";
import { type EndIo, endBubblewrap, readHostUserns } from "./bubblewrap.ts";
import { readStatFile, sleepMs, statEntry } from "./end.ts";
import { readProcEntries } from "./proof.ts";
import type { Spawned } from "./spawn.ts";

// The executor's preset interface, declared here until the executor lands.
export type RunningChild = Readonly<{
  slot: number;
  spawned: Spawned;
  helloPid: number;
  found: { pid: number; startTime: bigint };
}>;
// fallbackAt is on the executor's clock: an executor given a clock of its own needs its now in RunIo.
export type EndVerdict = Readonly<{ counted: boolean; why?: string; fallbackAt?: number }>;
export type PresetRuntime = Readonly<{
  beforeStart?(slot: number): Refusal | undefined;
  afterHello?(c: RunningChild): Promise<Refusal | undefined>;
  end?(c: RunningChild, signal: AbortSignal): Promise<EndVerdict>;
  blocked?(): { message: string; fix: string } | undefined;
  classifyExit?(c: { slot: number; spawned: Spawned }): Refusal | undefined;
}>;

// EndIo plus the one /proc scan afterHello judges the init from (default: the host's own).
export type RunIo = EndIo &
  Readonly<{
    procEntries?: (pids: readonly number[]) => ProcEntry[];
    // The host's user-namespace settings, read when a child exits before its hello.
    hostUserns?: () => HostUserns;
  }>;

// The outer writes child-pid before the child runs, but the hello and the status come on two pipes, so the status can
// arrive a moment after the hello.
const STATUS_POLL_MS = 10;
const STATUS_POLLS = 200;

export function bwrapRuntime(io: RunIo = {}): PresetRuntime {
  // The init as afterHello judged it, by spawned child; end signals nothing it has not recorded.
  const inits = new WeakMap<Spawned, { pid: number; startTime: bigint }>();
  const scan = io.procEntries ?? ((pids: readonly number[]): ProcEntry[] => readProcEntries(pids));
  const userns = io.hostUserns ?? (() => readHostUserns());
  return {
    // The shell cannot tell a sandbox that never started from a child that failed: the outer's status stream and the host's
    // settings can, as the proof reads them.
    classifyExit(c) {
      const r = classifyPresetStart(c.spawned.statusNow(), userns(), c.spawned.stderrHead());
      return r === "ran" ? undefined : r;
    },
    async afterHello(c) {
      let childPid: number | undefined;
      for (let n = 0; n < STATUS_POLLS; n++) {
        const s = c.spawned.statusNow();
        childPid = s.k === "ok" ? s.childPid : undefined;
        if (childPid !== undefined) break;
        await sleepMs(STATUS_POLL_MS);
      }
      if (childPid === undefined) {
        return { code: "bwrap-init", values: { childPid: 0, check: "status" } };
      }
      // The start time is read here, before the job is sent, so the end can tell a reused pid from the init.
      // No pids are asked for: the init is judged by pid, and no other guest's command line is read.
      let entries: ProcEntry[];
      try {
        entries = scan([]);
      } catch {
        return { code: "bwrap-init", values: { childPid, check: "scan" } };
      }
      const init = judgeInit(entries, c.spawned.pid, childPid, c.found.pid);
      if ("code" in init) return init;
      inits.set(c.spawned, init);
      return undefined;
    },
    async end(c) {
      const init = inits.get(c.spawned);
      if (init === undefined) {
        // No checked init: a pid from the stream is never signalled, so only the child's own group is. killGroup sends
        // nothing once the outer has exited. The child counts as ended when the outer has exited and the Node process
        // found at hello is gone from /proc, absent or with another start time (a reused pid).
        const sent = c.spawned.killGroup();
        const node = statEntry(c.found.pid, io.readStat ?? readStatFile).entry;
        const nodeGone = goneFrom(node === undefined ? [] : [node], c.found.pid, c.found.startTime);
        if (c.spawned.reaped() && nodeGone) return { counted: true };
        return {
          counted: false,
          why: "no checked init",
          ...(sent ? { fallbackAt: (io.now ?? Date.now)() } : {}),
        };
      }
      const r = await endBubblewrap(c, { node: c.found, init }, io);
      // An end that sent no signal and saw the outer exit, the init gone and Node gone within the wait has ended the
      // sandbox (ADR 0024 section 8); only the proof calls that lost.
      const counted = r.refusal === undefined || r.refusal.code === "proof-canary-lost";
      return {
        counted,
        ...(counted || r.refusal === undefined ? {} : { why: r.refusal.code }),
        ...(r.fallbackAtMs === undefined ? {} : { fallbackAt: r.fallbackAtMs }),
      };
    },
  };
}

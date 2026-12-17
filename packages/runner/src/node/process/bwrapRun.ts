// The bubblewrap preset at run time (ADR 0024 section 8, the init kill first). afterHello finds the sandbox's init by the
// status stream and checks it against the host's /proc; end kills that init before anything else.
import { judgeInit } from "../../process/bubblewrap.ts";
import type { ProcEntry } from "../../process/proof.ts";
import type { Refusal } from "../../process/refusals.ts";
import { type EndIo, endBubblewrap } from "./bubblewrap.ts";
import { sleepMs } from "./end.ts";
import { readProcEntries } from "./proof.ts";
import type { Spawned } from "./spawn.ts";

// The executor's shapes (Task 5 owns them; these are the parts this preset reads).
export type RunningChild = Readonly<{
  slot: number;
  spawned: Spawned;
  helloPid: number;
  found: { pid: number; startTime: bigint };
}>;
export type EndVerdict = Readonly<{ counted: boolean; why?: string; fallbackAt?: number }>;
export type PresetRuntime = Readonly<{
  afterHello?(c: RunningChild): Promise<Refusal | undefined>;
  end?(c: RunningChild): Promise<EndVerdict>;
}>;

// The outer writes child-pid before the child runs, but the hello and the status come on two pipes, so the status can
// arrive a moment after the hello.
const STATUS_POLL_MS = 10;
const STATUS_POLLS = 200;

export function bwrapRuntime(io: EndIo = {}): PresetRuntime {
  // The init as afterHello judged it, by child; end signals nothing it has not recorded.
  const inits = new WeakMap<RunningChild, { pid: number; startTime: bigint }>();
  const scan = io.procEntries ?? ((pids: readonly number[]): ProcEntry[] => readProcEntries(pids));
  return {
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
      const init = judgeInit(scan([c.helloPid]), c.spawned.pid, childPid, c.found.pid);
      if ("code" in init) return init;
      inits.set(c, init);
      return undefined;
    },
    async end(c) {
      const init = inits.get(c);
      if (init === undefined) {
        // No checked init: a pid from the stream is never signalled, so only the child's own group is.
        const sent = c.spawned.killGroup();
        return {
          counted: false,
          why: "no checked init",
          ...(sent ? { fallbackAt: Date.now() } : {}),
        };
      }
      const r = await endBubblewrap(c, { node: c.found, init }, io);
      return {
        counted: r.refusal === undefined,
        ...(r.refusal === undefined ? {} : { why: r.refusal.code }),
        ...(r.fallbackAtMs === undefined ? {} : { fallbackAt: r.fallbackAtMs }),
      };
    },
  };
}

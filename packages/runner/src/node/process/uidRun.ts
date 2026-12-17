// The uid preset at run time (ADR 0024 sections 7 and 8): the scan before each start and the end of a running child.
// Node-only, so it lives under src/node/ (ADR 0001).
import { END_POLL_MS, END_WAIT_MS } from "../../process/proof.ts";
import type { Refusal } from "../../process/refusals.ts";
import { goneBy, readStatFile, sleepMs, withinOrUndefined } from "./end.ts";
import type { RuntimeHelper } from "./helperRuntime.ts";
import type { Spawned } from "./spawn.ts";
import { endUid, holdersOfIds, type UidEndIo } from "./uid.ts";

export type RunningChild = Readonly<{
  slot: number;
  spawned: Spawned;
  helloPid: number;
  found: { pid: number; startTime: bigint };
}>;

/** counted is true only when the child's end is known; fallbackAt is when the group SIGKILL went out, if it did. */
export type EndVerdict = Readonly<{ counted: boolean; why?: string; fallbackAt?: number }>;

export type PresetRuntime = Readonly<{
  beforeStart?(slot: number): Refusal | undefined;
  end?(c: RunningChild): Promise<EndVerdict>;
  blocked?(): { message: string; fix: string } | undefined;
}>;

// A /proc that cannot be read counts as a holder (pid 0), so the check fails closed.
const holdersNow = (read: () => readonly number[]): readonly number[] => {
  try {
    return read();
  } catch {
    return [0];
  }
};

export function uidRuntime(o: {
  range: { uidBase: number; slots: number };
  helper: RuntimeHelper;
  io?: UidEndIo;
}): PresetRuntime {
  const { range, helper, io = {} } = o;
  const holders = io.holders ?? ((uid: number) => holdersOfIds(uid, uid));
  const read = io.readStat ?? readStatFile;

  // The helper is down: nothing can ask it to kill the uid, so the group goes at once and only the host's own scan counts.
  const endBlocked = async (c: RunningChild): Promise<EndVerdict> => {
    const uid = range.uidBase + c.slot;
    const sent = c.spawned.killGroup();
    const fallbackAt = Date.now();
    const deadline = fallbackAt + END_WAIT_MS;
    const exitSeen = c.spawned.exited.then(
      (x) => x.atMs,
      () => undefined,
    );
    let left: readonly number[] = [];
    const clear = async (): Promise<boolean> => {
      for (;;) {
        left = holdersNow(() => holders(uid));
        if (left.length === 0) return true;
        if (Date.now() >= deadline) return false;
        await sleepMs(END_POLL_MS);
      }
    };
    const [exited, gone, clean] = await Promise.all([
      withinOrUndefined(exitSeen, deadline - Date.now()),
      goneBy(c.found, deadline, read),
      clear(),
    ]);
    const stamp = sent ? { fallbackAt } : {};
    if (clean && exited !== undefined && gone !== undefined) return { counted: true, ...stamp };
    return { counted: false, why: clean ? "not-ended" : "uid-holders", ...stamp };
  };

  return {
    beforeStart(slot) {
      const uid = range.uidBase + slot;
      const pids = holdersNow(() => holders(uid));
      if (pids.length === 0) return undefined;
      return {
        code: "uid-range-busy",
        values: { ids: String(uid), pids: [...pids].sort((a, b) => a - b).join(",") },
      };
    },
    blocked: () => helper.blocked(),
    async end(c) {
      if (helper.current() === undefined) return endBlocked(c);
      const r = await endUid(
        { spawned: c.spawned },
        {
          node: c.found,
          slot: c.slot,
          uid: range.uidBase + c.slot,
          helper: { kill: (slot) => helper.kill(slot) },
        },
        io,
      );
      const fallbackAt = r.fallback ? { fallbackAt: Date.now() } : {};
      // A child that exited before its end was asked reads as "lost" to the proof's judge once everything is gone and the
      // uid is clear; at run time that is a counted end.
      if (r.refusal === undefined || r.refusal.code === "proof-canary-lost") {
        return { counted: true, ...fallbackAt };
      }
      const check = (r.refusal.values as Record<string, unknown>)["check"];
      return { counted: false, why: check === "uid" ? "uid-holders" : "not-ended", ...fallbackAt };
    },
  };
}

// The uid preset at run time (ADR 0024 sections 7 and 8): the scan before each start and the end of a running child.
// Node-only, so it lives under src/node/ (ADR 0001).
import { END_POLL_MS, END_WAIT_MS } from "../../process/proof.ts";
import type { Refusal } from "../../process/refusals.ts";
import { goneBy, readStatFile, sleepMs, withinOrUndefined } from "./end.ts";
import type { RuntimeHelper } from "./helperRuntime.ts";
import type { Spawned } from "./spawn.ts";
import { endUid, holdersNow, holdersOfIds, type UidEndIo } from "./uid.ts";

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

export function uidRuntime(o: {
  range: { uidBase: number; slots: number };
  helper: RuntimeHelper;
  io?: UidEndIo;
}): PresetRuntime {
  const { range, helper, io = {} } = o;
  const holders = io.holders ?? ((uid: number) => holdersOfIds(uid, uid));
  const read = io.readStat ?? readStatFile;

  // The helper is down: the group SIGKILL goes at once, but nothing proves the uid was swept (ADR 0024 section 8: only a
  // scan begun after the helper's kill answered ok counts), so the end is not counted and a rerun through the restarted
  // helper counts it.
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
    const [, , clean] = await Promise.all([
      withinOrUndefined(exitSeen, deadline - Date.now()),
      goneBy(c.found, deadline, read),
      clear(),
    ]);
    const stamp = sent ? { fallbackAt } : {};
    return { counted: false, why: clean ? "helper-down" : "uid-holders", ...stamp };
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
      // The time the group SIGKILL went out, not the time the end finished.
      let sentAt: number | undefined;
      let answeredOk = false;
      const spawned = {
        exited: c.spawned.exited,
        killGroup: (): boolean => {
          const sent = c.spawned.killGroup();
          if (sent) sentAt = Date.now();
          return sent;
        },
      };
      const r = await endUid(
        { spawned },
        {
          node: c.found,
          slot: c.slot,
          uid: range.uidBase + c.slot,
          helper: {
            kill: async (slot) => {
              const a = await helper.kill(slot);
              answeredOk = !("code" in a);
              return a;
            },
          },
        },
        io,
      );
      const fallbackAt = sentAt === undefined ? {} : { fallbackAt: sentAt };
      // A child that exited before its end was asked reads as "lost" to the proof's judge once everything is gone and the
      // uid is clear; at run time that is a counted end.
      if (r.refusal === undefined || r.refusal.code === "proof-canary-lost") {
        return { counted: true, ...fallbackAt };
      }
      const values = r.refusal.values as Record<string, unknown>;
      // Without an ok answer no scan began after the kill, so the holders say nothing.
      const why = !answeredOk
        ? "helper-answer"
        : values.check === "uid"
          ? "uid-holders"
          : "not-ended";
      return { counted: false, why, ...fallbackAt };
    },
  };
}

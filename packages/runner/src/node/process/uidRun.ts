// The uid preset at run time (ADR 0024 sections 7 and 8): the scan before each start and the end of a running child.
// Node-only, so it lives under src/node/ (ADR 0001).
import { END_POLL_MS, END_WAIT_MS } from "../../process/proof.ts";
import type { Refusal } from "../../process/refusals.ts";
import { judgeRangeBusy } from "../../process/uid.ts";
import { sleepMs } from "./end.ts";
import type { RuntimeHelper } from "./helperRuntime.ts";
import type { Spawned } from "./spawn.ts";
import { endUid, holdersNow, holdersOfIds, pidEntries, scanIds, type UidEndIo } from "./uid.ts";

export type RunningChild = Readonly<{
  slot: number;
  spawned: Spawned;
  helloPid: number;
  found: { pid: number; startTime: bigint };
}>;

/**
 * counted is true only when the child's end is known; fallbackAt is when the group SIGKILL went out, if it did, on the
 * executor's clock: an executor given a clock of its own needs its now in RunIo.
 */
export type EndVerdict = Readonly<{ counted: boolean; why?: string; fallbackAt?: number }>;

export type PresetRuntime = Readonly<{
  beforeStart?(slot: number): Refusal | undefined;
  end?(c: RunningChild, signal: AbortSignal): Promise<EndVerdict>;
  blocked?(): { message: string; fix: string } | undefined;
}>;

export type RunIo = UidEndIo & Readonly<{ now?: () => number }>;

export function uidRuntime(o: {
  range: { uidBase: number; slots: number };
  helper: RuntimeHelper;
  io?: RunIo;
}): PresetRuntime {
  const { range, helper, io = {} } = o;
  const now = io.now ?? Date.now;
  const holders = io.holders ?? ((uid: number) => holdersOfIds(uid, uid));

  // The helper is down: the group SIGKILL goes at once, but nothing proves the uid was swept (ADR 0024 section 8: only a
  // scan begun after the helper's kill answered ok counts), so the end is not counted and a rerun through the restarted
  // helper counts it.
  const endBlocked = async (c: RunningChild, signal?: AbortSignal): Promise<EndVerdict> => {
    const uid = range.uidBase + c.slot;
    const sent = c.spawned.killGroup();
    const fallbackAt = now();
    const deadline = Date.now() + END_WAIT_MS;
    // The scan only tells a left-over holder from a clear uid; the verdict is not counted either way.
    let clean = false;
    for (;;) {
      clean = holdersNow(() => holders(uid)).length === 0;
      if (clean || signal?.aborted === true || Date.now() >= deadline) break;
      await sleepMs(END_POLL_MS);
    }
    const stamp = sent ? { fallbackAt } : {};
    return { counted: false, why: clean ? "helper-down" : "uid-holders", ...stamp };
  };

  return {
    beforeStart(slot) {
      const uid = range.uidBase + slot;
      // The default scan says which holders it could not read; a supplied list of pids cannot.
      const entries =
        io.holders === undefined
          ? scanIds(uid, uid)
          : pidEntries(
              holdersNow(() => holders(uid)),
              uid,
            );
      return judgeRangeBusy(entries, [uid]);
    },
    blocked: () => helper.blocked(),
    async end(c, signal?: AbortSignal) {
      if (helper.current() === undefined) return endBlocked(c, signal);
      // The time the group SIGKILL went out, not the time the end finished.
      let sentAt: number | undefined;
      let answeredOk = false;
      const spawned = {
        exited: c.spawned.exited,
        killGroup: (): boolean => {
          const sent = c.spawned.killGroup();
          if (sent) sentAt = now();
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
      const why =
        !answeredOk || values.pid === "none"
          ? "helper-answer"
          : values.check === "uid"
            ? "uid-holders"
            : "not-ended";
      return { counted: false, why, ...fallbackAt };
    },
  };
}

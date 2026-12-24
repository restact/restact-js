// The uid preset's helper for the life of a pool: one helper at a time, restarted after it dies (ADR 0024 section 8).
// Node-only, so it lives under src/node/ (ADR 0001).
import type { PendingEvent } from "../../events.ts";
import { type Refusal, refuse } from "../../process/refusals.ts";
import { judgeRangeBusy } from "../../process/uid.ts";
import type { Clock } from "./spawn.ts";
import {
  type Helper,
  holdersNow,
  pidEntries,
  type StartHelperOptions,
  scanIds,
  startHelper,
} from "./uid.ts";

export type RuntimeHelper = Readonly<{
  /** The helper while it is up, undefined while it is down. */
  current(): Helper | undefined;
  /** The operator answer for a call that needs a child while the helper is down. */
  blocked(): { message: string; fix: string } | undefined;
  /**
   * Asks the helper to kill a slot's uid. A refusal ends the helper, so the helper is marked down here and no further
   * line goes to it.
   */
  kill(slot: number): Promise<{ ok: true } | Refusal>;
  /** After every end is known; closes the helper once and never throws. */
  close(): Promise<void>;
}>;

export type RuntimeHelperDeps = Readonly<{
  start?: (o: StartHelperOptions) => Promise<Helper | Refusal>;
  /** The scan of the spare uid after each start, as holdersOfIds(lo, hi). */
  holders?: (lo: number, hi: number) => readonly number[];
}>;

const RESTART_FIRST_MS = 1000;
const RESTART_MAX_MS = 30_000;

const BLOCKED = {
  message:
    "operator: the process pool cannot start a child while its helper is down; read the host's log",
  fix: "the helper that ends the uid preset's children stopped; the pool starts another after 1 s, doubling to 30 s; if it never comes back, restart the container",
};
const CLOSE_FIX =
  "some slots may keep their processes until a new helper clears the range or the container restarts";

// A timer that does not keep the process alive: a restart is never a reason to hold a host open.
const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  setTimer(ms, fn) {
    const t = setTimeout(fn, ms);
    t.unref();
    return () => clearTimeout(t);
  },
};

/**
 * Starts the run-time helper. A refused first start rejects as the pool's start refusal; after that nothing here throws:
 * a death is an event, a block and a restart on a doubling delay.
 */
export async function startRuntimeHelper(
  o: StartHelperOptions & { emit(e: PendingEvent): void; clock?: Clock },
  deps: RuntimeHelperDeps = {},
): Promise<RuntimeHelper> {
  const { emit, clock = REAL_CLOCK, ...opts } = o;
  const start = deps.start ?? ((x: StartHelperOptions) => startHelper(x));
  const say = (e: PendingEvent): void => {
    try {
      emit(e);
    } catch {
      // a sink that throws must not touch the helper's state
    }
  };
  const event = (
    kind: PendingEvent["kind"],
    classification: string,
    fix?: string,
  ): PendingEvent => ({
    kind,
    slot: null,
    correlationId: null,
    classification,
    security: false,
    ...(fix === undefined ? {} : { fix }),
  });

  const { holders } = deps;
  const spare = opts.range.uidBase + opts.range.slots;
  // A process other than the new helper under the spare uid belongs to another pool or a survivor. The helper's kill(-1)
  // as the spare would reach it, so the helper is abandoned (no kill line, no close) and the start is refused.
  const spareBusy = async (h: Helper): Promise<Refusal | undefined> => {
    const entries =
      holders === undefined
        ? scanIds(spare, spare)
        : pidEntries(
            holdersNow(() => holders(spare, spare)),
            spare,
          );
    const busy = judgeRangeBusy(
      entries.filter((e) => e.pid !== h.pid),
      [spare],
    );
    if (busy === undefined) return undefined;
    dead.add(h);
    await h.abandon().catch(() => undefined);
    return busy;
  };

  // A helper's death is reported once, whether the refused line or its exit comes first.
  const dead = new WeakSet<Helper>();
  const first = await start(opts);
  if ("code" in first) throw refuse([first]);
  const busy = await spareBusy(first);
  if (busy !== undefined) throw refuse([busy]);

  let cur: Helper | undefined = first;
  let closing: Promise<void> | undefined;
  let delay = RESTART_FIRST_MS;
  let attempt: Promise<void> | undefined;
  let cancelTimer: (() => void) | undefined;

  const down = (h: Helper, classification: string): void => {
    if (dead.has(h)) return;
    dead.add(h);
    if (cur === h) cur = undefined;
    if (closing !== undefined) return;
    say(event("helper-died", classification, BLOCKED.fix));
    arm();
  };
  const watch = (h: Helper): void => {
    h.exited.then(
      () => down(h, "exited"),
      () => down(h, "exited"),
    );
  };
  const arm = (): void => {
    if (closing !== undefined || cancelTimer !== undefined) return;
    const wait = delay;
    delay = Math.min(delay * 2, RESTART_MAX_MS);
    cancelTimer = clock.setTimer(wait, () => {
      cancelTimer = undefined;
      attempt = restart();
    });
  };
  // A refused or failed close may leave slots with processes; that is reported, and the caller still resolves.
  const closeHelper = async (h: Helper): Promise<void> => {
    let refused = false;
    try {
      refused = "code" in (await h.close());
    } catch {
      refused = true;
    }
    if (refused) say(event("helper-died", "close-refused", CLOSE_FIX));
  };
  const restart = async (): Promise<void> => {
    if (closing !== undefined) return;
    let next: Helper | Refusal | undefined;
    try {
      next = await start(opts);
    } catch {
      next = undefined;
    }
    if (next === undefined || "code" in next) {
      arm();
      return;
    }
    // The scan comes first: a helper that finds a holder is abandoned, never closed, because its sweep would reach the holder.
    if ((await spareBusy(next)) !== undefined) {
      arm();
      return;
    }
    // The pool may have closed during the start or the scan; this helper has no slot to end, so it is closed at once.
    if (closing !== undefined) {
      dead.add(next);
      await closeHelper(next);
      return;
    }
    cur = next;
    delay = RESTART_FIRST_MS;
    watch(next);
    say(event("helper-restarted", "restarted"));
  };

  watch(first);

  return {
    current: () => cur,
    blocked: () => (cur === undefined && closing === undefined ? { ...BLOCKED } : undefined),
    async kill(slot) {
      const h = cur;
      if (h === undefined)
        return { code: "helper-start", values: { status: "down", step: "kill" } };
      const r = await h.kill(slot);
      if ("code" in r) down(h, "kill-refused");
      return r;
    },
    close() {
      closing ??= (async () => {
        cancelTimer?.();
        cancelTimer = undefined;
        await attempt;
        const h = cur;
        if (h === undefined) return;
        dead.add(h);
        cur = undefined;
        await closeHelper(h);
      })();
      return closing;
    },
  };
}

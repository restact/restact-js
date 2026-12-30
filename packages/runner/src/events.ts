// Operator events of an executor pool (ADR 0023 section 5). Every field is a fixed word, a slot number or a validated
// correlation id; an executor's own text appears only in `untrustedHead`, which reaches a subscriber and is never printed.
export type PoolEventKind =
  | "start-failed"
  | "backoff-entered"
  | "backoff-left"
  | "executor-lost"
  | "slot-lost"
  | "slot-recovered"
  | "protocol-breach"
  | "all-slots-lost"
  | "compose-stalled"
  | "helper-died"
  | "helper-restarted"
  | "end-rerun"
  | "reach-failed"
  | "answer-too-large"
  | "host-setting";

export type ExecutorEvent = {
  readonly kind: PoolEventKind;
  // 0-based; null for an event about the whole pool.
  readonly slot: number | null;
  readonly correlationId: string | null;
  readonly classification: string;
  readonly security: boolean;
  // Events of this kind held back inside the last second and replaced by this one.
  readonly dropped: number;
  readonly fix?: string;
  // The executor's own text, escaped and cut to 4 KiB. For a subscriber only.
  readonly untrustedHead?: string;
  // The process executor's reading of its child's pid, never the child's own text.
  readonly pid?: number;
};

export type ExecutorCounts = Readonly<{
  live: number; // started and not ended: starting, busy, blocked or idle
  spare: number; // live, ready and without a job
  lost: number; // ended, with the end not observed 1 s after the kill
  backingOff: number; // size minus live during a failed-start backoff, else 0
}>;

// What a caller of emit() supplies; the coalescer sets `dropped`.
export type PendingEvent = Omit<ExecutorEvent, "dropped">;

const WINDOW_MS = 1000;
// One event of these kinds a second: a call-driven storm must not become a log storm.
const PER_CALL: ReadonlySet<string> = new Set([
  "start-failed",
  "executor-lost",
  "protocol-breach",
  "compose-stalled",
  "end-rerun",
  "reach-failed",
  "answer-too-large",
]);

// The default sink's one line (ruling 20).
export function formatEvent(e: ExecutorEvent): string {
  let line = `restact: ${e.kind} slot=${e.slot ?? "-"} correlation=${e.correlationId ?? "-"} classification=${e.classification}`;
  // Own properties only: nothing set on Object.prototype reaches the line.
  const pid = Object.hasOwn(e, "pid") ? e.pid : undefined;
  if (pid !== undefined && Number.isSafeInteger(pid) && pid > 0) line += ` pid=${pid}`;
  if (e.dropped > 0) line += ` dropped=${e.dropped}`;
  const fix = Object.hasOwn(e, "fix") ? e.fix : undefined;
  if (typeof fix === "string") line += `: ${fix}`;
  return line;
}

export type EmitterOptions = {
  onEvent?: (e: ExecutorEvent) => unknown;
  now: () => number;
  // Both absent: no timer is armed, and a held event goes out with the next event of its kind or with close().
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (t: unknown) => void;
};

// No field is optional, so none is read from Object.prototype.
type Window = { start: number; held: PendingEvent | undefined; count: number; timer: unknown };

export function createEmitter(given: EmitterOptions) {
  // Callers leave absent options off. With no prototype, the reads below find nothing on Object.prototype.
  const o: EmitterOptions = Object.assign(Object.create(null), given);
  const windows = new Map<string, Window>();

  const deliver = (p: PendingEvent, dropped: number) => {
    const e: ExecutorEvent = Object.freeze({ ...p, dropped });
    // The default sink speaks when nobody subscribed, and always for a security event.
    if (o.onEvent === undefined || e.security) {
      try {
        console.warn(formatEvent(e));
      } catch {
        // a console that throws must not touch a call
      }
    }
    if (o.onEvent === undefined) return;
    try {
      const r = o.onEvent(e);
      // An async subscriber's rejection must not become an unhandled rejection.
      if (r && typeof (r as PromiseLike<unknown>).then === "function")
        (r as PromiseLike<unknown>).then(undefined, () => {});
    } catch {
      // a subscriber that throws touches no call
    }
  };

  const release = (kind: string, w: Window) => {
    w.timer = undefined;
    const held = w.held;
    if (!held) return;
    const dropped = w.count - 1;
    w.held = undefined;
    w.count = 0;
    w.start = o.now();
    windows.set(kind, w);
    deliver(held, dropped);
  };

  return {
    emit(p: PendingEvent) {
      if (!PER_CALL.has(p.kind)) return deliver(p, 0);
      const t = o.now();
      const w = windows.get(p.kind);
      // workerd drops the timers of an ended request, so the clock, not the timer, reopens a window; the new event
      // then stands in for the held ones, which keeps one delivery per kind per second.
      if (!w || t - w.start >= WINDOW_MS) {
        if (w?.timer !== undefined) o.clearTimeout?.(w.timer);
        const dropped = w?.held ? w.count : 0;
        // A stale callback must find nothing to release.
        if (w) w.held = undefined;
        windows.set(p.kind, { start: t, held: undefined, count: 0, timer: undefined });
        return deliver(p, dropped);
      }
      // Inside the window: the newest replaces the held one, and it goes out when the window ends.
      w.held = p;
      w.count++;
      w.timer ??= o.setTimeout?.(() => release(p.kind, w), Math.max(0, w.start + WINDOW_MS - t));
    },
    // Held events go out, and no timer is left.
    close() {
      for (const [kind, w] of windows) {
        if (w.timer !== undefined) o.clearTimeout?.(w.timer);
        release(kind, w);
      }
      windows.clear();
    },
  };
}

import { problem } from "./problem.ts";
import type { MaybePromise } from "./types.ts";

// #240: the request deadline. One per request, fixed at fetch (or invoke) entry; the clock decides every admit and
// refuse, and the signal only tells stores and drivers to stop.

// The default and the bounds live here so a ruling changes one place.
export const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
// The largest delay a timer takes; past it Node fires the timer at once.
const MAX_TIMER_MS = 2 ** 31 - 1;

export function checkRequestTimeout(v: unknown): number {
  const ms = v === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : v;
  if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 1 || ms > MAX_TIMER_MS) {
    throw new TypeError(
      `createCore: requestTimeoutMs must be an integer from 1 to ${MAX_TIMER_MS}`,
    );
  }
  return ms;
}

// What a site gives its checks past a verb's limit (ADR 0049 section 6).
export function checkSiteCheckTime(v: unknown): number {
  const ms = v === undefined ? 0 : v;
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 0 || ms > 30_000) {
    throw new TypeError("createCore: siteCheckTimeMs must be an integer from 0 to 30000");
  }
  return ms;
}

// Thrown by the gate; every catch that would answer 503 asks the deadline first and answers 504.
export class RequestTimeout extends Error {
  constructor() {
    super("the request deadline passed");
  }
}

export const TIMEOUT_DETAIL = "the request ran out of time; writes it started may have landed";
export const requestTimeout = (headers: Record<string, string> = {}) =>
  problem(504, "timeout", headers, { detail: TIMEOUT_DETAIL });

// The answer when the deadline passes while the request body is still being read.
export const bodyTimeout = () => problem(408, "timeout");

export type GateOpts = { signal: AbortSignal };

// The options a store or driver is handed, `extra` included: reading `signal` is what makes one, and a callee may assign
// it as it would a plain property. Module-level so the accessor's closure holds only the deadline, never a frame's
// request or code, however long a callee keeps the object. Options go in through `extra`: a spread of the result reads
// the signal, and Object.assign onto it would call a setter some package left on Object.prototype and lose a limit.
export function signalOpts<T extends object = object>(
  dl: Pick<Deadline, "signal">,
  extra?: T,
): GateOpts & T {
  return {
    ...(extra as T),
    get signal() {
      return dl.signal;
    },
    set signal(v) {
      Object.defineProperty(this, "signal", {
        value: v,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
  };
}

export type Deadline = {
  readonly at: number;
  readonly signal: AbortSignal;
  left(): number;
  expired(): boolean;
  gate<T>(call: (o: GateOpts) => MaybePromise<T>): MaybePromise<T>;
  // Whether the signal has aborted, or would have, without making one. Unlike `expired`, it reads no clock.
  stopped(): boolean;
  // Runs `fn` when the signal would abort, without making one; returns the remover. A no-op once stopped.
  onAbort(fn: () => void): () => void;
  // For a composed frame: the same end and its own signal, aborted with this one or by `endComposed`. Once the call is
  // over, `done` leaves only the request's end to abort it. A driver that learns of this frame's end before its call
  // settles says so on `composer`, which ends the child the same way; anything but an AbortSignal is ignored.
  child(composer?: unknown): { dl: Deadline; done(): void };
  // This frame's driver call settled: the composed calls it started end, and a later one starts ended.
  endComposed(): void;
  // Called right before the frame's commit: from then only the request's end aborts it, not a composer's.
  committing(): void;
};

// Why a frame stopped: its signal's abort reason, built for the first signal that needs it and shared by every signal
// the same end aborts.
type Reason = () => DOMException;
const reasonOf = (message: string, name: string): Reason => {
  let made: DOMException | undefined;
  return () => {
    made ??= new DOMException(message, name);
    return made;
  };
};
type Abort = (why: Reason) => void;

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof (v as { then?: unknown } | null)?.then === "function";

const composerEndedReason = () => reasonOf("the invocation has ended", "AbortError");

// Taken from the prototypes, so a value a driver hands over cannot fake a signal or throw out of a call.
const abortedGet = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
const { addEventListener, removeEventListener } = EventTarget.prototype;
// Whether a real AbortSignal has aborted; undefined for any other value.
const abortedState = (s: unknown): boolean | undefined => {
  try {
    return abortedGet?.call(s) as boolean | undefined;
  } catch {
    return undefined;
  }
};

// Links are held in sets, so a commit that has started, or a call that is over, can move to the request's own set:
// `requestOnly` holds the composed frames that only the request's end may still abort.
function frameDeadline(at: number, requestOnly: Set<Abort>, siblings?: Set<Abort>) {
  // The controller is built only for a holder that reads the signal: an abort nobody can see is not worth its cost.
  let ctl: AbortController | undefined;
  let ended: Reason | undefined;
  const waiters = new Set<() => void>();
  const links = new Set<Abort>();
  let composerEnded: Reason | undefined;
  const endLinks = (why: Reason) => {
    for (const end of links) end(why);
    links.clear();
  };
  const abort: Abort = (why) => {
    if (!ended) {
      ended = why;
      // Only while no signal was read: its first read makes them its listeners.
      for (const fn of waiters) fn();
      waiters.clear();
      // A read signal is always aborted, listened to or not: a holder can poll it or follow it through AbortSignal.any
      // or fetch, which no listener count shows.
      ctl?.abort(why());
    }
    endLinks(ended);
  };
  // A timer can fire a hair before the clock reads `at`, so an abort counts as passed. So does the request's end: a
  // step an orphaned import starts after the answer is refused as late.
  const expired = () => ended !== undefined || performance.now() >= at;
  const dl: Deadline = {
    at,
    get signal() {
      if (!ctl) {
        ctl = new AbortController();
        if (ended) ctl.abort(ended());
        else {
          // Listeners from here on, in the order they came, so each runs with the signal already aborted.
          for (const fn of waiters) ctl.signal.addEventListener("abort", fn, { once: true });
          waiters.clear();
        }
      }
      return ctl.signal;
    },
    left: () => at - performance.now(),
    expired,
    stopped: () => ended !== undefined,
    onAbort(fn) {
      if (ended) return () => {};
      if (ctl) ctl.signal.addEventListener("abort", fn, { once: true });
      else waiters.add(fn);
      return () => {
        waiters.delete(fn);
        ctl?.signal.removeEventListener("abort", fn);
      };
    },
    child(composer) {
      const child = frameDeadline(at, requestOnly, links);
      const state = abortedState(composer);
      const over = ended ?? composerEnded ?? (state ? composerEndedReason() : undefined);
      let unlisten = () => {};
      if (over !== undefined) child.abort(over);
      else {
        links.add(child.abort);
        if (state === false) {
          const source = composer as AbortSignal;
          // A commit that started has left `links`, so this does not cut it.
          const onAbort = () => {
            if (links.delete(child.abort)) child.abort(composerEndedReason());
          };
          addEventListener.call(source, "abort", onAbort, { once: true });
          unlisten = () => removeEventListener.call(source, "abort", onAbort);
        }
      }
      return {
        dl: child.dl,
        // A call that is over may have left imports in flight, which the request's end still stops.
        done() {
          unlisten();
          if (links.delete(child.abort)) requestOnly.add(child.abort);
        },
      };
    },
    endComposed() {
      composerEnded ??= composerEndedReason();
      endLinks(composerEnded);
    },
    committing() {
      // The request's own frame has no link, and an ended one has lost it.
      if (siblings?.delete(abort)) requestOnly.add(abort);
    },
    gate<T>(call: (o: GateOpts) => MaybePromise<T>): MaybePromise<T> {
      if (expired()) throw new RequestTimeout();
      const v = call(signalOpts(dl));
      if (!isThenable(v)) return v;
      return new Promise<T>((resolve, reject) => {
        const remove = dl.onAbort(() => reject(new RequestTimeout()));
        // The losing promise's rejection is handled here, so it is never unhandled.
        Promise.resolve(v as PromiseLike<T>).then(
          (x) => {
            remove();
            if (expired()) reject(new RequestTimeout());
            else resolve(x);
          },
          (e: unknown) => {
            remove();
            reject(expired() ? new RequestTimeout() : e);
          },
        );
      });
    },
  };
  return { dl, abort };
}

export function startDeadline(ms: number): { dl: Deadline; done: () => void } {
  const requestOnly = new Set<Abort>();
  const { dl, abort } = frameDeadline(performance.now() + ms, requestOnly);
  const end = (why: Reason) => {
    abort(why);
    for (const stop of requestOnly) stop(why);
    requestOnly.clear();
  };
  // A plain timer, not AbortSignal.timeout, so mocked timers can drive it.
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(
    () => end(reasonOf("the request timed out", "TimeoutError")),
    ms,
  );
  // The request's end aborts what is still in flight for it (an import a verb started and did not wait for), so no
  // store call or driver outlives the answer; not a TimeoutError, since the deadline did not pass.
  const done = () => {
    clearTimeout(timer);
    // On Node a cleared timer still holds the async context it was set in, and a site check that keeps its result
    // reaches this scope through `done`.
    timer = undefined;
    end(reasonOf("the request ended", "AbortError"));
  };
  return { dl, done };
}

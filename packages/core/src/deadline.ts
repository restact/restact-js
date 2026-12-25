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

export type Deadline = {
  readonly at: number;
  readonly signal: AbortSignal;
  left(): number;
  expired(): boolean;
  gate<T>(call: (o: GateOpts) => MaybePromise<T>): MaybePromise<T>;
};

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof (v as { then?: unknown } | null)?.then === "function";

export function startDeadline(ms: number): { dl: Deadline; done: () => void } {
  const at = performance.now() + ms;
  const ctl = new AbortController();
  // A plain timer, not AbortSignal.timeout, so mocked timers can drive it.
  const timer = setTimeout(
    () => ctl.abort(new DOMException("the request timed out", "TimeoutError")),
    ms,
  );
  const signal = ctl.signal;
  // A timer can fire a hair before the clock reads `at`, so an abort counts as passed. So does the request's end: a
  // step an orphaned import starts after the answer is refused as late.
  const expired = () => signal.aborted || performance.now() >= at;
  const dl: Deadline = {
    at,
    signal,
    left: () => at - performance.now(),
    expired,
    gate<T>(call: (o: GateOpts) => MaybePromise<T>): MaybePromise<T> {
      if (expired()) throw new RequestTimeout();
      const v = call({ signal });
      if (!isThenable(v)) return v;
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new RequestTimeout());
        signal.addEventListener("abort", onAbort, { once: true });
        // The losing promise's rejection is handled here, so it is never unhandled.
        Promise.resolve(v as PromiseLike<T>).then(
          (x) => {
            signal.removeEventListener("abort", onAbort);
            if (expired()) reject(new RequestTimeout());
            else resolve(x);
          },
          (e: unknown) => {
            signal.removeEventListener("abort", onAbort);
            reject(expired() ? new RequestTimeout() : e);
          },
        );
      });
    },
  };
  // The request's end aborts what is still in flight for it (an import a verb started and did not wait for), so no
  // store call or driver outlives the answer; not a TimeoutError, since the deadline did not pass.
  const done = () => {
    clearTimeout(timer);
    ctl.abort(new DOMException("the request ended", "AbortError"));
  };
  return { dl, done };
}

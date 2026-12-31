// The external front's connect backoff (ADR 0042 section 3, R11): 1 s doubling to 5 s. It arms no timer: a call asks
// admit() and the clock decides. A failure counts once per epoch, so calls that were in flight together move one step.
import type { PendingEvent } from "../events.ts";
import type { ConnectBackoff } from "./call.ts";

export const CONNECT_STEPS_MS = [1_000, 2_000, 4_000, 5_000] as const; // the last repeats

export function createConnectBackoff(o: {
  now: () => number;
  emit: (e: PendingEvent) => void;
}): ConnectBackoff {
  let failures = 0;
  let until = 0;
  let epoch = 0;
  const event = (kind: "backoff-entered" | "backoff-left"): void => {
    try {
      o.emit({ kind, slot: null, correlationId: null, classification: "connect", security: false });
    } catch {
      // an event sink that throws touches no call
    }
  };
  return {
    admit() {
      const left = until - o.now();
      if (left > 0) return { k: "blocked", retryAfterMs: left };
      return { k: "go", token: epoch };
    },
    failed(token) {
      if (token !== epoch) {
        const left = until - o.now();
        return left > 0 ? left : CONNECT_STEPS_MS[0];
      }
      const step = CONNECT_STEPS_MS[Math.min(failures, CONNECT_STEPS_MS.length - 1)] as number;
      failures++;
      until = o.now() + step;
      epoch++;
      if (failures === 1) event("backoff-entered");
      return step;
    },
    connected(token) {
      if (token !== epoch || failures === 0) return;
      failures = 0;
      event("backoff-left");
    },
  };
}

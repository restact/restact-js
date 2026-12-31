// How a Dynamic Workers child forwards its log lines to the front and waits for them (ADR 0026 section 5): shared by the
// js and wr children so the bounded wait has one home. No node: imports.
import type { LogEntry } from "../stubs.ts";

// How long the end of a call waits for its log lines to be received before it returns anyway.
export const LOG_FLUSH_MS = 250;

export function forwardLogs(fwd: { log(line: unknown): unknown }) {
  const logged: Promise<void>[] = [];
  return {
    sink(e: LogEntry): void {
      // Not returned: on workerd it is an RPC promise, and the sink's own result is never read. Kept here so the
      // lines can be waited for below; both handlers, as an RPC promise's then() throws without them.
      const r: unknown = fwd.log(e);
      if (r && typeof (r as PromiseLike<unknown>).then === "function")
        logged.push(
          new Promise<void>((res) => {
            (r as PromiseLike<unknown>).then(
              () => res(),
              () => res(),
            );
          }),
        );
    },
    // A log call that is only sent is not yet received: without this the front can see the result first. The wait is
    // bounded by a timer that only limits how long the child waits for log acks; it decides no outcome, and guest code
    // cannot reach it. A log that never settles must not hold the call.
    async flush(): Promise<void> {
      if (logged.length === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(logged),
        new Promise<void>((res) => {
          timer = setTimeout(res, LOG_FLUSH_MS);
        }),
      ]);
      clearTimeout(timer);
    },
  };
}

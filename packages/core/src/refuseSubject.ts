import type { Deadline } from "./deadline.ts";

// The host's answer about one person (ADR 0051). "unknown" is a throw, a rejection, a value that is not a boolean, or no
// answer before the deadline: nothing goes on with it.
export type AskRefused = (sub: string, dl: Deadline) => Promise<"no" | "refused" | "unknown">;

const NO_ANSWER =
  "restact: refuseSubject gave no usable answer: it must return true or false, or a promise of one, in time; its error is not logged";

// The one question both places ask. Asked each time and never kept.
export function askRefused(
  refuse: (sub: string) => boolean | Promise<boolean>,
  note: (line: string) => void,
): AskRefused {
  return async (sub, dl) => {
    let v: unknown;
    let asked = false;
    try {
      v = await dl.gate(() => {
        asked = true;
        return refuse(sub);
      });
    } catch {
      v = undefined;
    }
    if (typeof v === "boolean") return v ? "refused" : "no";
    // Not the function's fault when it was never called, or when the request ended before it could answer.
    const ended =
      dl.signal.aborted && (dl.signal.reason as Error | undefined)?.name !== "TimeoutError";
    if (asked && !ended) note(NO_ANSWER);
    return "unknown";
  };
}

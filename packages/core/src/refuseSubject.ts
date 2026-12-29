import type { Deadline } from "./deadline.ts";

// The host's answer about one person (ADR 0051). "unknown" is a throw, a rejection, a value that is not a boolean, or no
// answer before the deadline: nothing goes on with it.
// `until` is when the asking verb's own time ends, where that is before the request's.
export type AskRefused = (
  sub: string,
  dl: Deadline,
  until?: number,
) => Promise<"no" | "refused" | "unknown">;

const NO_ANSWER =
  "restact: refuseSubject gave no usable answer: it must return true or false, or a promise of one, in time; its error is not logged";

// The one question both places ask. Asked each time and never kept.
export function askRefused(
  refuse: (sub: string) => boolean | Promise<boolean>,
  note: (line: string) => void,
): AskRefused {
  return async (sub, dl, until = dl.at) => {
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
    // Not the function's fault when it was never called, or when the request ended while it still had time. A calling verb
    // that runs out of time ends the request too, so the reason alone does not tell.
    const ended =
      dl.signal.aborted &&
      (dl.signal.reason as Error | undefined)?.name !== "TimeoutError" &&
      performance.now() < until;
    if (asked && !ended) note(NO_ANSWER);
    return "unknown";
  };
}

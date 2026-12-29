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
    try {
      v = await dl.gate(() => refuse(sub));
    } catch {
      v = undefined;
    }
    if (typeof v === "boolean") return v ? "refused" : "no";
    note(NO_ANSWER);
    return "unknown";
  };
}

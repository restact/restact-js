// The forwarding mode's types and the refused reasons (ADR 0042 section 10). A leaf: the scheduler and dispatch import it,
// and neither may reach src/process or src/external/wire.ts, which the entries must stay out of.
import type { Reply } from "./dispatch.ts";

export type LogLine = { stream: "log" | "stderr"; level?: string; line: string };
export type Forwarder = (iface: string, fn: string, args: readonly unknown[]) => Promise<Reply>;
export type Forwarding = {
  forward: Forwarder;
  rawLog: (line: LogLine) => void;
  log: boolean; // whether the call has a sink; false asks the executor for no lines
};

export const REFUSED_REASONS = [
  "closed",
  "queue-full",
  "backoff",
  "child-start-failed",
  "operator",
  "bad-job",
  "parent-ended",
] as const;
export type RefusedReason = (typeof REFUSED_REASONS)[number];
export type UnavailableReason = Exclude<RefusedReason, "bad-job">;

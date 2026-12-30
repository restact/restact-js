// The external front's fixed texts (ADR 0042 section 8). Each is the front's own wording: nothing the server sent is
// ever part of one. A text that starts with "operator: " is the core's operator case (no Retry-After).
import type { RefusedReason } from "./wire.ts";

export const CONNECT_FAILED = "the executor server did not answer the connection, and nothing ran";
export const SERVER_FULL = "the executor server is at its maxConnections, and nothing ran";
export const BAD_HELLO = "the executor server sent a malformed hello, and nothing ran";
export const BACKING_OFF =
  "the executor server could not be reached; the front waits before it connects again, and nothing ran";
export const CLOSED = "the external executor driver is closed, and nothing ran";
export const SERVER_CHANGED =
  "operator: the executor server's pinned facts changed since this front started, and nothing ran";
export const SERVER_CHANGED_FIX =
  "restart the front, start the server with its former options, or rebuild the Worker bundle";
export const OPERATOR_FIX =
  "the executor server's pool needs its operator (every slot lost, or a helper that cannot start): read the server's log, then restart the executor server";
export const BAD_JOB_FIX =
  "the server rejected the job this front built: check that both halves run one @restact/runner version, then report it";
export const ANSWER_TOO_LARGE_FIX =
  "an import's answer may hold at most 65,536 list items and 64 MiB: have the verb ask for less at once, such as a smaller page";
export const REFUSED_TEXT: Readonly<Record<RefusedReason, string>> = {
  closed: "the executor server is closing, and nothing ran",
  "queue-full": "the executor server's pool queue is full, and nothing ran",
  backoff: "the executor server's pool is backing off after failed starts, and nothing ran",
  "child-start-failed": "the executor server's pool could not start a child, and nothing ran",
  operator: "operator: " + OPERATOR_FIX,
  "bad-job": "operator: the executor server rejected the job this front built, and nothing ran",
  "parent-ended":
    "the frame that composed this call has ended on the executor server, and nothing ran",
};

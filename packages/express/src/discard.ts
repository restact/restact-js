import type { IncomingMessage } from "node:http";

// Once the handler settles, the rest of an unread body is drained, so a client that stops uploading on an early
// answer (415, 413) still gets it. Bounded: past 64 MiB or 500 ms the socket is destroyed, never req ended by hand,
// so no reader of req sees a cut body as complete. Node closes sooner once an answer that closeUnread marked is written.
const DISCARD_MS = 500;
const DISCARD_BYTES = 64 * 1024 * 1024;

// `ms` and `bytes` are parameters only so a test can drive each bound alone.
export function discard(req: IncomingMessage, ms = DISCARD_MS, bytes = DISCARD_BYTES): void {
  req.resume();
  // The parser has the whole body; what is left is buffered and drains at once.
  if (req.complete) return;
  let n = 0;
  const stop = () => {
    clearTimeout(timer);
    req.off("data", count).off("end", stop).off("close", stop);
  };
  const cut = () => {
    stop();
    req.socket.destroy();
  };
  const count = (d: Uint8Array) => {
    n += d.length;
    if (n > bytes) cut();
  };
  const timer = setTimeout(cut, ms);
  timer.unref();
  req.on("data", count).on("end", stop).on("close", stop);
}

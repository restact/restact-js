// The external executor's message stream (ADR 0042 sections 2 and 9). Frames travel as binary WebSocket messages of at
// most 1 MiB. The peer is hostile, so the classifier never throws, and each phase accepts only the tags that phase may
// carry, each at its own whole-frame cap, checked at the frame's ninth header byte before any body byte is kept.
// No node: import.
import type { RawFrame } from "../process/reader.ts";
import { createFrameReader } from "../process/reader.ts";
import { CAP, REUSED, TAGS } from "./wire.ts";

export const MAX_MESSAGE_BYTES = 1_048_576;
export type MessageBreach = "text-message" | "message-too-large" | "not-binary";

export function messageBytes(
  data: unknown,
): { k: "bytes"; bytes: Uint8Array } | { k: "breach"; why: MessageBreach } {
  // Every read can run hostile code (a Proxy, a getter), so any throw is a not-binary breach.
  try {
    if (typeof data === "string") return { k: "breach", why: "text-message" };
    if (!(data instanceof ArrayBuffer)) return { k: "breach", why: "not-binary" };
    if (data.byteLength > MAX_MESSAGE_BYTES) return { k: "breach", why: "message-too-large" };
    return { k: "bytes", bytes: new Uint8Array(data.slice(0)) };
  } catch {
    return { k: "breach", why: "not-binary" };
  }
}

export function cutMessages(bytes: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += MAX_MESSAGE_BYTES)
    out.push(bytes.subarray(at, Math.min(bytes.length, at + MAX_MESSAGE_BYTES)));
  return out;
}

export type Phase = "front-hello" | "front-call" | "server-job" | "server-result";

const CAPS: Readonly<Record<Phase, Readonly<Record<number, number>>>> = {
  "front-hello": { [TAGS.hello]: CAP.hello, [TAGS.refused]: CAP.refused },
  "front-call": {
    [REUSED.call]: CAP.call,
    [REUSED.log]: CAP.log,
    [REUSED.done]: CAP.done,
    [TAGS.refused]: CAP.refused,
  },
  "server-job": { [TAGS.job]: CAP.job },
  "server-result": { [REUSED.result]: CAP.result },
};

export function capFor(phase: Phase): (type: number) => number {
  const table = CAPS[phase];
  return (type) => table[type] ?? 0;
}

export type StreamRead =
  | { k: "frame"; frame: RawFrame }
  | { k: "more" }
  | {
      k: "breach";
      why: "over-cap" | "bad-frame-type" | "bad-frame";
      type?: number;
    };
export type StreamReader = {
  push(bytes: Uint8Array): void;
  next(): StreamRead;
  end(): StreamRead;
  setPhase(p: Phase): void;
  close(): void;
  readonly allocated: number;
};

export function createStreamReader(phase: Phase): StreamReader {
  let current = phase;
  const reader = createFrameReader({ capOf: (t) => capFor(current)(t) });
  const map = (r: ReturnType<typeof reader.next>): StreamRead => {
    if (r.k === "over-cap") {
      // A tag the phase gives no cap is the wrong frame, not a big one.
      if (r.type !== undefined && capFor(current)(r.type) === 0)
        return { k: "breach", why: "bad-frame-type", type: r.type };
      return r.type === undefined
        ? { k: "breach", why: "over-cap" }
        : { k: "breach", why: "over-cap", type: r.type };
    }
    return r;
  };
  return {
    push: (b) => reader.push(b),
    next: () => map(reader.next()),
    end: () => map(reader.end()),
    setPhase(p) {
      current = p;
    },
    close: () => reader.close(),
    get allocated() {
      return reader.allocated;
    },
  };
}

// The external executor's message stream (ADR 0042 sections 2 and 9). Frames travel as binary WebSocket messages of at
// most 1 MiB. The peer is hostile, so the classifier never throws, and each phase accepts only the tags that phase may
// carry, each at its own whole-frame cap, checked at the frame's ninth header byte before any body byte is kept.
// No node: import.
import type { RawFrame } from "../process/reader.ts";
import { createFrameReader } from "../process/reader.ts";
import { CAP, REUSED, TAGS } from "./wire.ts";

export const MAX_MESSAGE_BYTES = 1_048_576;
export type MessageBreach = "text-message" | "message-too-large" | "not-binary";

// Captured once so a hostile value's own properties are never consulted.
const byteLengthOf = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")
  ?.get as () => number;
const sliceOf = ArrayBuffer.prototype.slice;

export function messageBytes(
  data: unknown,
): { k: "bytes"; bytes: Uint8Array } | { k: "breach"; why: MessageBreach } {
  // Every read can run hostile code (a Proxy, a getter), so any throw is a not-binary breach.
  try {
    if (typeof data === "string") return { k: "breach", why: "text-message" };
    // The prototype getter throws unless data is a real ArrayBuffer, which a Proxy or a subclass spoof cannot fake.
    const length = Reflect.apply(byteLengthOf, data, []) as number;
    if (length > MAX_MESSAGE_BYTES) return { k: "breach", why: "message-too-large" };
    return { k: "bytes", bytes: new Uint8Array(Reflect.apply(sliceOf, data, [0]) as ArrayBuffer) };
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

export type Phase = "front-hello" | "front-call" | "server-job" | "server-idle" | "server-result";

// Null-prototype tables so no Object.prototype entry counts as a tag.
const table = (o: Record<number, number>): Readonly<Record<number, number>> =>
  Object.assign(Object.create(null) as Record<number, number>, o);
const CAPS: Readonly<Record<Phase, Readonly<Record<number, number>>>> = {
  "front-hello": table({ [TAGS.hello]: CAP.hello, [TAGS.refused]: CAP.refused }),
  "front-call": table({
    [REUSED.call]: CAP.call,
    [REUSED.log]: CAP.log,
    [REUSED.done]: CAP.done,
    [TAGS.refused]: CAP.refused,
  }),
  "server-job": table({ [TAGS.job]: CAP.job }),
  "server-idle": table({}), // a job runs and no call is outstanding: the client has nothing to say
  "server-result": table({ [REUSED.result]: CAP.result }),
};

export function capFor(phase: Phase): (type: number) => number {
  const caps = CAPS[phase];
  return (type) => caps[type] ?? 0;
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
  // The first breach is final: a stopped reader repeats it, whatever the phase becomes.
  let latched: StreamRead | undefined;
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
  const latch = (r: StreamRead): StreamRead => {
    if (latched !== undefined) return latched;
    if (r.k === "breach") latched = r;
    return r;
  };
  return {
    push: (b) => reader.push(b),
    next: () => latch(map(reader.next())),
    end: () => latch(map(reader.end())),
    setPhase(p) {
      current = p;
    },
    close: () => reader.close(),
    get allocated() {
      return reader.allocated;
    },
  };
}

// The two sessions of the process executor's channel (ADR 0024 section 3). The host's reads a child's frames: the hello
// first, then calls, logs and the outcome as the messages dispatch.accept takes, and writes the replies. The child's
// reads the job and the replies. Every bad input is a result value, never a throw; once a session has faulted it repeats
// that result and reads nothing more. The caller's rule: after each push, call next() until it returns more or a terminal
// result; a terminal result closes the reader, so buffered and allocated read 0 and later pushes are dropped.
import type { Reply } from "../dispatch.ts";
import {
  type ChildMessage,
  decodeFromChild,
  decodeFromHost,
  type Encoded,
  encodeJob,
  encodeResult,
  FROM_CHILD,
  type Limits,
  OVER_CAP_TEXT,
  PROTOCOL_VERSION,
  type WireJob,
} from "./frames.ts";
import { createFrameReader, type RawFrame, type ReadResult } from "./reader.ts";
import type { CodecBreach } from "./wire.ts";

export type NotStarted =
  | "protocol-version"
  | "runner-pin"
  | "integrity-digest" // the hello differs from the host
  | "gen-hash"
  | "child-setup" // the child's error frame
  | "over-cap"
  | CodecBreach; // a fault before the hello
export type FromChild =
  | { k: "more" }
  | { k: "ready"; pid: number }
  | { k: "not-started"; why: NotStarted }
  | { k: "message"; m: ChildMessage }
  | { k: "breach"; why: CodecBreach };
export type HostChannel = {
  push(chunk: Uint8Array): void;
  next(): FromChild;
  job(j: WireJob): Encoded;
  reply(
    id: number,
    r: Reply,
  ): { bytes: Uint8Array; fellBack: null | "type" | "over-cap" | "no-call" };
  // The reader's own counts: bytes pushed and not returned in a frame, and the bytes of the buffers it owns.
  readonly buffered: number;
  readonly allocated: number;
};

// The one message an oversize frame becomes: dispatch takes it by its state (memory-limit with a job and no request out,
// a breach otherwise).
function overCapDone(): ChildMessage {
  const error = Object.create(null) as { code: string; message: string; minted: boolean };
  error.code = "memory-limit";
  error.message = OVER_CAP_TEXT;
  error.minted = true;
  const outcome = Object.create(null) as { ok: boolean; error: unknown };
  outcome.ok = false;
  outcome.error = error;
  const m = Object.create(null) as { t: "done"; outcome: unknown; stray: false };
  m.t = "done";
  m.outcome = outcome;
  m.stray = false;
  return m;
}

export function createHostChannel(o: { pin: string; integrity: string } & Limits): HostChannel {
  const limits: Limits = {};
  if (o.maxFrameBytes !== undefined) limits.maxFrameBytes = o.maxFrameBytes;
  if (o.maxItems !== undefined) limits.maxItems = o.maxItems;
  const reader = createFrameReader(limits);
  let started = false;
  let final: FromChild | undefined;
  // An oversize frame after the hello yields one message; nothing follows it.
  let capped = false;
  let last: { id: number; iface: string; fn: string } | undefined;

  // A session that is final or capped reads nothing more, so what the reader holds is released with it.
  const end = (r: FromChild): FromChild => {
    final = r;
    reader.close();
    return r;
  };
  const fail = (why: CodecBreach): FromChild =>
    end(started ? { k: "breach", why } : { k: "not-started", why });
  const cap = (): FromChild => {
    capped = true;
    reader.close();
    return { k: "message", m: overCapDone() };
  };

  const first = (f: RawFrame): FromChild => {
    // Only a hello or an error opens a session; the type decides before any field is read.
    if (f.type !== FROM_CHILD.hello && f.type !== FROM_CHILD.error) return fail("bad-frame-type");
    const d = decodeFromChild(f, limits);
    switch (d.k) {
      case "hello": {
        let why: NotStarted | undefined;
        if (d.version !== PROTOCOL_VERSION) why = "protocol-version";
        else if (d.pin !== o.pin) why = "runner-pin";
        else if (d.integrity !== o.integrity) why = "integrity-digest";
        if (why !== undefined) return end({ k: "not-started", why });
        started = true;
        return { k: "ready", pid: d.pid as number };
      }
      case "start-error":
        return end({
          k: "not-started",
          why: d.reason === "integrity" ? "gen-hash" : "child-setup",
        });
      case "breach":
        return fail(d.why);
      case "over-cap":
        return end({ k: "not-started", why: "over-cap" });
      default:
        return fail("bad-frame-type");
    }
  };

  const later = (f: RawFrame): FromChild => {
    const d = decodeFromChild(f, limits);
    switch (d.k) {
      case "message":
        if (d.m.t === "bridge") last = { id: d.m.id, iface: d.m.iface, fn: d.m.fn };
        return { k: "message", m: d.m };
      case "breach":
        return fail(d.why);
      case "over-cap":
        return cap();
      // A second hello or an error frame is out of place.
      default:
        return fail("bad-frame-type");
    }
  };

  return {
    push(chunk) {
      if (final === undefined && !capped) reader.push(chunk);
    },
    next(): FromChild {
      if (final !== undefined) return final;
      if (capped) return { k: "more" };
      const r: ReadResult = reader.next();
      switch (r.k) {
        case "more":
          return r;
        case "over-cap":
          return started ? cap() : end({ k: "not-started", why: "over-cap" });
        case "breach":
          return fail(r.why);
        default:
          return started ? later(r.frame) : first(r.frame);
      }
    },
    job: (j) => encodeJob(j, limits),
    get buffered(): number {
      return reader.buffered;
    },
    get allocated(): number {
      return reader.allocated;
    },
    reply(id, r) {
      if (last === undefined || last.id !== id) {
        // A frame with a valid id for the host result; any other id is not one this channel has seen.
        const safe = Number.isInteger(id) && id >= 0 && id <= 0xffffffff ? id : 0;
        return { bytes: encodeResult(safe, { k: "host" }, "", "").bytes, fellBack: "no-call" };
      }
      return encodeResult(id, r, last.iface, last.fn, limits);
    },
  };
}

export type FromHost =
  | { k: "more" }
  | { k: "job"; job: WireJob }
  | { k: "result"; reply: Reply }
  | { k: "fail"; why: CodecBreach | "over-cap" | "unexpected" };
export type ChildChannel = {
  push(chunk: Uint8Array): void;
  next(expect: { k: "job" } | { k: "result"; id: number; iface: string; fn: string }): FromHost;
  readonly buffered: number;
  readonly allocated: number;
};

// The host is trusted, so there is no item cap; the frame cap and the order checks stay. The caller's rule: after each
// push, call next() until it returns more or a terminal result.
export function createChildChannel(l: Limits = {}): ChildChannel {
  const reader = createFrameReader(
    l.maxFrameBytes === undefined ? {} : { maxFrameBytes: l.maxFrameBytes },
  );
  let final: FromHost | undefined;
  const stop = (why: CodecBreach | "over-cap" | "unexpected"): FromHost => {
    final = { k: "fail", why };
    reader.close();
    return final;
  };
  return {
    push(chunk) {
      if (final === undefined) reader.push(chunk);
    },
    get buffered(): number {
      return reader.buffered;
    },
    get allocated(): number {
      return reader.allocated;
    },
    next(expect): FromHost {
      if (final !== undefined) return final;
      const r = reader.next();
      switch (r.k) {
        case "more":
          return r;
        case "over-cap":
          return stop("over-cap");
        case "breach":
          return stop(r.why);
        default: {
          const d = decodeFromHost(r.frame, expect, l);
          switch (d.k) {
            case "job":
              return d;
            case "result":
              return d;
            case "breach":
              return stop(d.why);
            case "over-cap":
              return stop("over-cap");
            default:
              return stop("unexpected");
          }
        }
      }
    },
  };
}

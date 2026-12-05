// The sessions of the process executor's channel (ADR 0024 section 3). The host's job session reads a child's frames: the
// hello first, then calls, logs and the outcome as the messages dispatch.accept takes, and writes the replies. The host's
// proof session reads a canary's frames: the hello, then the one report each probe asks for. The child's session reads the
// job and the replies, or the probes. Every bad input is a result value, never a throw; once a session has faulted it repeats
// that result and reads nothing more. The caller's rule: after each push, call next() until it returns more or a terminal
// result; a terminal result closes the reader, so buffered and allocated read 0 and later pushes are dropped.
import type { Reply } from "../dispatch.ts";
import {
  type ChildMessage,
  checkLimits,
  decodeFromChild,
  decodeFromHost,
  decodeReport,
  type Encoded,
  encodeJob,
  encodeProbe,
  encodeResult,
  FROM_CHILD,
  type Limits,
  MAX_FRAME_BYTES,
  MAX_LIST_ITEMS,
  OVER_CAP_TEXT,
  PROOF_MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  type Probe,
  type Report,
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

// The first frame of either host-side session: only a hello or an error frame opens one, and the type decides before any
// field is read. A frame that does not open it ends it as not-started.
function openSession(
  f: RawFrame,
  o: { pin: string; integrity: string },
  limits: Limits,
): { k: "ready"; pid: number } | { k: "not-started"; why: NotStarted } {
  if (f.type !== FROM_CHILD.hello && f.type !== FROM_CHILD.error)
    return { k: "not-started", why: "bad-frame-type" };
  const d = decodeFromChild(f, limits);
  switch (d.k) {
    case "hello": {
      let why: NotStarted | undefined;
      if (d.version !== PROTOCOL_VERSION) why = "protocol-version";
      else if (d.pin !== o.pin) why = "runner-pin";
      else if (d.integrity !== o.integrity) why = "integrity-digest";
      return why === undefined ? { k: "ready", pid: d.pid as number } : { k: "not-started", why };
    }
    case "start-error":
      return { k: "not-started", why: d.reason === "integrity" ? "gen-hash" : "child-setup" };
    case "breach":
      return { k: "not-started", why: d.why };
    case "over-cap":
      return { k: "not-started", why: "over-cap" };
    default:
      return { k: "not-started", why: "bad-frame-type" };
  }
}

export function createHostChannel(o: { pin: string; integrity: string } & Limits): HostChannel {
  checkLimits(o, { maxFrameBytes: MAX_FRAME_BYTES, maxItems: MAX_LIST_ITEMS });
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
    const s = openSession(f, o, limits);
    if (s.k === "not-started") return end(s);
    started = true;
    return s;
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

export type FromCanary =
  | { k: "more" }
  | { k: "ready"; pid: number }
  | { k: "not-started"; why: NotStarted }
  | { k: "report"; r: Report }
  | { k: "breach"; why: CodecBreach };
const ANSWER: Record<Probe["k"], Report["k"] | undefined> = {
  grow: "grown",
  ping: "pong",
  report: "state",
  loop: undefined,
};
// "outstanding": an earlier answer is still due. "closed": the session has ended or a loop probe was sent.
export type ProbeResult = Encoded | { ok: false; why: "outstanding" | "closed" };
export type ProofChannel = {
  push(chunk: Uint8Array): void;
  // After the hello, exactly one report of the kind the outstanding probe asks for is accepted; any other frame is a breach.
  next(): FromCanary;
  // Writes nothing and returns "closed" once the session has ended or a loop was sent, "outstanding" while an answer is due.
  probe(p: Probe): ProbeResult;
  readonly buffered: number;
  readonly allocated: number;
};

// The host's session with a canary: the hello, then the reports the host asked for. A report is not terminal; a breach
// is, and releases the reader. After the hello an oversize frame is a breach, since there is no job to blame it on.
export function createProofChannel(o: { pin: string; integrity: string } & Limits): ProofChannel {
  // A canary is hostile, so the cap covers the whole session, the hello included; a caller may only lower it.
  checkLimits(o, { maxFrameBytes: PROOF_MAX_FRAME_BYTES, maxItems: MAX_LIST_ITEMS });
  const limits: Limits = { maxFrameBytes: o.maxFrameBytes ?? PROOF_MAX_FRAME_BYTES };
  if (o.maxItems !== undefined) limits.maxItems = o.maxItems;
  const reader = createFrameReader(limits);
  let started = false;
  let final: FromCanary | undefined;
  // The kind of report that answers the outstanding probe; none while no answer is due (a loop has no answer).
  let expected: Report["k"] | undefined;
  // A loop has no answer and the canary never reads again, so no probe follows it.
  let looped = false;
  const end = (r: FromCanary): FromCanary => {
    final = r;
    expected = undefined;
    reader.close();
    return r;
  };
  const fail = (why: CodecBreach): FromCanary =>
    end(started ? { k: "breach", why } : { k: "not-started", why });
  return {
    push(chunk) {
      if (final === undefined) reader.push(chunk);
    },
    probe(p) {
      if (final !== undefined || looped) return { ok: false, why: "closed" };
      if (expected !== undefined) return { ok: false, why: "outstanding" };
      const e = encodeProbe(p, limits);
      // A probe is accepted before the hello: the hello is read first and does not use the expectation.
      if (e.ok) {
        expected = ANSWER[p.k];
        if (p.k === "loop") looped = true;
      }
      return e;
    },
    get buffered(): number {
      return reader.buffered;
    },
    get allocated(): number {
      return reader.allocated;
    },
    next(): FromCanary {
      if (final !== undefined) return final;
      const r: ReadResult = reader.next();
      switch (r.k) {
        case "more":
          return r;
        case "over-cap":
          return started ? fail("bad-frame") : end({ k: "not-started", why: "over-cap" });
        case "breach":
          return fail(r.why);
        default: {
          if (!started) {
            const s = openSession(r.frame, o, limits);
            if (s.k === "not-started") return end(s);
            started = true;
            return s;
          }
          // A report with no probe outstanding, or a second one, is out of place.
          if (expected === undefined) return fail("bad-frame-type");
          const d = decodeReport(r.frame, expected, limits);
          switch (d.k) {
            case "report":
              expected = undefined;
              return d;
            case "breach":
              return fail(d.why);
            default:
              return fail("bad-frame");
          }
        }
      }
    },
  };
}

export type FromHost =
  | { k: "more" }
  | { k: "job"; job: WireJob }
  | { k: "probe"; probe: Probe }
  | { k: "result"; reply: Reply }
  | { k: "fail"; why: CodecBreach | "over-cap" | "unexpected" };
export type ChildChannel = {
  push(chunk: Uint8Array): void;
  next(
    expect:
      | { k: "first" }
      | { k: "probe" }
      | { k: "job" }
      | { k: "result"; id: number; iface: string; fn: string },
  ): FromHost;
  readonly buffered: number;
  readonly allocated: number;
};

// The host is trusted, so there is no item cap; the frame cap and the order checks stay. The caller's rule: after each
// push, call next() until it returns more or a terminal result.
export function createChildChannel(l: Limits = {}): ChildChannel {
  checkLimits(l, { maxFrameBytes: MAX_FRAME_BYTES });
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
            case "probe":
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

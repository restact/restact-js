// The incremental framer of the process executor's channel (ADR 0024 section 3). A child's bytes are hostile, so the
// reader allocates only for bytes that have arrived, never for a length a frame declares, and it copies every pushed byte
// into memory it owns, keeping no reference to a chunk. Pure: no node: import, and no result is ever thrown.
// The caller's rule: after each push, call next() until it returns more or a terminal result.
import { checkLimits, MAX_FRAME_BYTES } from "./frames.ts";

// What the reader hands over: the body is a buffer the reader owns, of exactly its length.
export type RawFrame = { readonly type: number; readonly id: number; readonly body: Uint8Array };
export type ReadResult =
  | { k: "frame"; frame: RawFrame }
  | { k: "more" }
  | { k: "over-cap"; declared: number; type?: number }
  | { k: "breach"; why: "bad-frame" };
export type FrameReader = {
  // Copies the chunk's bytes into memory the reader owns and keeps no reference to the chunk or its ArrayBuffer, so
  // memory follows the bytes held, not the number of chunks (a one-byte view can pin a 64 KiB buffer). A zero-length or
  // detached chunk is ignored. A chunk changed or detached after push returns changes nothing. Parsing stops at the first
  // frame the chunk completes; the bytes behind it wait in one owned tail, which next() parses one frame at a time.
  push(chunk: Uint8Array): void;
  next(): ReadResult;
  // At end of file: returns a held frame first, as next() does; then more when no partial frame is held, and bad-frame
  // (final) when one is.
  end(): ReadResult;
  // Drops everything held and every later push. The channels call it when a session is over.
  close(): void;
  // The bytes pushed and not yet returned in a frame.
  readonly buffered: number;
  // The summed byteLength of the buffers the reader owns now: the header buffer, the body buffer being filled, the body
  // of the completed frame next() has not returned, and the tail. Summed from the buffers themselves, so it cannot drift.
  readonly allocated: number;
};

const LENGTH_BYTES = 4;
const MIN_LENGTH = 5; // a type and an id
const HEADER = LENGTH_BYTES + MIN_LENGTH;
// A body buffer starts at the larger of this and the bytes at hand (never past the declared length) and doubles.
const FIRST_BODY_BUFFER = 4096;
// The tail's smallest allocation: small so many tiny undrained chunks stay cheap.
const MIN_TAIL = 16;
// Holds no bytes, so sharing it is safe; a frame body is never this object.
const EMPTY = new Uint8Array(0);

export function createFrameReader(
  l: { maxFrameBytes?: number; capOf?: (type: number) => number } = {},
): FrameReader {
  const checked = checkLimits(l, { maxFrameBytes: MAX_FRAME_BYTES });
  const maxFrame = checked.maxFrameBytes ?? MAX_FRAME_BYTES;
  const maxLength = maxFrame - LENGTH_BYTES;
  const capOf = Object.hasOwn(l, "capOf") ? l.capOf : undefined;
  let hdr = new Uint8Array(HEADER);
  let hn = 0; // header bytes collected
  let bodyLen = 0; // the declared body length, once the header is in
  let buf: Uint8Array | undefined; // the body being collected, allocated at its first byte; its length is its capacity
  let filled = 0;
  // The one completed frame next() has not returned. Bytes behind it wait in tail[tailStart..tailEnd]; an eager
  // reader keeps the tail non-empty only while a frame is pending; a capOf reader also holds it unparsed after next().
  let pending: RawFrame | undefined;
  let tail = EMPTY;
  let tailStart = 0;
  let tailEnd = 0;
  let final: ReadResult | undefined;

  const u32 = (at: number): number =>
    ((hdr[at] as number) |
      ((hdr[at + 1] as number) << 8) |
      ((hdr[at + 2] as number) << 16) |
      ((hdr[at + 3] as number) << 24)) >>>
    0;

  const dropPartial = (): void => {
    hn = filled = bodyLen = 0;
    buf = undefined;
  };
  const release = (): void => {
    dropPartial();
    hdr = EMPTY;
    pending = undefined;
    tail = EMPTY;
    tailStart = tailEnd = 0;
  };
  const stop = (r: ReadResult): void => {
    final = r;
    release();
  };
  const complete = (body: Uint8Array): void => {
    pending = { type: hdr[4] as number, id: u32(5), body };
    dropPartial();
  };

  // Reads src[start..n) into the frame being collected until one completes or the input ends. Returns the new position; a
  // fault ends the session and consumes the rest.
  const feed = (src: Uint8Array, start: number, n: number): number => {
    let p = start;
    while (p < n) {
      if (hn < HEADER) {
        hdr[hn++] = src[p++] as number;
        // Both checks run on the length alone, before any further byte is read.
        if (hn === LENGTH_BYTES) {
          const length = u32(0);
          if (length > maxLength) {
            stop({ k: "over-cap", declared: length });
            return n;
          }
          if (length < MIN_LENGTH) {
            stop({ k: "breach", why: "bad-frame" });
            return n;
          }
        }
        if (hn < HEADER) continue;
        if (capOf !== undefined) {
          // The type byte is in, so a per-tag cap refuses here, before any body buffer exists.
          const type = hdr[4] as number;
          if (u32(0) + LENGTH_BYTES > capOf(type)) {
            stop({ k: "over-cap", declared: u32(0), type });
            return n;
          }
        }
        bodyLen = u32(0) - MIN_LENGTH;
        if (bodyLen === 0) {
          complete(new Uint8Array(0)); // its own buffer: a consumer may transfer it
          return p;
        }
        continue;
      }
      const avail = n - p;
      let b = buf;
      if (b === undefined) {
        // Sized by the bytes at hand, never by the declared length alone.
        buf = b = new Uint8Array(Math.min(bodyLen, Math.max(FIRST_BODY_BUFFER, avail)));
      } else if (filled === b.length) {
        // The last growth allocates exactly bodyLen, and that buffer is the body.
        const grown = new Uint8Array(Math.min(bodyLen, Math.max(b.length * 2, filled + avail)));
        grown.set(b);
        buf = b = grown;
      }
      const step = Math.min(avail, b.length - filled);
      b.set(src.subarray(p, p + step), filled);
      filled += step;
      p += step;
      if (filled === bodyLen) {
        complete(b);
        return p;
      }
    }
    return p;
  };

  const append = (src: Uint8Array): void => {
    const live = tailEnd - tailStart;
    const need = live + src.length;
    if (need > maxFrame) {
      stop({ k: "over-cap", declared: need });
      return;
    }
    if (tailEnd + src.length > tail.length) {
      if (need <= tail.length / 2) {
        tail.copyWithin(0, tailStart, tailEnd);
      } else {
        const grown = new Uint8Array(Math.max(need, Math.min(tail.length * 2, maxFrame), MIN_TAIL));
        grown.set(tail.subarray(tailStart, tailEnd));
        tail = grown;
      }
      tailStart = 0;
      tailEnd = live;
    }
    tail.set(src, tailEnd);
    tailEnd += src.length;
  };

  const push = (chunk: Uint8Array): void => {
    const n = chunk.length; // a detached view has length 0
    if (final !== undefined || n === 0) return;
    // With capOf set, bytes behind a returned frame stay unparsed until the next next(), so the caller can change what
    // the next header is checked against (the phase) after it has taken a frame.
    if (pending !== undefined || tailEnd > tailStart) {
      append(chunk);
      return;
    }
    const p = feed(chunk, 0, n);
    if (final === undefined && p < n) append(chunk.subarray(p));
  };

  const pumpTail = (): void => {
    const at = feed(tail, tailStart, tailEnd);
    // A fault inside feed already released the reader; assigning offsets after it would make the counts negative.
    if (final === undefined) {
      tailStart = at;
      if (tailStart === tailEnd) {
        tail = EMPTY;
        tailStart = tailEnd = 0;
      }
    }
  };

  const next = (): ReadResult => {
    if (pending === undefined && tailEnd > tailStart && final === undefined) pumpTail();
    const frame = pending;
    if (frame === undefined) return final ?? { k: "more" };
    pending = undefined;
    if (capOf === undefined && tailEnd > tailStart) pumpTail();
    return { k: "frame", frame };
  };

  return {
    push,
    next,
    end(): ReadResult {
      const r = next();
      if (r.k !== "more") return r;
      if (hn > 0) {
        stop({ k: "breach", why: "bad-frame" });
        return final as ReadResult;
      }
      return r;
    },
    close(): void {
      final ??= { k: "more" };
      release();
    },
    get buffered(): number {
      return (
        hn +
        filled +
        (pending === undefined ? 0 : HEADER + pending.body.length) +
        (tailEnd - tailStart)
      );
    },
    get allocated(): number {
      return (
        hdr.byteLength + (buf?.byteLength ?? 0) + (pending?.body.byteLength ?? 0) + tail.byteLength
      );
    },
  };
}

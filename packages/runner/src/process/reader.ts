// The incremental framer of the process executor's channel (ADR 0024 section 3). A child's bytes are hostile, so the
// reader allocates only for bytes that have arrived, never for a length a frame declares, and it copies every pushed byte into memory it owns,
// keeping no reference to a chunk. Pure: no node: import, and no result is ever thrown.
import { MAX_FRAME_BYTES } from "./frames.ts";

// What the reader hands over: the body is a buffer the reader owns, of exactly its length.
export type RawFrame = { readonly type: number; readonly id: number; readonly body: Uint8Array };
export type ReadResult =
  | { k: "frame"; frame: RawFrame }
  | { k: "more" }
  | { k: "over-cap"; declared: number }
  | { k: "breach"; why: "bad-frame" };
export type FrameReader = {
  // Copies the chunk's bytes into memory the reader owns and keeps no reference to the chunk or its ArrayBuffer, so
  // memory follows the bytes held, not the number of chunks (a one-byte view can pin a 64 KiB buffer). A zero-length or
  // detached chunk is ignored. A chunk changed or detached after push returns changes nothing.
  push(chunk: Uint8Array): void;
  next(): ReadResult;
  // At end of file: more when no partial frame is held, bad-frame (and final) when one is.
  end(): ReadResult;
  // Drops everything held and every later push. The channels call it when a session is over.
  close(): void;
  // Bytes held for frames not yet returned: the frame being collected and the whole frames of the last chunks.
  readonly buffered: number;
  // The summed byteLength of the buffers the reader owns now: the header buffer, the body buffer being filled, and the
  // bodies of whole frames next() has not returned. Summed from the buffers themselves, so it cannot drift.
  readonly allocated: number;
};

const LENGTH_BYTES = 4;
const MIN_LENGTH = 5; // a type and an id
const HEADER = LENGTH_BYTES + MIN_LENGTH;
const FIRST_BODY_BUFFER = 4096; // the body buffer starts here (or at the declared length if smaller) and doubles
const COMPACT_AT = 1024; // returned queue slots are dropped in one splice once there are this many and half the queue

export function createFrameReader(l: { maxFrameBytes?: number } = {}): FrameReader {
  const maxLength = (l.maxFrameBytes ?? MAX_FRAME_BYTES) - LENGTH_BYTES;
  const hdr = new Uint8Array(HEADER);
  let hn = 0; // header bytes collected
  let bodyLen = 0; // the declared body length, once the header is in
  let buf: Uint8Array | undefined; // the body being collected; its length is its capacity
  let filled = 0;
  // Whole frames the last pushes completed, not yet returned: ready[readyHead..].
  let ready: RawFrame[] = [];
  let readyHead = 0;
  let readyBytes = 0;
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
  const stop = (r: ReadResult): void => {
    final = r;
    dropPartial();
  };
  const release = (): void => {
    dropPartial();
    ready = [];
    readyHead = readyBytes = 0;
  };
  const complete = (body: Uint8Array): void => {
    ready.push({ type: hdr[4] as number, id: u32(5), body });
    readyBytes += HEADER + body.length;
    dropPartial();
  };

  const push = (chunk: Uint8Array): void => {
    const n = chunk.length; // a detached view has length 0
    if (final !== undefined || n === 0) return;
    let p = 0;
    while (p < n) {
      if (hn < HEADER) {
        hdr[hn++] = chunk[p++] as number;
        // Both checks run on the length alone, before any further byte is read.
        if (hn === LENGTH_BYTES) {
          const length = u32(0);
          if (length > maxLength || length < MIN_LENGTH) {
            stop(
              length > maxLength
                ? { k: "over-cap", declared: length }
                : { k: "breach", why: "bad-frame" },
            );
            return;
          }
        }
        if (hn < HEADER) continue;
        bodyLen = u32(0) - MIN_LENGTH;
        if (bodyLen === 0) {
          complete(new Uint8Array(0));
          continue;
        }
        buf = new Uint8Array(Math.min(bodyLen, FIRST_BODY_BUFFER));
        continue;
      }
      let b = buf as Uint8Array;
      if (filled === b.length) {
        // Grow by doubling; the last growth allocates exactly bodyLen, and that buffer is the body.
        const grown = new Uint8Array(Math.min(bodyLen, b.length * 2));
        grown.set(b);
        buf = b = grown;
      }
      const step = Math.min(n - p, b.length - filled);
      b.set(p === 0 && step === n ? chunk : chunk.subarray(p, p + step), filled);
      filled += step;
      p += step;
      if (filled === bodyLen) complete(b);
    }
  };

  const next = (): ReadResult => {
    if (readyHead < ready.length) {
      const frame = ready[readyHead] as RawFrame;
      ready[readyHead++] = undefined as unknown as RawFrame; // a slot is cleared so the body is not held by the queue
      readyBytes -= HEADER + frame.body.length;
      if (readyHead === ready.length) {
        ready = [];
        readyHead = 0;
      } else if (readyHead >= COMPACT_AT && readyHead * 2 >= ready.length) {
        ready.splice(0, readyHead);
        readyHead = 0;
      }
      return { k: "frame", frame };
    }
    return final ?? { k: "more" };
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
      return readyBytes + hn + filled;
    },
    get allocated(): number {
      let total = hdr.byteLength + (buf?.byteLength ?? 0);
      for (let i = readyHead; i < ready.length; i++)
        total += (ready[i] as RawFrame).body.byteLength;
      return total;
    },
  };
}

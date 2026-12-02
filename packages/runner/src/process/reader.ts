// The incremental framer of the process executor's channel (ADR 0024 section 3). A child's bytes are hostile, so the
// reader allocates only for bytes that have arrived, never for a length a frame declares, and it copies what it keeps:
// a pushed chunk may be a view on a shared slab. Pure: no node: import, and no result is ever thrown.
import { MAX_FRAME_BYTES } from "./frames.ts";

// What the reader hands over: the body is a copy of exactly its length.
export type RawFrame = { readonly type: number; readonly id: number; readonly body: Uint8Array };
export type ReadResult =
  | { k: "frame"; frame: RawFrame }
  | { k: "more" }
  | { k: "over-cap"; declared: number }
  | { k: "breach"; why: "bad-frame" };
export type FrameReader = {
  push(chunk: Uint8Array): void;
  next(): ReadResult;
  // At end of file: more when no partial frame is held, bad-frame when one is.
  end(): ReadResult;
  // Bytes held: at most one frame and the rest of the last chunk.
  readonly buffered: number;
};

const LENGTH_BYTES = 4;
const MIN_LENGTH = 5; // a type and an id
const RELEASE_ABOVE = 1_048_576; // an emptied buffer larger than this is dropped, so one big frame does not pin memory

export function createFrameReader(l: { maxFrameBytes?: number } = {}): FrameReader {
  const maxLength = (l.maxFrameBytes ?? MAX_FRAME_BYTES) - LENGTH_BYTES;
  // The bytes that have arrived and not been taken: buf[start, end). The buffer doubles as bytes arrive, so its size
  // follows arrival, never a declared length.
  let buf = new Uint8Array(64);
  let start = 0;
  let end = 0;
  let final: ReadResult | undefined;

  const stop = (r: ReadResult): ReadResult => {
    final = r;
    buf = new Uint8Array(0);
    start = end = 0;
    return r;
  };

  const push = (chunk: Uint8Array): void => {
    if (final !== undefined || chunk.length === 0) return;
    if (end + chunk.length > buf.length) {
      const held = end - start;
      const need = held + chunk.length;
      // Compact in place when that is enough; otherwise grow to at most twice what has arrived.
      if (need <= buf.length && start > 0) buf.copyWithin(0, start, end);
      else {
        const grown = new Uint8Array(Math.max(need, Math.min(buf.length * 2, need * 2)));
        grown.set(buf.subarray(start, end), 0);
        buf = grown;
      }
      start = 0;
      end = held;
    }
    buf.set(chunk, end);
    end += chunk.length;
  };

  const next = (): ReadResult => {
    if (final !== undefined) return final;
    if (end - start < LENGTH_BYTES) return { k: "more" };
    const length =
      ((buf[start] as number) |
        ((buf[start + 1] as number) << 8) |
        ((buf[start + 2] as number) << 16) |
        ((buf[start + 3] as number) << 24)) >>>
      0;
    // Both checks run on the length alone, before any further byte is read.
    if (length > maxLength) return stop({ k: "over-cap", declared: length });
    if (length < MIN_LENGTH) return stop({ k: "breach", why: "bad-frame" });
    if (end - start < LENGTH_BYTES + length) return { k: "more" };
    const type = buf[start + 4] as number;
    const id =
      ((buf[start + 5] as number) |
        ((buf[start + 6] as number) << 8) |
        ((buf[start + 7] as number) << 16) |
        ((buf[start + 8] as number) << 24)) >>>
      0;
    const bodyStart = start + LENGTH_BYTES + MIN_LENGTH;
    const stop2 = start + LENGTH_BYTES + length;
    // slice copies into a buffer of exactly the body's length.
    const body = buf.slice(bodyStart, stop2);
    start = stop2;
    if (start === end) {
      start = end = 0;
      if (buf.length > RELEASE_ABOVE) buf = new Uint8Array(64);
    }
    return { k: "frame", frame: { type, id, body } };
  };

  return {
    push,
    next,
    end(): ReadResult {
      const r = next();
      if (r.k !== "more") return r;
      return end > start ? { k: "breach", why: "bad-frame" } : r;
    },
    get buffered(): number {
      return end - start;
    },
  };
}

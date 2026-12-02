// The incremental framer of the process executor's channel (ADR 0024 section 3). A child's bytes are hostile, so the
// reader allocates only for bytes that have arrived, never for a length a frame declares, and it hands over a copy of
// each body. Pure: no node: import, and no result is ever thrown.
import { MAX_FRAME_BYTES } from "./frames.ts";

// What the reader hands over: the body is a copy of exactly its length.
export type RawFrame = { readonly type: number; readonly id: number; readonly body: Uint8Array };
export type ReadResult =
  | { k: "frame"; frame: RawFrame }
  | { k: "more" }
  | { k: "over-cap"; declared: number }
  | { k: "breach"; why: "bad-frame" };
export type FrameReader = {
  // Keeps a reference to the chunk and copies nothing. A held chunk keeps the caller's whole underlying ArrayBuffer
  // alive: a Node stream chunk can be a view on a larger shared slab, and the slab stays until the chunk is used.
  // Changing a chunk between push and the next() that reads it can change the frame; after next() returns a frame,
  // changing a chunk never changes that frame's body.
  push(chunk: Uint8Array): void;
  next(): ReadResult;
  // At end of file: more when no partial frame is held, bad-frame (and final) when one is.
  end(): ReadResult;
  // Drops everything held and every later push. The channels call it when a session is over.
  close(): void;
  // Bytes pushed and not yet returned in a frame: at most one frame and the rest of the last chunk.
  readonly buffered: number;
};

const LENGTH_BYTES = 4;
const MIN_LENGTH = 5; // a type and an id
const HEADER = LENGTH_BYTES + MIN_LENGTH;
const COMPACT_AT = 1024; // used queue slots are dropped in one splice once there are this many and they are half the queue
const NONE = new Uint8Array(0);

export function createFrameReader(l: { maxFrameBytes?: number } = {}): FrameReader {
  const maxLength = (l.maxFrameBytes ?? MAX_FRAME_BYTES) - LENGTH_BYTES;
  // The pushed chunks not yet used up: chunks[head..], the first from offset off. held is their unread byte count.
  // Memory follows arrival, never a declared length.
  const chunks: Uint8Array[] = [];
  let head = 0;
  let off = 0;
  let held = 0;
  let final: ReadResult | undefined;

  const release = (): void => {
    chunks.length = 0;
    head = off = held = 0;
  };
  const stop = (r: ReadResult): ReadResult => {
    final = r;
    release();
    return r;
  };

  // The i-th unread byte; the caller has checked that it is held.
  const byteAt = (i: number): number => {
    let k = head;
    let p = off + i;
    for (;;) {
      const c = chunks[k] as Uint8Array;
      if (p < c.length) return c[p] as number;
      p -= c.length;
      k++;
    }
  };
  const u32At = (i: number): number =>
    (byteAt(i) | (byteAt(i + 1) << 8) | (byteAt(i + 2) << 16) | (byteAt(i + 3) << 24)) >>> 0;

  // Moves n unread bytes into dst at 'at' (when given) and drops the chunks they used up.
  const take = (n: number, dst?: Uint8Array, at = 0): void => {
    let left = n;
    while (left > 0) {
      const c = chunks[head] as Uint8Array;
      const step = Math.min(left, c.length - off);
      if (dst !== undefined)
        dst.set(off === 0 && step === c.length ? c : c.subarray(off, off + step), at);
      at += step;
      left -= step;
      held -= step;
      off += step;
      if (off === c.length) {
        chunks[head++] = NONE;
        off = 0;
      }
    }
    if (head === chunks.length) {
      chunks.length = 0;
      head = 0;
    } else if (head >= COMPACT_AT && head * 2 >= chunks.length) {
      chunks.splice(0, head);
      head = 0;
    }
  };

  const push = (chunk: Uint8Array): void => {
    if (final !== undefined || chunk.length === 0) return;
    chunks.push(chunk);
    held += chunk.length;
  };

  const next = (): ReadResult => {
    if (final !== undefined) return final;
    if (held < LENGTH_BYTES) return { k: "more" };
    const length = u32At(0);
    // Both checks run on the length alone, before any further byte is read.
    if (length > maxLength) return stop({ k: "over-cap", declared: length });
    if (length < MIN_LENGTH) return stop({ k: "breach", why: "bad-frame" });
    if (held < LENGTH_BYTES + length) return { k: "more" };
    const type = byteAt(4);
    const id = u32At(5);
    take(HEADER);
    // The whole frame has arrived, so this allocation is sized by bytes in hand.
    const body = new Uint8Array(length - MIN_LENGTH);
    take(body.length, body);
    return { k: "frame", frame: { type, id, body } };
  };

  return {
    push,
    next,
    end(): ReadResult {
      const r = next();
      if (r.k !== "more") return r;
      return held > 0 ? stop({ k: "breach", why: "bad-frame" }) : r;
    },
    close(): void {
      final ??= { k: "more" };
      release();
    },
    get buffered(): number {
      return held;
    },
  };
}

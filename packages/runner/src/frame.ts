// Wire format: "RA", mode, u32le script length, script, input (restactd host/src/wasm_exec/frame.rs). Bit 0x80 of the
// mode byte says a u32le heap cap follows it, before the script length (restactd ADR-0171); it only lowers the heap.
export const FRAME_RUN = 0x01;
export const FRAME_VALIDATE = 0x02;
export const FRAME_HTTP = 0x03;
export const FRAME_HEAP_CAP = 0x80;
export const SCRIPT_HEAP_BYTES = 24 * 1024 * 1024; // the runner's built-in heap
export const MIN_HEAP_BYTES = 1024 * 1024; // a cap under this is a malformed frame to the runner
export const MAX_SOURCE_BYTES = 256 * 1024;
export const MAX_INPUT_BYTES = 12 * 1024 * 1024;

export class PayloadTooLargeError extends Error {
  override name = "PayloadTooLargeError";
  readonly code = "payload-too-large";
}

// The cap to send, or undefined when the call runs under the built-in heap: omitted, or no lower than it (the
// runner would treat a higher one as the built-in heap too). A non-integer or a cap under 1 MiB is a RangeError.
export function heapCapToSend(heapBytes: unknown): number | undefined {
  if (heapBytes === undefined) return undefined;
  if (typeof heapBytes !== "number" || !Number.isInteger(heapBytes) || heapBytes < MIN_HEAP_BYTES)
    throw new RangeError("heapBytes must be an integer of at least 1 MiB");
  return heapBytes >= SCRIPT_HEAP_BYTES ? undefined : heapBytes;
}

// `heapBytes` is honoured for a run (0x01) or an HTTP run (0x03); a validate frame never carries one.
export function encodeFrame(
  mode: number,
  script: Uint8Array,
  input: Uint8Array = new Uint8Array(),
  heapBytes?: number,
): Uint8Array<ArrayBuffer> {
  if (mode !== FRAME_RUN && mode !== FRAME_VALIDATE && mode !== FRAME_HTTP)
    throw new TypeError(`unknown frame mode ${mode}`);
  // Checked before allocating so an oversized body costs nothing.
  if (script.length > MAX_SOURCE_BYTES)
    throw new PayloadTooLargeError("script exceeds the source cap");
  if (input.length > MAX_INPUT_BYTES) throw new PayloadTooLargeError("input exceeds the input cap");
  // Before allocating, and for every mode, so a bad cap is refused the same way whatever the frame.
  const cap = heapCapToSend(heapBytes);
  const head = cap !== undefined && mode !== FRAME_VALIDATE ? 11 : 7;
  const f = new Uint8Array(head + script.length + input.length);
  f.set([0x52, 0x41, head === 11 ? mode | FRAME_HEAP_CAP : mode]);
  const view = new DataView(f.buffer);
  if (head === 11) view.setUint32(3, cap as number, true);
  view.setUint32(head - 4, script.length, true);
  f.set(script, head);
  f.set(input, head + script.length);
  return f;
}

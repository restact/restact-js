// Wire format: "RA", mode, u32le script length, script, input (restactd host/src/wasm_exec/frame.rs).
export const FRAME_RUN = 0x01;
export const FRAME_VALIDATE = 0x02;
export const FRAME_HTTP = 0x03;
export const MAX_SOURCE_BYTES = 256 * 1024;
export const MAX_INPUT_BYTES = 12 * 1024 * 1024;

export class PayloadTooLargeError extends Error {
  override name = "PayloadTooLargeError";
  readonly code = "payload-too-large";
}

export function encodeFrame(
  mode: number,
  script: Uint8Array,
  input: Uint8Array = new Uint8Array(),
): Uint8Array<ArrayBuffer> {
  if (mode !== FRAME_RUN && mode !== FRAME_VALIDATE && mode !== FRAME_HTTP)
    throw new TypeError(`unknown frame mode ${mode}`);
  // Checked before allocating so an oversized body costs nothing.
  if (script.length > MAX_SOURCE_BYTES)
    throw new PayloadTooLargeError("script exceeds the source cap");
  if (input.length > MAX_INPUT_BYTES) throw new PayloadTooLargeError("input exceeds the input cap");
  const f = new Uint8Array(7 + script.length + input.length);
  f.set([0x52, 0x41, mode]);
  new DataView(f.buffer).setUint32(3, script.length, true);
  f.set(script, 7);
  f.set(input, 7 + script.length);
  return f;
}

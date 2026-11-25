// Frames for the pinned wasm-runner (restactd docs/reference/wasm-runner.md). Constants are hardcoded so the
// module needs no filesystem; test/wasm-frame.test.ts checks them against the vendored manifest.
import {
  FRAME_HTTP,
  FRAME_RUN,
  FRAME_VALIDATE,
  MAX_INPUT_BYTES,
  PayloadTooLargeError,
} from "./frame.ts";

export const ENVELOPE_VERSION = 2;
// The runtime build's fuel import (jco strips the @0.1.0 the manifest's package carries).
export const FUEL_IMPORT = "restactd:wasm-runner/fuel";
export const HEADER_VERSION = 1;
export const HEADER_LEN = 52;
export const MIN_FUEL = 1;
export const MAX_FUEL = 100_000_000_000;
export const MIN_MEMORY = 65536;
export const MAX_MEMORY = 536870912;
export const MAX_COMPONENT_BYTES = 10485760;

export const VALIDATE_TRAP = {
  markers: ["memory allocation of ", "out of memory", "capacity overflow"],
  captureBytes: 4096,
  outOfMemory: {
    code: "invalid-component",
    status: 400,
    message:
      "compiling the component needs more memory than this host allows (RESTACT_COMPILE_MAX_MEMORY_MB = 1024)",
  },
  other: {
    code: "internal",
    status: 500,
    message: "the host could not compile the component",
  },
  recompile: {
    code: "internal",
    status: 500,
    message: "the host could not compile the component",
  },
} as const;

export class WasmFrameError extends Error {
  override name = "WasmFrameError";
}

// encodeFrame's 256 KiB script cap fits JS source, not a component, so the wasm frames are built here.
function frame(mode: number, script: Uint8Array, input: Uint8Array): Uint8Array<ArrayBuffer> {
  const f = new Uint8Array(7 + script.length + input.length);
  f.set([0x52, 0x41, mode]);
  new DataView(f.buffer).setUint32(3, script.length, true);
  f.set(script, 7);
  f.set(input, 7 + script.length);
  return f;
}

// The `wasmMaxMemoryBytes` option: any integer a header can carry. Returns the value, or undefined when unset.
export function checkMemoryOption(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < MIN_MEMORY || v > MAX_MEMORY)
    throw new RangeError(
      `wasmMaxMemoryBytes must be an integer from ${MIN_MEMORY} to ${MAX_MEMORY}`,
    );
  return v;
}

// The checks of encodeValidate and encodeRun without the frame, so the pool can refuse on the main thread without
// copying a multi-MB artifact.
export function checkValidate(component: Uint8Array, maxBytes: number): void {
  if (component.length > maxBytes) throw new PayloadTooLargeError("component exceeds the cap");
}

export function checkRun(o: {
  hash: string;
  fuel: number;
  memory: number;
  input?: Uint8Array;
}): void {
  const input = o.input ?? new Uint8Array();
  if (!/^[0-9a-f]{64}$/.test(o.hash)) throw new RangeError("hash must be 64 lowercase hex digits");
  if (!Number.isInteger(o.fuel) || o.fuel < MIN_FUEL || o.fuel > MAX_FUEL)
    throw new RangeError("fuel out of range");
  if (!Number.isInteger(o.memory) || o.memory < MIN_MEMORY || o.memory > MAX_MEMORY)
    throw new RangeError("memory out of range");
  if (input.length > MAX_INPUT_BYTES) throw new PayloadTooLargeError("input exceeds the input cap");
}

export function encodeValidate(component: Uint8Array, maxBytes: number): Uint8Array<ArrayBuffer> {
  checkValidate(component, maxBytes);
  return frame(FRAME_VALIDATE, component, new Uint8Array());
}

export function encodeRun(o: {
  hash: string;
  fuel: number;
  memory: number;
  artifact: Uint8Array;
  input?: Uint8Array;
  http?: boolean;
}): Uint8Array<ArrayBuffer> {
  checkRun(o);
  const input = o.input ?? new Uint8Array();
  // One buffer: the 7-byte frame head, the 52-byte header, the artifact, then the input, so nothing is built twice.
  const scriptLen = HEADER_LEN + o.artifact.length;
  const f = new Uint8Array(7 + scriptLen + input.length);
  f.set([0x52, 0x41, o.http === true ? FRAME_HTTP : FRAME_RUN]);
  const dv = new DataView(f.buffer);
  dv.setUint32(3, scriptLen, true);
  f[7] = HEADER_VERSION;
  for (let i = 0; i < 32; i++) f[11 + i] = Number.parseInt(o.hash.slice(i * 2, i * 2 + 2), 16);
  dv.setBigUint64(43, BigInt(o.fuel), true);
  dv.setBigUint64(51, BigInt(o.memory), true);
  f.set(o.artifact, 7 + HEADER_LEN);
  f.set(input, 7 + scriptLen);
  return f;
}

export function decodeEnvelope(buf: Uint8Array): {
  hash: string;
  imports: string[];
  functions: string[];
  artifact: Uint8Array;
} {
  // Every length is checked against the buffer before use; counts are never used to preallocate.
  if (buf.length < 41 || buf[0] !== ENVELOPE_VERSION)
    throw new WasmFrameError("bad envelope header");
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.length);
  const hash = Array.from(buf.subarray(1, 33), (b) => b.toString(16).padStart(2, "0")).join("");
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let p = 33;
  const list = (what: string, need?: (s: string) => boolean): string[] => {
    if (p + 4 > buf.length) throw new WasmFrameError(`envelope truncated before the ${what} count`);
    const count = dv.getUint32(p, true);
    p += 4;
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      if (p + 2 > buf.length) throw new WasmFrameError(`envelope truncated in ${what} list`);
      const len = dv.getUint16(p, true);
      p += 2;
      if (p + len > buf.length) throw new WasmFrameError(`${what} name runs past the envelope`);
      let name: string;
      try {
        name = utf8.decode(buf.subarray(p, p + len));
      } catch {
        throw new WasmFrameError(`${what} name is not utf-8`);
      }
      if (need && !need(name)) throw new WasmFrameError(`${what} entry has no '#'`);
      out.push(name);
      p += len;
    }
    return out;
  };
  const imports = list("import");
  const functions = list("function", (s) => s.includes("#"));
  if (p >= buf.length) throw new WasmFrameError("envelope has no artifact");
  return { hash, imports, functions, artifact: buf.subarray(p) };
}

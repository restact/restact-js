// The process executor's frames (ADR 0024 section 3): the tags, each frame's fields as one FieldType, and the encoder
// and decoder of every frame. A child's bytes are hostile, so decodeFromChild builds a value only from the type table,
// with null-prototype records, and turns every bad input into a result value: it never throws on a frame. Frames in
// both directions share the layout: a u32 length (the bytes after it), a u8 type, a u32 id, then typed fields. Pure
// ES2022, no node: import, so the host and the child load it alike; dispatch.ts and runner.ts come in as types only.
import type { Breach, Expect, Reply } from "../dispatch.ts";
import type { LogLine } from "../forwarding.ts";
import type { Outcome } from "../runner.ts";
import { LOG_LEVELS, LOG_STREAMS, WIT_ARG_TYPES, WIT_RESULT_TYPES, WIT_TYPES } from "../wit.ts";
import type { RawFrame } from "./reader.ts";
import {
  type CodecBreach,
  type Cursor,
  cursor,
  type FieldType,
  fieldSize,
  readField,
  utf8Length,
  WireFault,
  writeField,
  writer,
} from "./wire.ts";

export const PROTOCOL_VERSION = 1;
// One whole frame, its length field included.
export const MAX_FRAME_BYTES = 67_108_864;
// Length, type and id.
export const HEADER_BYTES = 9;
// The largest output a done frame carries: the cap less 14 bytes of framing (header, outcome tag, byte count).
export const MAX_OUTPUT_BYTES = 67_108_850;
// List items in one frame from a child. A 64 MiB frame of empty records would otherwise decode to millions of objects.
export const MAX_LIST_ITEMS = 65_536;
export const OVER_CAP_TEXT =
  "the executor sent more than the channel carries: 64 MiB a frame, 65,536 list items";

// A canary grows in steps of CANARY_STEP_BYTES to its stop, then makes one request of CANARY_FINAL_BYTES: the grower's
// data limit refuses it, the control's grant shows. Both sides read these.
export const CANARY_STEP_BYTES = 16 * 1_048_576;
export const CANARY_FINAL_BYTES = 64 * 1_048_576;

export const FROM_CHILD = { hello: 0x01, error: 0x02, call: 0x03, log: 0x04, done: 0x05 } as const;
export const FROM_HOST = { job: 0x81, result: 0x82 } as const;
// The ranges of the proof probes and reports. Only the proof channel and the child's probe reads take the defined tags;
// every other decoder keeps refusing them, and the rest of both ranges stays reserved.
export const PROOF_TAGS = { fromChild: [0x20, 0x2f], fromHost: [0xa0, 0xaf] } as const;
export const PROOF_FROM_HOST = { grow: 0xa0, ping: 0xa1, loop: 0xa2, report: 0xa3 } as const;
export const PROOF_FROM_CHILD = { grown: 0x20, pong: 0x21, state: 0x22 } as const;
// A canary's state report is capped beyond the frame cap: its env names, its fd records and its limits text.
export const PROOF_TEXT_BYTES = 4096;
export const PROOF_MAX_ITEMS = 64;
// The proof channel's whole-session frame cap: the largest honest state report is 21,077 bytes. Each env name is
// cut to PROOF_NAME_BYTES.
export const PROOF_MAX_FRAME_BYTES = 32_768;
export const PROOF_NAME_BYTES = 256;

export type Probe =
  | { k: "grow"; stopBytes: number }
  | { k: "ping" }
  | { k: "loop" }
  | { k: "report"; fds: readonly number[] };
export type Report =
  | { k: "grown"; reachedBytes: number; refused: boolean }
  | { k: "pong"; heldBytes: number }
  | {
      k: "state";
      env: readonly string[];
      fds: readonly { fd: number; open: boolean }[];
      limits: string;
    };

export type Hello = { version: number; pid: number; pin: string; integrity: string };
export type StartError = "integrity" | "setup";
export type WireJob = {
  kind: "run" | "validate";
  source: string;
  input?: Uint8Array;
  http: boolean;
  heapBytes?: number;
  log: boolean;
  ms: number;
  maxTicks?: number;
  wasm?: {
    op: "compile" | "run";
    cap: number;
    memoryCeiling: number;
    bytes: Uint8Array;
    recompile: boolean;
    call?: { expectedSha256: string; fuel: number; memoryBytes: number };
  };
};

export type { LogLine };
// What a worker thread posts, so dispatch.accept takes it unchanged. Null prototypes throughout.
export type ChildMessage =
  | { t: "bridge"; id: number; iface: string; fn: string; args: unknown[] }
  | { t: "log"; e: LogLine }
  | { t: "done"; outcome: unknown; stray: false };
export type Encoded = { ok: true; bytes: Uint8Array } | { ok: false; why: "over-cap" | "type" };
// The process pool passes none; the external wire does.
export type Limits = { maxFrameBytes?: number; maxItems?: number };

// The most a caller may set each limit to; an absent cap means no ceiling.
export type LimitCaps = { maxFrameBytes?: number; maxItems?: number };
const FRAME_CAPS: LimitCaps = { maxFrameBytes: MAX_FRAME_BYTES, maxItems: MAX_LIST_ITEMS };
const HOST_FRAME_CAPS: LimitCaps = { maxFrameBytes: MAX_FRAME_BYTES };

// A limit may only lower its default (ADR 0023: no internal seam weakens the proof): a value that is not a safe
// integer, is negative or is above its cap is a caller's bug and throws, before any frame is read. Zero is allowed, it
// only refuses more. The result is a frozen copy of the defined fields: callers read limits from it, once, so a later
// change to their own object changes nothing. It has no prototype, and only own fields are read into it, so a limit
// that is absent stays absent.
export function checkLimits(l: Limits | undefined, caps: LimitCaps): Limits {
  const out: Limits = Object.create(null);
  for (const field of ["maxFrameBytes", "maxItems"] as const) {
    const v = l !== undefined && Object.hasOwn(l, field) ? l[field] : undefined;
    if (v === undefined) continue;
    const cap = Object.hasOwn(caps, field) ? caps[field] : undefined;
    if (!Number.isSafeInteger(v) || v < 0 || (cap !== undefined && v > cap))
      throw new RangeError(
        `${field} must be an integer from 0${cap === undefined ? "" : ` to ${cap}`}, got ${String(v)}`,
      );
    out[field] = v;
  }
  return Object.freeze(out);
}
const NO_LIMITS = checkLimits(undefined, {});

export type { RawFrame };

export type FromChildFrame =
  | { k: "hello"; version: number; pid?: number; pin?: string; integrity?: string } // only the version when it differs
  | { k: "start-error"; reason: StartError }
  | { k: "message"; m: ChildMessage }
  | { k: "breach"; why: CodecBreach }
  | { k: "over-cap" };
export type FromHostFrame =
  | { k: "job"; job: WireJob }
  | { k: "probe"; probe: Probe }
  | { k: "result"; reply: Reply }
  | { k: "breach"; why: CodecBreach }
  | { k: "over-cap" }
  | { k: "unexpected" };

// The Breach union has every kind a codec result carries.
const _kinds: CodecBreach extends Breach ? true : never = true;
void _kinds;

const U8: FieldType = { k: "u8" };
const U32: FieldType = { k: "u32" };
const SAFE: FieldType = { k: "safe" };
const F64: FieldType = { k: "f64" };
const BOOL: FieldType = { k: "bool" };
const STR: FieldType = { k: "string" };
const BYTES: FieldType = { k: "bytes" };
const strings: FieldType = { k: "list", of: STR };
const record = (
  ...fields: readonly (readonly [string, FieldType] | readonly [string, FieldType, true])[]
): FieldType => ({
  k: "record",
  fields: fields.map((f) => ({ name: f[0], type: f[1], optional: f[2] === true })),
});

const WASM_CALL = record(["expectedSha256", STR], ["fuel", SAFE], ["memoryBytes", U32]);
const WASM = record(
  ["op", { k: "enum", cases: ["compile", "run"] }],
  ["cap", U32],
  ["memoryCeiling", U32],
  ["bytes", BYTES],
  ["recompile", BOOL],
  ["call", WASM_CALL, true],
);
// WorkerJob without the compiled modules, which the child builds from its own checked gen/ (ADR 0024 section 2).
const JOB = record(
  ["kind", { k: "enum", cases: ["run", "validate"] }],
  ["source", STR],
  ["input", BYTES, true],
  ["http", BOOL],
  ["heapBytes", U32, true],
  ["log", BOOL],
  ["ms", F64],
  ["maxTicks", SAFE, true],
  ["wasm", WASM, true],
);
const ENVELOPE = record(
  ["artifactSha256", STR],
  ["imports", strings],
  ["functions", strings],
  ["artifact", BYTES],
);
const START_ERRORS: FieldType = { k: "enum", cases: ["integrity", "setup"] };
const LOG_LEVEL_FIELD: FieldType = { k: "enum", cases: LOG_LEVELS };
const LOG_STREAM_FIELD: FieldType = { k: "enum", cases: LOG_STREAMS };

// The layouts of the four frames the external wire reuses (ADR 0042 section 2). The encoders write from them, and that
// wire's golden digest covers them, so a layout changed here fails it. A call's arguments and an ok result's value
// follow the listed fields and take their types from the WIT tables, which the digest covers beside this. A `tag` is
// the leading u8 that tells the forms of one frame apart.
export const LAYOUTS = {
  call: [STR, STR],
  log: [LOG_STREAM_FIELD, { k: "option", of: LOG_LEVEL_FIELD }, STR],
  done: {
    none: { tag: 0, fields: [] },
    bytes: { tag: 1, fields: [BYTES] },
    envelope: { tag: 2, fields: [ENVELOPE] },
    error: { tag: 3, fields: [STR, STR, BOOL] },
  },
  result: {
    ok: { tag: 0, fields: [] },
    refuse: { tag: 1, fields: [STR, STR] },
    unsupported: { tag: 2, fields: [] },
    host: { tag: 3, fields: [] },
  },
} as const satisfies Record<
  string,
  readonly FieldType[] | Record<string, { tag: number; fields: readonly FieldType[] }>
>;

type Part = readonly [FieldType, unknown];
// A mapped tuple, so a layout that gains or loses a field does not compile against an encoder that did not follow.
type ValuesOf<F extends readonly FieldType[]> = { readonly [I in keyof F]: unknown };
const partsOf = <F extends readonly FieldType[]>(fields: F, values: ValuesOf<F>): Part[] =>
  fields.map((t, i): Part => [t, values[i]]);
const tagged = <F extends readonly FieldType[]>(
  form: { readonly tag: number; readonly fields: F },
  values: ValuesOf<F>,
): Part[] => [[U8, form.tag], ...partsOf(form.fields, values)];

// One frame from its parts. The cap is checked on the sizes, before any byte is allocated.
export function build(
  type: number,
  id: number,
  parts: readonly Part[],
  l: Limits = NO_LIMITS,
): Encoded {
  // Sizing reads the caller's value, and a getter or a revoked proxy in it throws, so it is inside the try.
  try {
    if (fieldSize(U32, id) === undefined) return { ok: false, why: "type" };
    let total = HEADER_BYTES;
    const count = l.maxItems === undefined ? undefined : { items: 0, max: l.maxItems };
    for (const [t, v] of parts) {
      const n = fieldSize(t, v, count);
      if (n === undefined) return { ok: false, why: "type" };
      total += n;
    }
    if (total > (l.maxFrameBytes ?? MAX_FRAME_BYTES)) return { ok: false, why: "over-cap" };
    const w = writer(total);
    w.view.setUint32(0, total - 4, true);
    w.bytes[4] = type;
    w.view.setUint32(5, id, true);
    w.pos = HEADER_BYTES;
    for (const [t, v] of parts) writeField(w, t, v);
    // A value that changed between sizing and writing (a getter) must not ship a frame of another length.
    if (w.pos !== total) return { ok: false, why: "type" };
    // Counted again from what was written: a getter may answer more items than were sized.
    if (l.maxItems !== undefined && w.items > l.maxItems) return { ok: false, why: "over-cap" };
    return { ok: true, bytes: w.bytes };
  } catch (e) {
    return { ok: false, why: e instanceof WireFault && e.why === "over-cap" ? "over-cap" : "type" };
  }
}

const fixed = (type: number, id: number, parts: readonly Part[]): Uint8Array => {
  const e = build(type, id, parts);
  if (!e.ok) throw new Error("a fixed frame did not fit its fields");
  return e.bytes;
};

// The child writes these.
export function encodeHello(h: Hello): Uint8Array {
  return fixed(FROM_CHILD.hello, 0, [
    [U32, h.version],
    [U32, h.pid],
    [STR, h.pin],
    [STR, h.integrity],
  ]);
}

export function encodeStartError(reason: StartError): Uint8Array {
  return fixed(FROM_CHILD.error, 0, [[START_ERRORS, reason]]);
}

const knownCall = (iface: string, fn: string): boolean =>
  Object.hasOwn(WIT_ARG_TYPES, iface) && Object.hasOwn(WIT_ARG_TYPES[iface] as object, fn);

export function encodeCall(
  id: number,
  iface: string,
  fn: string,
  args: readonly unknown[],
  l?: Limits,
): Encoded {
  l = checkLimits(l, FRAME_CAPS);
  if (typeof iface !== "string" || typeof fn !== "string" || !knownCall(iface, fn))
    return { ok: false, why: "type" };
  const types = (WIT_ARG_TYPES[iface] as { [f: string]: readonly string[] })[
    fn
  ] as readonly string[];
  if (!Array.isArray(args) || args.length > types.length) return { ok: false, why: "type" };
  const parts = partsOf(LAYOUTS.call, [iface, fn]);
  // A trailing optional the caller left off is an absent option.
  for (let i = 0; i < types.length; i++)
    parts.push([WIT_TYPES[types[i] as string] as FieldType, args[i]]);
  return build(FROM_CHILD.call, id, parts, l);
}

export function encodeLog(e: LogLine, l?: Limits): Encoded {
  l = checkLimits(l, FRAME_CAPS);
  const level = Object.hasOwn(e, "level") ? e.level : undefined;
  return build(FROM_CHILD.log, 0, partsOf(LAYOUTS.log, [e.stream, level, e.line]), l);
}

export function encodeDone(o: Outcome<unknown>, expect: Expect, l?: Limits): Encoded {
  l = checkLimits(l, FRAME_CAPS);
  if (typeof o !== "object" || o === null) return { ok: false, why: "type" };
  if (o.ok) {
    const v = o.value;
    const { none, bytes, envelope } = LAYOUTS.done;
    if (expect === "none") return build(FROM_CHILD.done, 0, tagged(none, []), l);
    return build(FROM_CHILD.done, 0, tagged(expect === "bytes" ? bytes : envelope, [v]), l);
  }
  const e = o.error;
  if (typeof e !== "object" || e === null) return { ok: false, why: "type" };
  return build(FROM_CHILD.done, 0, tagged(LAYOUTS.done.error, [e.code, e.message, e.minted]), l);
}

const FDS: FieldType = { k: "list", of: U32 };
const FD_RECORD = record(["fd", U32], ["open", BOOL]);
const FD_RECORDS: FieldType = { k: "list", of: FD_RECORD };

// The host writes these. The proof probes carry id 0 and are not part of a job session.
export function encodeProbe(p: Probe, l?: Limits): Encoded {
  l = checkLimits(l, FRAME_CAPS);
  // Reading the caller's object can throw (a getter, a revoked proxy), so it is inside the try.
  try {
    switch (p.k) {
      case "grow":
        return build(PROOF_FROM_HOST.grow, 0, [[SAFE, p.stopBytes]], l);
      case "ping":
        return build(PROOF_FROM_HOST.ping, 0, [], l);
      case "loop":
        return build(PROOF_FROM_HOST.loop, 0, [], l);
      case "report":
        return build(PROOF_FROM_HOST.report, 0, [[FDS, p.fds]], l);
      default:
        return { ok: false, why: "type" };
    }
  } catch {
    return { ok: false, why: "type" };
  }
}

// At most max UTF-8 bytes of s, cut on a character boundary. A value that is not a string is left for build to refuse.
function cutText(s: string, max: number): string {
  if (typeof s !== "string" || utf8Length(s) <= max) return s;
  const bytes = new TextEncoder().encode(s);
  let end = max;
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--;
  // ignoreBOM keeps a leading U+FEFF, so the cut text stays a prefix of s.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, end));
}

// A canary writes these. A state report is cut to the caps the host enforces, so a launcher that leaks 65 variables is
// reported as a leak and not as a protocol fault.
export function encodeReport(r: Report, l?: Limits): Encoded {
  l = checkLimits(l, FRAME_CAPS);
  try {
    switch (r.k) {
      case "grown":
        return build(
          PROOF_FROM_CHILD.grown,
          0,
          [
            [SAFE, r.reachedBytes],
            [BOOL, r.refused],
          ],
          l,
        );
      case "pong":
        return build(PROOF_FROM_CHILD.pong, 0, [[SAFE, r.heldBytes]], l);
      case "state":
        return build(
          PROOF_FROM_CHILD.state,
          0,
          [
            [strings, r.env.slice(0, PROOF_MAX_ITEMS).map((n) => cutText(n, PROOF_NAME_BYTES))],
            [FD_RECORDS, r.fds.slice(0, PROOF_MAX_ITEMS)],
            [STR, cutText(r.limits, PROOF_TEXT_BYTES)],
          ],
          l,
        );
      default:
        return { ok: false, why: "type" };
    }
  } catch {
    return { ok: false, why: "type" };
  }
}

export function encodeJob(j: WireJob, l?: Limits): Encoded {
  l = checkLimits(l, FRAME_CAPS);
  return build(FROM_HOST.job, 0, [[JOB, j]], l);
}

// The result of an import. A value that does not fit the function's result type, or a frame over a cap, is sent as the
// host result: the child's import then fails and its call ends host-error. It never throws on a reply.
export function encodeResult(
  id: number,
  r: Reply,
  iface: string,
  fn: string,
  l?: Limits,
): { bytes: Uint8Array; fellBack: null | "type" | "over-cap" } {
  l = checkLimits(l, FRAME_CAPS);
  // An id that is not a u32 is written as 0, so the host frame itself always fits.
  const wire = fieldSize(U32, id) === undefined ? 0 : id;
  const host = (why: "type" | "over-cap") => ({
    bytes: fixed(FROM_HOST.result, wire, tagged(LAYOUTS.result.host, [])),
    fellBack: why,
  });
  if (wire !== id) return host("type");
  try {
    return encodeResultParts(id, r, iface, fn, l, host);
  } catch {
    // A reply object with a throwing getter or a revoked proxy.
    return host("type");
  }
}

function encodeResultParts(
  id: number,
  r: Reply,
  iface: string,
  fn: string,
  l: Limits | undefined,
  host: (why: "type" | "over-cap") => { bytes: Uint8Array; fellBack: "type" | "over-cap" },
): { bytes: Uint8Array; fellBack: null | "type" | "over-cap" } {
  let parts: Part[];
  switch (r.k) {
    case "ok": {
      if (typeof iface !== "string" || typeof fn !== "string") return host("type");
      if (
        !Object.hasOwn(WIT_RESULT_TYPES, iface) ||
        !Object.hasOwn(WIT_RESULT_TYPES[iface] as object, fn)
      )
        return host("type");
      const text = (WIT_RESULT_TYPES[iface] as { [f: string]: string })[fn] as string;
      // A void function's value is ignored, as jco ignores it.
      parts = tagged(LAYOUTS.result.ok, []);
      if (text !== "void") parts.push([WIT_TYPES[text] as FieldType, r.v]);
      break;
    }
    case "refuse":
      parts = tagged(LAYOUTS.result.refuse, [r.code, r.message]);
      break;
    case "unsupported":
      parts = tagged(LAYOUTS.result.unsupported, []);
      break;
    default:
      parts = tagged(LAYOUTS.result.host, []);
  }
  const e = build(FROM_HOST.result, id, parts, l);
  return e.ok
    ? { bytes: e.bytes, fellBack: null }
    : host(e.why === "over-cap" ? "over-cap" : "type");
}

const breach = (why: CodecBreach): { k: "breach"; why: CodecBreach } => ({ k: "breach", why });
const fault = (e: unknown): { k: "breach"; why: CodecBreach } | { k: "over-cap" } =>
  e instanceof WireFault
    ? e.why === "over-cap"
      ? { k: "over-cap" }
      : breach(e.why)
    : breach("bad-frame"); // the decoders throw only WireFault; anything else is still a refusal, never an escape

// The fields must fill the body exactly.
function finish(c: Cursor): void {
  if (c.pos !== c.body.length) throw new WireFault("bad-frame");
}

function decodeLog(c: Cursor): ChildMessage {
  // A range fault in a log frame is a bad log field; a short body is still a bad frame.
  const stream = readField(c, U8) as number;
  if (stream >= LOG_STREAMS.length) throw new WireFault("bad-log-field");
  const present = readField(c, U8) as number;
  if (present > 1) throw new WireFault("bad-log-field");
  let level: string | undefined;
  if (present === 1) {
    const i = readField(c, U8) as number;
    if (i >= LOG_LEVELS.length) throw new WireFault("bad-log-field");
    level = LOG_LEVELS[i];
  }
  const line = readField(c, STR) as string;
  finish(c);
  const e = Object.create(null) as LogLine;
  e.stream = LOG_STREAMS[stream] as LogLine["stream"];
  if (level !== undefined) e.level = level;
  e.line = line;
  const m = Object.create(null) as { t: "log"; e: LogLine };
  m.t = "log";
  m.e = e;
  return m;
}

function decodeDone(c: Cursor): ChildMessage {
  const kind = readField(c, U8) as number;
  if (kind > 3) throw new WireFault("bad-outcome");
  const outcome = Object.create(null) as { ok: boolean; value?: unknown; error?: unknown };
  if (kind === 3) {
    const error = Object.create(null) as { code: string; message: string; minted: boolean };
    error.code = readField(c, STR) as string;
    error.message = readField(c, STR) as string;
    // The minted bit is a bool; any other byte is an outcome the host cannot read.
    const minted = readField(c, U8) as number;
    if (minted > 1) throw new WireFault("bad-outcome");
    error.minted = minted === 1;
    outcome.ok = false;
    outcome.error = error;
  } else {
    outcome.ok = true;
    outcome.value =
      kind === 0 ? undefined : kind === 1 ? readField(c, BYTES) : readField(c, ENVELOPE);
  }
  finish(c);
  const m = Object.create(null) as { t: "done"; outcome: unknown; stray: false };
  m.t = "done";
  m.outcome = outcome;
  m.stray = false;
  return m;
}

function decodeCall(f: RawFrame, c: Cursor): ChildMessage {
  const iface = readField(c, STR) as string;
  const fn = readField(c, STR) as string;
  // Only the table's own names are ever looked up, and the table decides before any argument is read.
  if (!knownCall(iface, fn)) throw new WireFault("malformed");
  const types = (WIT_ARG_TYPES[iface] as { [f: string]: readonly string[] })[
    fn
  ] as readonly string[];
  const args: unknown[] = [];
  for (const text of types) args.push(readField(c, WIT_TYPES[text] as FieldType));
  finish(c);
  const m = Object.create(null) as ChildMessage & { t: "bridge" };
  m.t = "bridge";
  m.id = f.id;
  m.iface = iface;
  m.fn = fn;
  m.args = args;
  return m;
}

// One raw frame from a child. Items are counted across the frame and capped, since the child is untrusted.
export function decodeFromChild(f: RawFrame, l: Limits = {}): FromChildFrame {
  l = checkLimits(l, FRAME_CAPS);
  try {
    const known = Object.values(FROM_CHILD).includes(f.type as never);
    if (!known) return breach("bad-frame-type");
    const c = cursor(f.body, l.maxItems ?? MAX_LIST_ITEMS);
    // A call carries the request id; no other frame has one.
    if (f.type !== FROM_CHILD.call && f.id !== 0) return breach("bad-frame");
    switch (f.type) {
      case FROM_CHILD.hello: {
        const version = readField(c, U32) as number;
        // A layout this host may not know: refuse on the version without reading further.
        if (version !== PROTOCOL_VERSION) return { k: "hello", version };
        const pid = readField(c, U32) as number;
        const pin = readField(c, STR) as string;
        const integrity = readField(c, STR) as string;
        finish(c);
        return { k: "hello", version, pid, pin, integrity };
      }
      case FROM_CHILD.error: {
        const reason = readField(c, START_ERRORS) as StartError;
        finish(c);
        return { k: "start-error", reason };
      }
      case FROM_CHILD.call:
        return { k: "message", m: decodeCall(f, c) };
      case FROM_CHILD.log:
        return { k: "message", m: decodeLog(c) };
      default:
        return { k: "message", m: decodeDone(c) };
    }
  } catch (e) {
    return fault(e);
  }
}

function decodeProbe(type: number, c: Cursor): Probe {
  const p = Object.create(null) as Record<string, unknown>;
  switch (type) {
    case PROOF_FROM_HOST.grow:
      p.k = "grow";
      p.stopBytes = readField(c, SAFE);
      break;
    case PROOF_FROM_HOST.ping:
      p.k = "ping";
      break;
    case PROOF_FROM_HOST.loop:
      p.k = "loop";
      break;
    default:
      p.k = "report";
      p.fds = readField(c, FDS);
  }
  return p as Probe;
}

function decodeReply(c: Cursor, iface: string, fn: string): Reply {
  const kind = readField(c, U8) as number;
  switch (kind) {
    case 0: {
      if (
        !Object.hasOwn(WIT_RESULT_TYPES, iface) ||
        !Object.hasOwn(WIT_RESULT_TYPES[iface] as object, fn)
      )
        throw new WireFault("malformed");
      const text = (WIT_RESULT_TYPES[iface] as { [f: string]: string })[fn] as string;
      return { k: "ok", v: readField(c, WIT_TYPES[text] as FieldType) };
    }
    case 1: {
      const code = readField(c, STR) as string;
      const message = readField(c, STR) as string;
      return { k: "refuse", code, message };
    }
    case 2:
      return { k: "unsupported" };
    case 3:
      return { k: "host" };
    default:
      throw new WireFault("bad-frame");
  }
}

// One raw frame from the host, where the session expects a job or the result of one call. The host is trusted, so no
// item limit applies; the checks are the ones that keep a desync from being read as data.
export function decodeFromHost(
  f: RawFrame,
  expect:
    | { k: "first" } // a job or a probe
    | { k: "probe" }
    | { k: "job" }
    | { k: "result"; id: number; iface: string; fn: string },
  l: Limits = {},
): FromHostFrame {
  l = checkLimits(l, HOST_FRAME_CAPS);
  try {
    const isProbe = Object.values(PROOF_FROM_HOST).includes(f.type as never);
    // A tag of the other direction, a reserved one and an unknown one are all out of place.
    if (f.type !== FROM_HOST.job && f.type !== FROM_HOST.result && !isProbe)
      return breach("bad-frame-type");
    const c = cursor(f.body, l.maxItems ?? Number.POSITIVE_INFINITY);
    if (isProbe) {
      // A session that waits for a job or a result has no place for a probe.
      if (expect.k !== "first" && expect.k !== "probe") return breach("bad-frame-type");
      if (f.id !== 0) return breach("bad-frame");
      const probe = decodeProbe(f.type, c);
      finish(c);
      return { k: "probe", probe };
    }
    if (f.type === FROM_HOST.job) {
      if (expect.k !== "job" && expect.k !== "first") return { k: "unexpected" };
      if (f.id !== 0) return breach("bad-frame");
      const job = readField(c, JOB) as WireJob;
      finish(c);
      return { k: "job", job };
    }
    if (expect.k !== "result" || f.id !== expect.id) return { k: "unexpected" };
    const reply = decodeReply(c, expect.iface, expect.fn);
    finish(c);
    return { k: "result", reply };
  } catch (e) {
    return fault(e);
  }
}

function readCapped(c: Cursor, t: FieldType, cap: number): unknown {
  if (c.body.length - c.pos < 4 || c.view.getUint32(c.pos, true) > cap)
    throw new WireFault("bad-frame");
  return readField(c, t);
}

// The env names: the count and each name's byte length are checked against the caps before any name is decoded, so an
// oversize name is bad-frame even when its bytes are not valid UTF-8.
function readNames(c: Cursor): string[] {
  if (c.body.length - c.pos < 4) throw new WireFault("bad-frame");
  const n = c.view.getUint32(c.pos, true);
  if (n > PROOF_MAX_ITEMS || n * 4 > c.body.length - c.pos - 4) throw new WireFault("bad-frame");
  if (n > c.maxItems - c.items) throw new WireFault("over-cap");
  c.items += n;
  c.pos += 4;
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(readCapped(c, STR, PROOF_NAME_BYTES) as string);
  return out;
}

// One raw frame from a canary, where the host waits for the report of one kind. A canary is as hostile as any child: the tag
// decides before the id and before any field, counts are checked against the bytes present by readField, and the state
// report's own caps apply on top of the frame's. Never throws on a frame.
export function decodeReport(
  f: RawFrame,
  expect: Report["k"],
  l: Limits = {},
): { k: "report"; r: Report } | { k: "breach"; why: CodecBreach } | { k: "over-cap" } {
  l = checkLimits(l, FRAME_CAPS);
  try {
    if (!Object.hasOwn(PROOF_FROM_CHILD, expect) || f.type !== PROOF_FROM_CHILD[expect])
      return breach("bad-frame-type");
    if (f.id !== 0) return breach("bad-frame");
    const c = cursor(f.body, l.maxItems ?? MAX_LIST_ITEMS);
    const r = Object.create(null) as Record<string, unknown>;
    r.k = expect;
    if (expect === "grown") {
      r.reachedBytes = readField(c, SAFE);
      r.refused = readField(c, BOOL);
    } else if (expect === "pong") {
      r.heldBytes = readField(c, SAFE);
    } else {
      // The u32 at the cursor is the list count or the text's byte length, so an oversize field is refused before any
      // of it is decoded.
      const env = readNames(c);
      const fds = readCapped(c, FD_RECORDS, PROOF_MAX_ITEMS) as unknown[];
      const limits = readCapped(c, STR, PROOF_TEXT_BYTES) as string;
      r.env = env;
      r.fds = fds;
      r.limits = limits;
    }
    finish(c);
    return { k: "report", r: r as Report };
  } catch (e) {
    return fault(e);
  }
}

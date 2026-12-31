// The external executor's wire (ADR 0042 sections 2 and 3): the hello, refused and job records, and the selectors that
// decide which frames each half accepts. It reuses the process executor's frame header, field codecs and call, log, done
// and result frames; only the three records below are new. No node: import, so the core and the Worker front load it.
import type { Reply } from "../dispatch.ts";
import { REFUSED_REASONS, type RefusedReason } from "../forwarding.ts";
import {
  build,
  type ChildMessage,
  checkLimits,
  decodeFromChild,
  decodeFromHost,
  type Encoded,
  FROM_CHILD,
  FROM_HOST,
  HEADER_BYTES,
  LAYOUTS,
  MAX_LIST_ITEMS,
} from "../process/frames.ts";
import type { Reach } from "../process/options.ts";
import type { RawFrame } from "../process/reader.ts";
import {
  type CodecBreach,
  cursor,
  type FieldType,
  fieldSize,
  readField,
  utf8Length,
  WireFault,
  writeField,
  writer,
} from "../process/wire.ts";
import { parseTree, type Tree } from "../workerd/slots.ts";

// The wire changes in place at 1 until a release ships it (ADR 0042).
export const WIRE = 1;
export const TAGS = { hello: 0x41, refused: 0x42, job: 0xc1 } as const;
export const REUSED = {
  call: FROM_CHILD.call,
  log: FROM_CHILD.log,
  done: FROM_CHILD.done,
  result: FROM_HOST.result,
} as const;
// Whole frames, header included.
export const CAP = {
  hello: 32_768,
  refused: 64,
  log: 4_116,
  job: 67_108_864,
  call: 67_108_864,
  result: 67_108_864,
  done: 67_108_864,
} as const;
export const MAX_JOB_MS = 2_147_483_647;
export const MAX_CORRELATION_BYTES = 128;
export { REFUSED_REASONS, type RefusedReason };
export type Preset = "bubblewrap" | "uid" | "operator" | "none";
export type Containment = Readonly<{
  preset: Preset;
  presetVersion: string;
  reach: Reach;
  uncontained: boolean;
  notContained: readonly string[];
}>;
export type ExecutorHello = Readonly<{
  wire: number;
  runnerVersion: string;
  auth: "none";
  transport: "unix" | "loopback";
  pin: string;
  integrityDigest: string;
  memoryLimitBytes: number;
  maxMemoryBytes: number;
  maxComponentBytes: number;
  maxOutputBytes: number;
  containment: Containment;
}>;
export type PinnedFacts = Readonly<
  Omit<ExecutorHello, "containment"> & {
    containment: Readonly<{ preset: Preset; reach: Reach; uncontained: boolean }>;
  }
>;
export type JobOp =
  | { k: "invoke"; source: string; input: Uint8Array; ms: number }
  | { k: "validate"; source: string }
  | { k: "compile"; component: Uint8Array; recompile: boolean }
  | {
      k: "wasm-invoke";
      artifact: Uint8Array;
      expectedSha256: string;
      fuel: number;
      memoryBytes: number;
      input: Uint8Array;
      ms: number;
    };
export type ExternalJob = {
  http: boolean;
  heapBytes?: number;
  log: boolean;
  tree?: Tree;
  correlationId?: string;
  op: JobOp;
};

const U32: FieldType = { k: "u32" };
const U8: FieldType = { k: "u8" };
const SAFE: FieldType = { k: "safe" };
const F64: FieldType = { k: "f64" };
const BOOL: FieldType = { k: "bool" };
const STR: FieldType = { k: "string" };
const BYTES: FieldType = { k: "bytes" };
const record = (
  ...fields: readonly (readonly [string, FieldType] | readonly [string, FieldType, true])[]
): FieldType => ({
  k: "record",
  fields: fields.map((f) => ({ name: f[0], type: f[1], optional: f[2] === true })),
});
const enumOf = (...cases: readonly string[]): FieldType => ({ k: "enum", cases });

const MAX_VERSION_BYTES = 64;
const MAX_NOT_CONTAINED = 32;
const MAX_NOT_CONTAINED_BYTES = 256;
const ID_PATTERN = /^[\x21-\x7e]+$/;
// Decoded records have no prototype, so nothing on Object.prototype can stand in for an absent optional field.
const bare = <T extends object>(o: T): T => Object.assign(Object.create(null) as T, o);

const HELLO_TYPE = record(
  ["wire", U32],
  ["runnerVersion", STR],
  ["auth", enumOf("none")],
  ["transport", enumOf("unix", "loopback")],
  ["pin", STR],
  ["integrityDigest", STR],
  ["memoryLimitBytes", SAFE],
  ["maxMemoryBytes", U32],
  ["maxComponentBytes", U32],
  ["maxOutputBytes", U32],
  [
    "containment",
    record(
      ["preset", enumOf("bubblewrap", "uid", "operator", "none")],
      ["presetVersion", STR],
      ["reach", enumOf("test", "floor", "skip")],
      ["uncontained", BOOL],
      ["notContained", { k: "list", of: STR }],
    ),
  ],
);
const REFUSED_TYPE = enumOf(...REFUSED_REASONS);
const OP_CASES: readonly { tag: JobOp["k"]; type: FieldType }[] = [
  { tag: "invoke", type: record(["source", STR], ["input", BYTES], ["ms", F64]) },
  { tag: "validate", type: record(["source", STR]) },
  { tag: "compile", type: record(["component", BYTES], ["recompile", BOOL]) },
  {
    tag: "wasm-invoke",
    type: record(
      ["artifact", BYTES],
      ["expectedSha256", STR],
      ["fuel", SAFE],
      ["memoryBytes", U32],
      ["input", BYTES],
      ["ms", F64],
    ),
  },
];
const SHARED_FIELDS = [
  ["http", BOOL],
  ["heapBytes", U32, true],
  ["log", BOOL],
  ["tree", record(["token", STR], ["tenant", STR, true], ["nested", BOOL, true]), true],
  ["correlationId", STR, true],
] as const;
const SHARED_TYPE = record(...SHARED_FIELDS);
const JOB_TYPE = record(...SHARED_FIELDS, ["op", { k: "variant", cases: OP_CASES }]);

// Reviewed input of the golden digest: a change to any record or tag, or to a reused frame's layout, changes it. The
// wire changes in place at 1 until a release ships it (ADR 0042).
export const WIRE_SHAPE: Readonly<Record<string, unknown>> = {
  wire: WIRE,
  tags: TAGS,
  reused: REUSED,
  reusedLayouts: LAYOUTS,
  cap: CAP,
  hello: HELLO_TYPE,
  job: JOB_TYPE,
  refused: REFUSED_TYPE,
  checks: {
    maxVersionBytes: MAX_VERSION_BYTES,
    maxNotContained: MAX_NOT_CONTAINED,
    maxNotContainedBytes: MAX_NOT_CONTAINED_BYTES,
    maxJobMs: MAX_JOB_MS,
    maxCorrelationBytes: MAX_CORRELATION_BYTES,
    idPattern: ID_PATTERN.source,
  },
};

const isString = (v: unknown): v is string => typeof v === "string";
const tooLong = (v: unknown, max: number): boolean => !isString(v) || utf8Length(v) > max;

// The limits a hello carries beyond its field types, shared by the encoder and the decoder.
function helloWithinLimits(h: ExecutorHello): boolean {
  const c = h.containment;
  if (tooLong(h.runnerVersion, MAX_VERSION_BYTES) || tooLong(c.presetVersion, MAX_VERSION_BYTES))
    return false;
  const n = c.notContained;
  if (!Array.isArray(n) || n.length > MAX_NOT_CONTAINED) return false;
  return n.every((s) => !tooLong(s, MAX_NOT_CONTAINED_BYTES));
}

export function encodeServerHello(h: ExecutorHello): Encoded {
  try {
    if (!helloWithinLimits(h)) return { ok: false, why: "type" };
    const limits = checkLimits({ maxFrameBytes: CAP.hello }, {});
    return build(TAGS.hello, 0, [[HELLO_TYPE, h]], limits);
  } catch {
    return { ok: false, why: "type" };
  }
}

export function encodeExternalJob(j: ExternalJob): Encoded {
  try {
    const wire = { ...j, op: { tag: j.op.k, val: j.op } };
    const limits = checkLimits({ maxFrameBytes: CAP.job }, {});
    return build(TAGS.job, 0, [[JOB_TYPE, wire]], limits);
  } catch {
    return { ok: false, why: "type" };
  }
}

export function encodeRefused(reason: RefusedReason): Uint8Array {
  if (fieldSize(REFUSED_TYPE, reason) === undefined) throw new Error("not a refusal reason");
  const total = HEADER_BYTES + 1;
  const w = writer(total);
  w.view.setUint32(0, total - 4, true);
  w.bytes[4] = TAGS.refused;
  w.pos = HEADER_BYTES;
  writeField(w, REFUSED_TYPE, reason);
  return w.bytes;
}

export type FromServer =
  | { k: "hello"; hello: ExecutorHello }
  | { k: "wire"; wire: number }
  | { k: "refused"; reason: RefusedReason }
  | { k: "message"; m: ChildMessage }
  | { k: "breach"; why: CodecBreach | "over-cap" };

const breach = (why: CodecBreach | "over-cap"): { k: "breach"; why: CodecBreach | "over-cap" } => ({
  k: "breach",
  why,
});
const whyOf = (e: unknown): CodecBreach | "over-cap" =>
  e instanceof WireFault ? e.why : "bad-frame"; // the readers throw only WireFault; anything else is still a refusal
const frameBytes = (f: RawFrame): number => HEADER_BYTES + f.body.length;
const noItemCap = Number.POSITIVE_INFINITY;

function finished(c: { pos: number; body: Uint8Array }): void {
  if (c.pos !== c.body.length) throw new WireFault("bad-frame");
}

function decodeHello(f: RawFrame): FromServer {
  try {
    if (f.id !== 0) return breach("bad-frame");
    // The layout is only known for this wire; any other number is reported alone, so the front can name it.
    const wire = readField(cursor(f.body, noItemCap), U32) as number;
    if (wire !== WIRE) return { k: "wire", wire };
    const c = cursor(f.body, noItemCap);
    const hello = readField(c, HELLO_TYPE) as ExecutorHello;
    finished(c);
    if (!helloWithinLimits(hello)) return breach("malformed");
    return bare({ k: "hello", hello });
  } catch (e) {
    return breach(whyOf(e));
  }
}

function decodeRefused(f: RawFrame): FromServer {
  try {
    if (f.id !== 0) return breach("bad-frame");
    const c = cursor(f.body, noItemCap);
    const reason = readField(c, REFUSED_TYPE) as RefusedReason;
    finished(c);
    return bare({ k: "refused", reason });
  } catch (e) {
    return breach(whyOf(e));
  }
}

// The front reads only the server's tags: its own hello and refusal, and the child's call, log and done frames.
export function selectFromServer(f: RawFrame): FromServer {
  try {
    switch (f.type) {
      case TAGS.hello:
        return frameBytes(f) > CAP.hello ? breach("over-cap") : decodeHello(f);
      case TAGS.refused:
        return frameBytes(f) > CAP.refused ? breach("over-cap") : decodeRefused(f);
      case REUSED.call:
      case REUSED.log:
      case REUSED.done: {
        const cap = f.type === REUSED.call ? CAP.call : f.type === REUSED.log ? CAP.log : CAP.done;
        if (frameBytes(f) > cap) return breach("over-cap");
        const d = decodeFromChild(f, { maxItems: MAX_LIST_ITEMS });
        if (d.k === "message") return d;
        if (d.k === "breach") return breach(d.why);
        return d.k === "over-cap" ? breach("over-cap") : breach("bad-frame-type");
      }
      default:
        return breach("bad-frame-type");
    }
  } catch (e) {
    return breach(whyOf(e));
  }
}

export type FromFront =
  | { k: "job"; job: ExternalJob }
  | { k: "bad-job" }
  | { k: "result"; reply: Reply }
  | { k: "breach"; why: CodecBreach | "over-cap" };

// A job the server must answer bad-job for, whatever its bytes decoded to.
export function checkJob(j: ExternalJob): boolean {
  try {
    const op = j.op;
    if (op.k === "invoke" || op.k === "wasm-invoke") {
      const ms = op.ms;
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0 || ms > MAX_JOB_MS)
        return false;
    }
    if (parseTree(j.tree) === null) return false;
    const id = j.correlationId;
    if (
      id !== undefined &&
      (!isString(id) || id.length > MAX_CORRELATION_BYTES || !ID_PATTERN.test(id))
    )
      return false;
    return true;
  } catch {
    return false;
  }
}

function decodeJob(f: RawFrame): FromFront {
  try {
    if (f.id !== 0) return breach("bad-frame");
    const c = cursor(f.body, noItemCap);
    const shared = readField(c, SHARED_TYPE) as Omit<ExternalJob, "op">;
    const index = readField(c, U8) as number;
    const kase = OP_CASES[index];
    // An op this server does not know is the front's mistake to answer, not a broken stream.
    if (!kase) return { k: "bad-job" };
    const val = readField(c, kase.type) as Record<string, unknown>;
    finished(c);
    const job = bare({ ...shared, op: bare({ k: kase.tag, ...val }) }) as ExternalJob;
    return checkJob(job) ? bare({ k: "job", job }) : { k: "bad-job" };
  } catch (e) {
    return breach(whyOf(e));
  }
}

// The server reads only the front's tags: a job, and the result of a call it made.
export function selectFromFront(
  f: RawFrame,
  expect: { k: "job" } | { k: "result"; id: number; iface: string; fn: string },
): FromFront {
  try {
    if (f.type === TAGS.job && expect.k === "job")
      return frameBytes(f) > CAP.job ? breach("over-cap") : decodeJob(f);
    if (f.type === REUSED.result && expect.k === "result") {
      if (frameBytes(f) > CAP.result) return breach("over-cap");
      const d = decodeFromHost(f, expect, { maxItems: MAX_LIST_ITEMS });
      if (d.k === "result") return d;
      if (d.k === "breach") return breach(d.why);
      return d.k === "over-cap" ? breach("over-cap") : breach("bad-frame");
    }
    return breach("bad-frame-type");
  } catch (e) {
    return breach(whyOf(e));
  }
}

export function pinnedOf(h: ExecutorHello): PinnedFacts {
  const c = h.containment;
  return {
    wire: h.wire,
    runnerVersion: h.runnerVersion,
    auth: h.auth,
    transport: h.transport,
    pin: h.pin,
    integrityDigest: h.integrityDigest,
    memoryLimitBytes: h.memoryLimitBytes,
    maxMemoryBytes: h.maxMemoryBytes,
    maxComponentBytes: h.maxComponentBytes,
    maxOutputBytes: h.maxOutputBytes,
    containment: { preset: c.preset, reach: c.reach, uncontained: c.uncontained },
  };
}

// The fields a reconnect's hello changed from the first, by name and in the hello's order.
export function differingFields(pinned: PinnedFacts, h: ExecutorHello): readonly string[] {
  const now = pinnedOf(h);
  const out: string[] = [];
  const top = [
    "wire",
    "runnerVersion",
    "auth",
    "transport",
    "pin",
    "integrityDigest",
    "memoryLimitBytes",
    "maxMemoryBytes",
    "maxComponentBytes",
    "maxOutputBytes",
  ] as const;
  for (const k of top) if (pinned[k] !== now[k]) out.push(k);
  for (const k of ["preset", "reach", "uncontained"] as const)
    if (pinned.containment[k] !== now.containment[k]) out.push("containment." + k);
  return out;
}

// Text from the server is shown only after this: one "?" per code point outside 0x20 to 0x7e.
export function printableAscii(s: string): string {
  return s.replace(/[^\x20-\x7e]/gu, "?");
}

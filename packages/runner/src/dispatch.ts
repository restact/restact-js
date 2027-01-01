// The import bridge's host side (ADR 0023 section 3): what an executor may send, and what the host takes from it.
// An executor's messages are hostile, so this module re-checks what the executor's own code would have: ids and the
// one-request-at-a-time rule, the WIT names and argument types, log lines, and the outcome's shape and `minted` bit.
// It has no node: import, so every transport (thread, child, Worker) shares it.
import { isU8, RUNNER_CODES } from "./call.ts";
import type { LogLine } from "./forwarding.ts";
import { isObj, own, readOwnDirect } from "./own.ts";
import type { Outcome } from "./runner.ts";
import { cutRaw, escapeAndCut, type LogEntry, MAX_LINE_BYTES } from "./stubs.ts";
import { WASM_CODES } from "./wasmCodes.ts";
import { LOG_LEVELS, LOG_STREAMS, WIT_ARG_TYPES, WIT_TYPES, type WitType } from "./wit.ts";

// The table lives in wit.ts, where the byte codec reads it too.
export { WIT_ARG_TYPES };

export type Breach =
  | "wrong-id"
  | "message-while-outstanding"
  | "idle-message"
  | "unread-reply"
  | "malformed"
  | "log-flood"
  | "bad-log-field"
  | "bad-outcome"
  // The byte channel's faults (process/frames.ts): a frame that does not parse, a tag out of place, ill-formed UTF-8.
  | "bad-frame"
  | "bad-frame-type"
  | "bad-utf8";

export type Verdict =
  | { k: "ignore" }
  | { k: "breach"; why: Breach }
  | { k: "log"; entry: LogEntry; raw: LogLine }
  | { k: "bridge"; id: number; iface: string; fn: string; args: unknown[] }
  | { k: "done"; outcome: Outcome<Uint8Array>; stray: boolean };

// What the host answers a request with (the scheduler's replies).
export type Reply =
  | { k: "ok"; v: unknown }
  | { k: "refuse"; code: string; message: string }
  | { k: "unsupported" }
  | { k: "host" };

export const WORKER_FAILED = "the worker failed during the call";
const MAX_LINES = 64;
// What one forwarding job's refusal pairs may cost: its front is not the embedder, so the host bounds what it keeps.
export const MAX_HANDED_BYTES = 4_194_304;
const PAIR_BYTES = 320; // one pair's cost beside its text, with a map entry and a set for a new code
const STREAMS: readonly unknown[] = LOG_STREAMS;
const LEVELS: readonly unknown[] = LOG_LEVELS;
// Codes the host can attest on its own when an executor claims them: the runner build's, and the two it always mints.
const HELD_CODES: ReadonlySet<string> = new Set([
  "trap",
  "memory-limit",
  "host-error",
  ...RUNNER_CODES,
  ...WASM_CODES,
]);
// A minted detail of these codes is the guest's text, not the host's.
const CHILD_TEXT: ReadonlySet<string> = new Set(["trap", "invalid-verb-response"]);

const BAD = Symbol("bad");
type Decoder = (v: unknown) => unknown;

const str: Decoder = (v) => (typeof v === "string" ? v : BAD);
const num: Decoder = (v) => (typeof v === "number" ? v : BAD);
const bool: Decoder = (v) => (typeof v === "boolean" ? v : BAD);
// A copy: the executor's view may sit on shared memory it can still write.
const u8: Decoder = (v) => (isU8(v) ? new Uint8Array(v) : BAD);
const maybe =
  (d: Decoder): Decoder =>
  (v) =>
    v === undefined ? undefined : d(v);
const list =
  (d: Decoder): Decoder =>
  (v) => {
    if (!Array.isArray(v)) return BAD;
    const out: unknown[] = [];
    for (let i = 0; i < v.length; i++) {
      const x = d(v[i]);
      if (x === BAD) return BAD;
      out.push(x);
    }
    return out;
  };
// A record gets the table's keys and a null prototype; nothing else the executor sent survives.
const record =
  (fields: readonly { name: string; d: Decoder; optional: boolean }[]): Decoder =>
  (v) => {
    if (!isObj(v)) return BAD;
    const out = Object.create(null) as Record<string, unknown>;
    for (const f of fields) {
      const raw = readOwnDirect(v, f.name);
      if (raw === undefined) {
        if (f.optional) continue;
        return BAD;
      }
      const x = f.d(raw);
      if (x === BAD) return BAD;
      out[f.name] = x;
    }
    return out;
  };
const u64: Decoder = (v) => (typeof v === "bigint" ? v : BAD);
const none: Decoder = (v) => (v === undefined ? undefined : BAD);
const tuple =
  (members: readonly Decoder[]): Decoder =>
  (v) => {
    if (!Array.isArray(v) || v.length !== members.length) return BAD;
    const out: unknown[] = [];
    for (let i = 0; i < members.length; i++) {
      const x = (members[i] as Decoder)(v[i]);
      if (x === BAD) return BAD;
      out.push(x);
    }
    return out;
  };
// A variant is { tag, val } with a null prototype; the tag must be one of the table's cases.
const variant =
  (cases: readonly { tag: string; d: Decoder | null }[]): Decoder =>
  (v) => {
    if (!isObj(v)) return BAD;
    const tag = readOwnDirect(v, "tag");
    const c = cases.find((x) => x.tag === tag);
    if (!c) return BAD;
    const out = Object.create(null) as Record<string, unknown>;
    out.tag = c.tag;
    if (c.d) {
      const x = c.d(readOwnDirect(v, "val"));
      if (x === BAD) return BAD;
      out.val = x;
    }
    return out;
  };

// A decoder from a WIT type's structure, so the byte codec and this one cannot disagree about a field. The recursion
// follows the table, which wit.ts bounds, and never the value.
function fromWit(t: WitType): Decoder {
  switch (t.k) {
    case "string":
      return str;
    case "f64":
      return num;
    case "u64":
      return u64;
    case "bool":
      return bool;
    case "bytes":
      return u8;
    case "void":
      return none;
    case "option":
      return maybe(fromWit(t.of));
    case "list":
      return list(fromWit(t.of));
    case "tuple":
      return tuple(t.of.map(fromWit));
    case "record":
      return record(
        t.fields.map((f) => ({ name: f.name, d: fromWit(f.type), optional: f.optional })),
      );
    case "variant":
      return variant(t.cases.map((c) => ({ tag: c.tag, d: c.type ? fromWit(c.type) : null })));
    case "enum":
      return (v) => (typeof v === "string" && t.cases.includes(v) ? v : BAD);
  }
}

const DECODERS = new Map<string, Decoder>(
  Object.entries(WIT_TYPES).map(([text, t]) => [text, fromWit(t)]),
);

// The arguments an executor sent, rebuilt from the table; undefined when the count or a type is wrong. A trailing
// optional parameter may be left off, and is then passed as undefined.
function decodeArgs(iface: string, fn: string, args: unknown): unknown[] | undefined {
  const types = WIT_ARG_TYPES[iface]?.[fn];
  if (!types || !Array.isArray(args)) return undefined;
  let required = types.length;
  while (required > 0 && (types[required - 1] as string).endsWith("| undefined")) required--;
  if (args.length < required || args.length > types.length) return undefined;
  const out: unknown[] = [];
  for (let i = 0; i < types.length; i++) {
    const x = (DECODERS.get(types[i] as string) as Decoder)(args[i]);
    if (x === BAD) return undefined;
    out.push(x);
  }
  return out;
}

// A compile's envelope, rebuilt from its four fields.
function envelope(v: unknown): Outcome<Uint8Array> | undefined {
  if (!isObj(v)) return undefined;
  const hash = str(readOwnDirect(v, "artifactSha256"));
  const imports = list(str)(readOwnDirect(v, "imports"));
  const functions = list(str)(readOwnDirect(v, "functions"));
  const artifact = u8(readOwnDirect(v, "artifact"));
  if (hash === BAD || imports === BAD || functions === BAD || artifact === BAD) return undefined;
  // The outcome's value type is the run's; the pool reads a compile's value as its own Envelope.
  return {
    ok: true,
    value: { artifactSha256: hash, imports, functions, artifact } as unknown as Uint8Array,
  };
}

const cutDetail = (text: string) => escapeAndCut(text).line.slice(1, -1);

// A passed-on error message is capped as a log line is: an executor's text of any size would otherwise reach the core.
const cutBuf = new Uint8Array(MAX_LINE_BYTES);
const utf8 = new TextEncoder();
// A prefix of at most MAX_LINE_BYTES UTF-8 bytes; encodeInto stops before a character that does not fit, so no code
// point is split and the work is bounded by the cap, not the message. The copy lets the original be freed: a slice
// would keep the whole string alive.
const cutMessage = (text: string) => {
  const { read } = utf8.encodeInto(text, cutBuf);
  return read === text.length ? text : structuredClone(text.slice(0, read));
};

// The outcome's shape, rebuilt; undefined when it is not one. `minted` is the executor's claim and holds only when the
// host can derive it: the pair is one this job was handed, or the build attests the code. A minted claim of
// `unavailable` that no handed pair backs says the call may have written, so it is a minted host-error. Nothing else the executor sent
// (a retryAfterMs among it) is kept.
function checkOutcome(
  claim: unknown,
  handed: ReadonlyMap<string, ReadonlySet<string>>,
  expect: Expect,
): Outcome<Uint8Array> | undefined {
  if (!isObj(claim)) return undefined;
  const ok = readOwnDirect(claim, "ok");
  if (ok === true) {
    const v = readOwnDirect(claim, "value");
    if (expect === "none")
      return v === undefined ? { ok: true, value: undefined as never } : undefined;
    if (expect === "bytes") {
      if (!isU8(v)) return undefined;
      const out: Outcome<Uint8Array> = { ok: true, value: new Uint8Array(v) };
      // An executor's optional count is diagnostic only. Never use it to grant credit.
      const n = own(claim, "computeUnits");
      if (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 4_000_000)
        return { ...out, computeUnits: n };
      return out;
    }
    return envelope(v);
  }
  if (ok !== false) return undefined;
  const e = readOwnDirect(claim, "error");
  if (!isObj(e)) return undefined;
  const code = readOwnDirect(e, "code");
  const message = readOwnDirect(e, "message");
  const minted = readOwnDirect(e, "minted");
  if (typeof code !== "string" || typeof message !== "string" || typeof minted !== "boolean")
    return undefined;
  // A map by code, so a message of any length is hashed once and never serialized.
  const given = handed.get(code)?.has(message) === true;
  // Only a minted claim is the host's word; a verb's own unminted `unavailable` is the verb's and passes through.
  if (code === "unavailable" && minted && !given)
    return { ok: false, error: { code: "host-error", message: WORKER_FAILED, minted: true } };
  const held = minted && (given || HELD_CODES.has(code));
  // A minted host-error the host did not hand carries a fixed text, so a worker cannot pick a core-owned message.
  // A handed pair is the host's own text; any other message is cut, after `given` and `held` were decided on all of it.
  const text = given
    ? message
    : held && code === "host-error"
      ? WORKER_FAILED
      : held && CHILD_TEXT.has(code)
        ? cutDetail(message)
        : cutMessage(message);
  return { ok: false, error: { code, message: text, minted: held } };
}

// The value a successful outcome carries: a run's bytes, a validate's nothing, a compile's envelope.
export type Expect = "bytes" | "none" | "envelope";

export type Dispatch = {
  // A job is handed to the executor: its log budget and the pairs handed over start again. With maxHanded, a pair that
  // would pass it is not recorded, so a claim of it falls to checkOutcome's safe side.
  begin(expect: Expect, maxHanded?: number): void;
  // One raw message; `hasJob` is whether the executor holds a job.
  accept(raw: unknown, hasJob: boolean): Verdict;
  // The reply to the request taken last. A refusal's pair, and the unsupported-feature pair, are then ones the host
  // handed over.
  replied(r: Reply, iface: string, fn: string): void;
};

// One per executor: request ids count up for its whole life.
export function createDispatch(): Dispatch {
  let seen = 0;
  let first = true;
  let outstanding = false;
  let lines = 0;
  let handed = new Map<string, Set<string>>();
  let expect: Expect = "bytes";
  let room = Infinity;
  const breach = (why: Breach): Verdict => ({ k: "breach", why });
  const hand = (code: string, message: string): void => {
    const messages = handed.get(code);
    if (messages?.has(message)) return;
    const cost = 2 * (code.length + message.length) + PAIR_BYTES;
    if (cost > room) return;
    room -= cost;
    if (messages) messages.add(message);
    else handed.set(code, new Set([message]));
  };

  const log = (e: unknown): Verdict => {
    if (lines++ >= MAX_LINES) return breach("log-flood");
    if (!isObj(e)) return breach("malformed");
    const stream = readOwnDirect(e, "stream");
    const level = readOwnDirect(e, "level");
    const line = readOwnDirect(e, "line");
    if (typeof line !== "string") return breach("malformed");
    if (!STREAMS.includes(stream) || (level !== undefined && !LEVELS.includes(level)))
      return breach("bad-log-field");
    // The executor sends the raw text, cut just past 4 KiB; the host escapes it, once.
    const c = escapeAndCut(line);
    // The raw form is for a forwarding job, whose front escapes it once; it has passed the same checks as the entry.
    return {
      k: "log",
      raw: {
        stream: stream as LogLine["stream"],
        ...(level === undefined ? {} : { level: level as string }),
        line: cutRaw(line).line,
      },
      entry: {
        stream: stream as LogEntry["stream"],
        ...(level === undefined ? {} : { level: level as string }),
        line: c.line,
        truncated: c.truncated,
      },
    };
  };

  const bridge = (m: object): Verdict => {
    const id = readOwnDirect(m, "id");
    if (typeof id !== "number" || id !== seen + 1) return breach("wrong-id");
    const iface = readOwnDirect(m, "iface");
    const fn = readOwnDirect(m, "fn");
    if (typeof iface !== "string" || typeof fn !== "string") return breach("malformed");
    // Only WIT names are ever looked up, and the table's own keys decide that.
    if (!Object.hasOwn(WIT_ARG_TYPES, iface) || !Object.hasOwn(WIT_ARG_TYPES[iface] as object, fn))
      return breach("malformed");
    const args = decodeArgs(iface, fn, readOwnDirect(m, "args"));
    if (!args) return breach("malformed");
    seen = id;
    outstanding = true;
    return { k: "bridge", id, iface, fn, args };
  };

  return {
    begin(e, maxHanded) {
      room = maxHanded ?? Infinity;
      lines = 0;
      handed = new Map();
      expect = e;
    },
    accept(raw, hasJob) {
      // A ready is the executor saying it is up, and only its first message can be one; later it is a message like any other.
      const wasFirst = first;
      first = false;
      if (wasFirst && isObj(raw) && readOwnDirect(raw, "t") === "ready") return { k: "ignore" };
      if (outstanding) return breach("message-while-outstanding");
      if (!hasJob) return breach("idle-message");
      if (!isObj(raw)) return breach("malformed");
      switch (readOwnDirect(raw, "t")) {
        case "log":
          return log(readOwnDirect(raw, "e"));
        case "bridge":
          return bridge(raw);
        case "done": {
          const outcome = checkOutcome(readOwnDirect(raw, "outcome"), handed, expect);
          if (!outcome) return breach("bad-outcome");
          return { k: "done", outcome, stray: readOwnDirect(raw, "stray") !== false };
        }
        // The executor's own finding: a child that sends again while a write of the host's is still unfinished.
        case "breach":
          return breach(
            readOwnDirect(raw, "why") === "unread-reply" ? "unread-reply" : "malformed",
          );
        default:
          return breach("malformed");
      }
    },
    replied(r, iface, fn) {
      outstanding = false;
      if (r.k === "refuse") hand(r.code, r.message);
      else if (r.k === "unsupported") hand("unsupported-feature", `${iface}.${fn} is not supplied`);
    },
  };
}

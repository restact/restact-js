// The import bridge's host side (ADR 0023 section 3): what an executor may send, and what the host takes from it.
// An executor's messages are hostile, so this module re-checks what the executor's own code would have: ids and the
// one-request-at-a-time rule, the WIT names and argument types, log lines, and the outcome's shape and `minted` bit.
// It has no node: import, so every transport (thread, child, Worker) shares it.
import { isU8, type Outcome, RUNNER_CODES } from "./runner.ts";
import { escapeAndCut, type LogEntry } from "./stubs.ts";
import { WASM_CODES } from "./wasm.ts";

// jco's type text for each argument of every function a verb can reach. A test compares it with gen/.
export const WIT_ARG_TYPES: { [iface: string]: { [fn: string]: readonly string[] } } = {
  compose: {
    invoke: ["string", "Uint8Array"],
  },
  event: {
    publish: ["string", "string", "string"],
  },
  identity: {
    subject: [],
    isAnonymous: [],
    roles: [],
    scopes: [],
    groups: [],
    claim: ["string"],
    invoker: [],
    actor: [],
    subjectKind: [],
  },
  llm: {
    complete: ["CompletionRequest"],
  },
  object: {
    path: [],
    get: ["string"],
    set: ["string", "PropertyValue"],
    getAt: ["string", "string"],
    setAt: ["string", "string", "PropertyValue"],
    setAtIf: ["string", "string", "PropertyValue", "PropertyValue | undefined"],
    remove: ["string"],
    removeAt: ["string", "string"],
    setSubject: ["string"],
    setSubjectAt: ["string", "string"],
    shape: [],
    shapeAt: ["string"],
    getBytes: [],
    getBytesAt: ["string"],
    query: [
      "string",
      "string | undefined",
      "boolean",
      "[string, string] | undefined",
      "number",
      "QueryCursor | undefined",
    ],
    setBytes: ["string", "Uint8Array"],
    setBytesAt: ["string", "string", "Uint8Array"],
  },
  request: {
    method: [],
    header: ["string"],
  },
  response: {
    setStatus: ["number"],
    setHeader: ["string", "string"],
    setContentType: ["string"],
  },
};

export type Breach =
  | "wrong-id"
  | "message-while-outstanding"
  | "idle-message"
  | "unread-reply"
  | "malformed"
  | "log-flood"
  | "bad-log-field"
  | "bad-outcome";

export type Verdict =
  | { k: "ignore" }
  | { k: "breach"; why: Breach }
  | { k: "log"; entry: LogEntry }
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
const STREAMS: readonly unknown[] = ["log", "stderr"];
const LEVELS: readonly unknown[] = ["trace", "debug", "info", "warn", "error"];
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

const isObj = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);
// An own data property only: a hostile value's prototype is never read.
const own = (o: object, k: string): unknown =>
  Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined;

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
  (fields: { [k: string]: { d: Decoder; optional?: true } }): Decoder =>
  (v) => {
    if (!isObj(v)) return BAD;
    const out = Object.create(null) as Record<string, unknown>;
    for (const [k, f] of Object.entries(fields)) {
      const raw = own(v, k);
      if (raw === undefined) {
        if (f.optional) continue;
        return BAD;
      }
      const x = f.d(raw);
      if (x === BAD) return BAD;
      out[k] = x;
    }
    return out;
  };
const propertyValue: Decoder = (v) => {
  const r = record({ tag: { d: str }, val: { d: str } })(v) as Record<string, unknown> | typeof BAD;
  return r !== BAD && (r.tag === "text" || r.tag === "json") ? r : BAD;
};
const pair: Decoder = (v) => {
  if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== "string" || typeof v[1] !== "string")
    return BAD;
  return [v[0], v[1]];
};

const DECODERS: { [type: string]: Decoder } = {
  string: str,
  "string | undefined": maybe(str),
  number: num,
  boolean: bool,
  Uint8Array: u8,
  PropertyValue: propertyValue,
  "PropertyValue | undefined": maybe(propertyValue),
  "[string, string] | undefined": maybe(pair),
  "QueryCursor | undefined": maybe(record({ orderValue: { d: str }, path: { d: str } })),
  CompletionRequest: record({
    connector: { d: str },
    system: { d: str, optional: true },
    messages: { d: list(record({ role: { d: str }, content: { d: str } })) },
    model: { d: str, optional: true },
    maxOutputTokens: { d: num, optional: true },
    temperature: { d: num, optional: true },
  }),
};
for (const fns of Object.values(WIT_ARG_TYPES))
  for (const types of Object.values(fns))
    for (const t of types)
      if (!Object.hasOwn(DECODERS, t)) throw new Error(`no decoder for the WIT type ${t}`);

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
    const x = (DECODERS[types[i] as string] as Decoder)(args[i]);
    if (x === BAD) return undefined;
    out.push(x);
  }
  return out;
}

// A compile's envelope, rebuilt from its four fields.
function envelope(v: unknown): Outcome<Uint8Array> | undefined {
  if (!isObj(v)) return undefined;
  const hash = str(own(v, "artifactSha256"));
  const imports = list(str)(own(v, "imports"));
  const functions = list(str)(own(v, "functions"));
  const artifact = u8(own(v, "artifact"));
  if (hash === BAD || imports === BAD || functions === BAD || artifact === BAD) return undefined;
  // The outcome's value type is the run's; the pool reads a compile's value as its own Envelope.
  return {
    ok: true,
    value: { artifactSha256: hash, imports, functions, artifact } as unknown as Uint8Array,
  };
}

const cutDetail = (text: string) => escapeAndCut(text).line.slice(1, -1);

// The outcome's shape, rebuilt; undefined when it is not one. `minted` is the executor's claim and holds only when the
// host can derive it: the pair is one this job was handed, or the build attests the code. A minted claim of
// `unavailable` that no handed pair backs says the call may have written, so it is a minted host-error. Nothing else the executor sent
// (a retryAfterMs among it) is kept.
function checkOutcome(
  claim: unknown,
  handed: ReadonlySet<string>,
  expect: Expect,
): Outcome<Uint8Array> | undefined {
  if (!isObj(claim)) return undefined;
  const ok = own(claim, "ok");
  if (ok === true) {
    const v = own(claim, "value");
    if (expect === "none")
      return v === undefined ? { ok: true, value: undefined as never } : undefined;
    if (expect === "bytes") return isU8(v) ? { ok: true, value: new Uint8Array(v) } : undefined;
    return envelope(v);
  }
  if (ok !== false) return undefined;
  const e = own(claim, "error");
  if (!isObj(e)) return undefined;
  const code = own(e, "code");
  const message = own(e, "message");
  const minted = own(e, "minted");
  if (typeof code !== "string" || typeof message !== "string" || typeof minted !== "boolean")
    return undefined;
  const given = handed.has(JSON.stringify([code, message]));
  // Only a minted claim is the host's word; a verb's own unminted `unavailable` is the verb's and passes through.
  if (code === "unavailable" && minted && !given)
    return { ok: false, error: { code: "host-error", message: WORKER_FAILED, minted: true } };
  const held = minted && (given || HELD_CODES.has(code));
  // A minted host-error the host did not hand carries a fixed text, so a worker cannot pick a core-owned message.
  const text =
    held && !given && code === "host-error"
      ? WORKER_FAILED
      : held && !given && CHILD_TEXT.has(code)
        ? cutDetail(message)
        : message;
  return { ok: false, error: { code, message: text, minted: held } };
}

// The value a successful outcome carries: a run's bytes, a validate's nothing, a compile's envelope.
export type Expect = "bytes" | "none" | "envelope";

export type Dispatch = {
  // A job is handed to the executor: its log budget and the pairs handed over start again.
  begin(expect: Expect): void;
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
  let handed = new Set<string>();
  let expect: Expect = "bytes";
  const breach = (why: Breach): Verdict => ({ k: "breach", why });

  const log = (e: unknown): Verdict => {
    if (lines++ >= MAX_LINES) return breach("log-flood");
    if (!isObj(e)) return breach("malformed");
    const stream = own(e, "stream");
    const level = own(e, "level");
    const line = own(e, "line");
    if (typeof line !== "string") return breach("malformed");
    if (!STREAMS.includes(stream) || (level !== undefined && !LEVELS.includes(level)))
      return breach("bad-log-field");
    // The executor sends the raw text, cut just past 4 KiB; the host escapes it, once.
    const c = escapeAndCut(line);
    return {
      k: "log",
      entry: {
        stream: stream as LogEntry["stream"],
        ...(level === undefined ? {} : { level: level as string }),
        line: c.line,
        truncated: c.truncated,
      },
    };
  };

  const bridge = (m: object): Verdict => {
    const id = own(m, "id");
    if (typeof id !== "number" || id !== seen + 1) return breach("wrong-id");
    const iface = own(m, "iface");
    const fn = own(m, "fn");
    if (typeof iface !== "string" || typeof fn !== "string") return breach("malformed");
    // Only WIT names are ever looked up, and the table's own keys decide that.
    if (!Object.hasOwn(WIT_ARG_TYPES, iface) || !Object.hasOwn(WIT_ARG_TYPES[iface] as object, fn))
      return breach("malformed");
    const args = decodeArgs(iface, fn, own(m, "args"));
    if (!args) return breach("malformed");
    seen = id;
    outstanding = true;
    return { k: "bridge", id, iface, fn, args };
  };

  return {
    begin(e) {
      lines = 0;
      handed = new Set();
      expect = e;
    },
    accept(raw, hasJob) {
      // A ready is the executor saying it is up, and only its first message can be one; later it is a message like any other.
      const wasFirst = first;
      first = false;
      if (wasFirst && isObj(raw) && own(raw, "t") === "ready") return { k: "ignore" };
      if (outstanding) return breach("message-while-outstanding");
      if (!hasJob) return breach("idle-message");
      if (!isObj(raw)) return breach("malformed");
      switch (own(raw, "t")) {
        case "log":
          return log(own(raw, "e"));
        case "bridge":
          return bridge(raw);
        case "done": {
          const outcome = checkOutcome(own(raw, "outcome"), handed, expect);
          if (!outcome) return breach("bad-outcome");
          return { k: "done", outcome, stray: own(raw, "stray") !== false };
        }
        default:
          return breach("malformed");
      }
    },
    replied(r, iface, fn) {
      outstanding = false;
      if (r.k === "refuse") handed.add(JSON.stringify([r.code, r.message]));
      else if (r.k === "unsupported")
        handed.add(JSON.stringify(["unsupported-feature", `${iface}.${fn} is not supplied`]));
    },
  };
}

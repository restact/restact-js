// The checks of ADR 0023 section 2 and slice 4. Each one drives a fresh driver through its public members only: no
// pool internals and no test seam, so what passes here is what a host gets. Every await on the driver races a
// backstop, so a driver that never settles fails the check and cannot hang the host. The suite imports
// nothing from node:, so it loads on any runtime that runs the driver.
import type {
  CheckResult,
  ContractCall,
  ContractCheck,
  ContractDriver,
  ContractEnvelope,
  ContractOptions,
  ContractOutcome,
  MakeDriver,
} from "./index.ts";
import { probeBytes } from "./probe.ts";

const R1 = "§limits wall clock; §composition rule 3, termination at the tree deadline";
const R4 = "§security, isolation between tenants";

const LIMIT_MS = 500; // the deadline of a timed call; the silence and signal checks set longer ones
export const SILENCE_DEADLINE_MS = 5_000; // a one-job executor's start counts against the call's deadline, so the looping call gets more than LIMIT_MS
export const GRACE_MS = 1_000; // what a driver may add to end a call at its deadline
// A wait on a call gives up at its limit + 1 s grace + 5 s: invoke 6.5 s, the silence call 11 s, a signal check's
// invoke 11.5 s (12.5 s during the run), validate and compile 16 s (a queued one its own limit + 6 s), warm-up 36 s. make gives up at 30 s, close at 5 s.
export const BACKSTOP_SLACK_MS = GRACE_MS + 5_000;
const INVOKE_BACKSTOP_MS = LIMIT_MS + BACKSTOP_SLACK_MS;
export const SILENCE_BACKSTOP_MS = SILENCE_DEADLINE_MS + BACKSTOP_SLACK_MS;
const WARM_MS = 30_000; // generous: a warm-up call is not under test
const WARM_BACKSTOP_MS = WARM_MS + BACKSTOP_SLACK_MS;
const VALIDATE_LIMIT_MS = 10_000; // a validate or compile that does not queue; the default of queuedLimitMs
const VALIDATE_BOUND_MS = VALIDATE_LIMIT_MS + GRACE_MS;
const VALIDATE_BACKSTOP_MS = VALIDATE_LIMIT_MS + BACKSTOP_SLACK_MS;
const FILLER_SLACK_MS = 3_000; // a filler outlasts the queued limit by this, so the queue stays full while it runs
export const CLOSE_BACKSTOP_MS = 5_000;
export const MAKE_BACKSTOP_MS = 30_000;
const SILENCE_MS = 1_500; // how long a settled call is watched for stray activity
const FUEL = 100_000_000_000;
const MiB = 1024 * 1024;

const enc = new TextEncoder();
const dec = new TextDecoder();
export const EMPTY = new Uint8Array();

// Each guest holds the substrings the fakes in test/contract-suite.test.ts look for.
const WARM = "function invoke(input) { return 1; }";
const LOOP = "function invoke(input) { for (;;) {} }";
const BUILTIN = "function invoke(input) { return String(/(a+)+$/.test('a'.repeat(34) + 'b')); }";
const COMPOSE = "function invoke(input) { return compose('v', ''); }";
const BUSY = "var t = Date.now(); while (Date.now() - t < 20) {} ";
const LOOP_A = "function invoke(input) { console.log('a'); for (;;) {} }";
const LOOP_COMPOSE = `function invoke(input) { for (;;) { compose('v', ''); ${BUSY}} }`;
const LOOP_LOG = `function invoke(input) { for (;;) { console.log('x'); ${BUSY}} }`;
const SLOW_B =
  "function invoke(input) { var t = Date.now(); while (Date.now() - t < 1500) {} return 'b'; }";
// p4 at concurrency 1: B logs as it starts, so the check can tell a start after A's end from a run beside it.
const LOGGED_B = SLOW_B.replace("{ ", "{ console.log('b'); ");
const SYNTAX_ERROR = "function invoke(i){ return +; }";

export type Seen<T> =
  | { kind: "value"; value: T; ms: number; end: number }
  | { kind: "rejected"; error: string; ms: number; end: number }
  | { kind: "hung"; after: number; ms: number; end: number };

// Total: String() throws for an object with no prototype, and a thrown value is the driver's, not ours.
export const message = (e: unknown): string => {
  try {
    return e instanceof Error ? e.message : String(e);
  } catch {
    return "a value that cannot be printed";
  }
};
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Awaits one driver call; settles with how it ended, never rejects, and gives up after backstopMs. */
export function observe<T>(
  call: () => T | Promise<T>,
  backstopMs: number,
  late?: (value: T) => void, // gets a value that arrives after the backstop gave up on it
): Promise<Seen<T>> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (s: Partial<Seen<T>> & { kind: Seen<T>["kind"] }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const end = performance.now();
      resolve({ ...s, ms: end - t0, end } as Seen<T>);
    };
    timer = setTimeout(() => finish({ kind: "hung", after: backstopMs }), backstopMs);
    try {
      Promise.resolve(call()).then(
        (value) => (done ? late?.(value) : finish({ kind: "value", value })),
        (e) => finish({ kind: "rejected", error: message(e) }),
      );
    } catch (e) {
      finish({ kind: "rejected", error: message(e) });
    }
  });
}

type Out = ContractOutcome<Uint8Array>;
export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;
const isTimeout = (o: unknown) =>
  isObj(o) &&
  o.ok === false &&
  isObj(o.error) &&
  o.error.code === "timeout" &&
  o.error.minted === true;
export const isHostError = (o: unknown) =>
  isObj(o) && o.ok === false && isObj(o.error) && o.error.code === "host-error";
export const isOk = (o: unknown) => isObj(o) && o.ok === true;
const outText = (o: unknown) =>
  isObj(o) && o.ok === true && o.value instanceof Uint8Array ? dec.decode(o.value) : undefined;

/** What the failure line shows of a call. */
export function view(s: Seen<unknown>): unknown {
  if (s.kind === "value") return s.value;
  if (s.kind === "rejected") return { rejected: s.error };
  return { hung: `no settle within ${s.after} ms` };
}
function show(v: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(v, (_k, x) =>
      x instanceof Uint8Array ? { bytes: x.length, text: dec.decode(x.subarray(0, 64)) } : x,
    );
  } catch {
    s = message(v);
  }
  s ??= message(v);
  return s.length > 512 ? `${s.slice(0, 512)}…` : s;
}

export function failureFor(spec: Pick<ContractCheck, "id" | "promises" | "rule" | "title">) {
  return (observed: unknown, ms: number): CheckResult => ({
    id: spec.id,
    status: "fail",
    message: `FAIL ${spec.id}: promise ${spec.promises.join(" and ")} (${spec.rule}): ${spec.title}; observed ${show(observed)} after ${Math.round(ms)} ms`,
    ms,
  });
}

type Verdict =
  | { ok: true; note: string; ms?: number }
  | { ok: false; observed: unknown; ms?: number };
const pass = (note: string, ms?: number): Verdict => ({ ok: true, note, ms });
const fail = (observed: unknown, ms?: number): Verdict => ({ ok: false, observed, ms });

type Ctx = {
  driver: ContractDriver;
  concurrency: number;
  queuedLimitMs: number;
  opts?: ContractOptions;
};
type Spec = {
  id: string;
  promises: readonly (1 | 2 | 3 | 4 | 5)[];
  rule: string;
  title: string;
  slow?: boolean;
  needs?: readonly ("wasm" | "imports")[];
  cold?: boolean; // holds a load open, so it needs the host's makeGated
  body(c: Ctx): Promise<Verdict>;
};

/** A call that must end as a minted timeout within the limit plus the grace. */
function timedOut(s: Seen<unknown>, bound = LIMIT_MS + GRACE_MS): Verdict {
  if (s.kind === "value" && isTimeout(s.value) && s.ms <= bound) {
    return pass(`timeout after ${Math.round(s.ms)} ms`, s.ms);
  }
  return fail(view(s), s.ms);
}

/** Starts the executors with concurrency parallel calls, so the timed call meets a started one. */
async function warm(c: Ctx): Promise<Verdict | undefined> {
  const seen = await Promise.all(
    Array.from({ length: c.concurrency }, () =>
      observe(() => c.driver.invoke(WARM, EMPTY, { deadlineMs: WARM_MS }), WARM_BACKSTOP_MS),
    ),
  );
  for (const s of seen) {
    if (!(s.kind === "value" && isOk(s.value))) return fail({ warmUp: view(s) }, s.ms);
  }
  return undefined;
}

type Probe = { envelope: ContractEnvelope; memoryBytes: number };

/** Compiles the probe and runs one echo, the wasm checks' warm-up; a Verdict means setup failed. */
async function warmWasm(c: Ctx): Promise<Probe | Verdict> {
  const w = c.driver.wasmVerbs;
  if (!w) return fail({ setup: "the driver has no wasmVerbs" });
  const compiled = await observe(
    () => w.compile(probeBytes(), { recompile: false }),
    VALIDATE_BACKSTOP_MS,
  );
  if (compiled.kind !== "value" || !compiled.value.ok) {
    return fail({ warmUp: view(compiled) }, compiled.ms);
  }
  const envelope = compiled.value.value;
  const memoryBytes = Math.min(4 * MiB, w.maxMemoryBytes);
  const echo = await observe(
    () =>
      w.invoke(envelope.artifact, Uint8Array.of(0, 104, 105), {
        deadlineMs: WARM_MS,
        expectedSha256: envelope.artifactSha256,
        fuel: FUEL,
        memoryBytes,
      }),
    WARM_BACKSTOP_MS,
  );
  if (!(echo.kind === "value" && isOk(echo.value))) return fail({ warmUp: view(echo) }, echo.ms);
  return { envelope, memoryBytes };
}
const isVerdict = (p: Probe | Verdict): p is Verdict => "ok" in p;

const runCall = (c: Ctx, source: string, opts: ContractCall, backstopMs = INVOKE_BACKSTOP_MS) =>
  observe(() => c.driver.invoke(source, EMPTY, opts), backstopMs);

const neverSettles = () => new Promise<Uint8Array>(() => {});

async function invokeTimeout(c: Ctx, source: string, imports?: ContractCall["imports"]) {
  const bad = await warm(c);
  if (bad) return bad;
  return timedOut(await runCall(c, source, { deadlineMs: LIMIT_MS, imports }));
}

async function neverRejects(c: Ctx): Promise<Verdict> {
  const bad = await warm(c);
  if (bad) return bad;
  const calls: [string, () => Promise<Out>][] = [
    ["no opts", () => c.driver.invoke(WARM, EMPTY, undefined as unknown as ContractCall)],
    ["NaN deadline", () => c.driver.invoke(WARM, EMPTY, { deadlineMs: Number.NaN })],
    [
      "ArrayBuffer input",
      () => c.driver.invoke(WARM, new ArrayBuffer(0) as unknown as Uint8Array, { deadlineMs: 500 }),
    ],
  ];
  for (const [name, call] of calls) {
    const s = await observe(call, GRACE_MS + 5_000);
    if (!(s.kind === "value" && isHostError(s.value) && s.ms <= GRACE_MS)) {
      return fail({ call: name, seen: view(s) }, s.ms);
    }
  }
  return pass("three malformed calls each resolved host-error");
}

/** One call under the silence deadline whose host-side hooks count how often a settled call is still heard. */
async function silentAfterSettle(
  c: Ctx,
  source: string,
  wire: (tick: () => void) => Partial<ContractCall>,
  what: string,
): Promise<Verdict> {
  const bad = await warm(c);
  if (bad) return bad;
  let count = 0;
  const s = await runCall(
    c,
    source,
    { deadlineMs: SILENCE_DEADLINE_MS, ...wire(() => count++) },
    SILENCE_BACKSTOP_MS,
  );
  const t = timedOut(s, SILENCE_DEADLINE_MS + GRACE_MS);
  if (!t.ok) return t;
  const atSettle = count;
  await sleep(SILENCE_MS);
  if (atSettle === 0 || count !== atSettle) {
    return fail({ [what]: { atSettle, afterWait: count }, waitedMs: SILENCE_MS }, s.ms);
  }
  return pass(`${atSettle} ${what} before the settle, none after`, s.ms);
}

async function lateReply(c: Ctx): Promise<Verdict> {
  const bad = await warm(c);
  if (bad) return bad;
  let release: () => void = () => {};
  const late = new Promise<Uint8Array>((res) => {
    release = () => void setTimeout(() => res(enc.encode("late")), 300);
  });
  const a = await runCall(c, COMPOSE, {
    deadlineMs: LIMIT_MS,
    imports: { compose: { invoke: () => late } },
  });
  release();
  const t = timedOut(a);
  if (!t.ok) return t;
  // One B per executor, so every executor serves one. Each answers only after the late reply has come due, so a
  // driver that pushes it into a reused channel delivers it to a B that is already waiting.
  const own = () => late.then(() => sleep(300)).then(() => enc.encode("own"));
  const bs = await Promise.all(
    Array.from({ length: c.concurrency }, () =>
      observe(
        () =>
          c.driver.invoke(COMPOSE, EMPTY, {
            deadlineMs: WARM_MS,
            imports: { compose: { invoke: own } },
          }),
        WARM_BACKSTOP_MS,
      ),
    ),
  );
  for (const b of bs) {
    if (!(b.kind === "value" && outText(b.value) === "own"))
      return fail({ secondCall: view(b) }, b.ms);
  }
  return pass("every call after the timeout got its own reply", a.ms);
}

async function endOneNotOther(c: Ctx): Promise<Verdict> {
  const bad = await warm(c);
  if (bad) return bad;
  if (c.concurrency === 1) return endOneNotQueued(c);
  const b = observe(
    () => c.driver.invoke(SLOW_B, EMPTY, { deadlineMs: WARM_MS }),
    WARM_BACKSTOP_MS,
  );
  // Counted only until B settles: a line after that does not show A started beside B.
  let bSettled = false;
  void b.then(() => {
    bSettled = true;
  });
  await sleep(100);
  let aLines = 0;
  const a = await observe(
    () =>
      c.driver.invoke(LOOP_A, EMPTY, {
        deadlineMs: LIMIT_MS,
        onLog: () => {
          if (!bSettled) aLines++;
        },
      }),
    INVOKE_BACKSTOP_MS,
  );
  const bs = await b;
  // An A line seen before B settled shows A started while B ran; without it the check shows less.
  const beside = aLines > 0 ? "B ran beside A" : "A did not start beside B";
  const t = timedOut(a);
  if (!t.ok) return fail({ A: view(a), B: view(bs), note: beside }, a.ms);
  if (bs.kind === "value" && outText(bs.value) === "b") return pass(beside, a.ms);
  return fail({ B: view(bs), note: beside }, bs.ms);
}

/** One executor: A runs, B waits behind it, and A's end must leave B to run and answer. */
async function endOneNotQueued(c: Ctx): Promise<Verdict> {
  let aStarted = false;
  let aSettled = false;
  let bBeside = false;
  const a = observe(
    () =>
      c.driver.invoke(LOOP_A, EMPTY, {
        deadlineMs: LIMIT_MS,
        onLog: () => {
          aStarted = true;
        },
      }),
    INVOKE_BACKSTOP_MS,
  );
  void a.then(() => {
    aSettled = true;
  });
  await sleep(100);
  const aEndedFirst = aSettled;
  const b = observe(
    () =>
      c.driver.invoke(LOGGED_B, EMPTY, {
        deadlineMs: WARM_MS,
        onLog: () => {
          if (!aSettled) bBeside = true;
        },
      }),
    WARM_BACKSTOP_MS,
  );
  const as = await a;
  const bs = await b;
  let note = "B started after A ended";
  if (!aStarted) note = "A did not start";
  else if (aEndedFirst) note = "A ended before B was sent";
  else if (bBeside) note = "B ran beside A";
  const t = timedOut(as);
  if (!t.ok) return fail({ A: view(as), B: view(bs), note }, as.ms);
  if (bs.kind === "value" && outText(bs.value) === "b") return pass(note, as.ms);
  return fail({ B: view(bs), note }, bs.ms);
}

async function validateSettles(c: Ctx): Promise<Verdict> {
  const bad = await warm(c);
  if (bad) return bad;
  const cases: [string, unknown, (o: unknown) => boolean][] = [
    ["a valid source", WARM, isOk],
    ["a syntax error", SYNTAX_ERROR, (o) => isObj(o) && o.ok === false],
    ["the number 42", 42, isHostError],
  ];
  for (const [name, source, good] of cases) {
    const s = await observe(() => c.driver.validate(source as string), VALIDATE_BACKSTOP_MS);
    if (!(s.kind === "value" && good(s.value) && s.ms <= VALIDATE_BOUND_MS)) {
      return fail({ validate: name, seen: view(s) }, s.ms);
    }
  }
  return pass("three validates settled as they should");
}

/**
 * The limit is reached only by queueing: concurrency busy loops hold every executor, then the subject call waits
 * behind them. The fillers are aborted at the end.
 */
async function queued(c: Ctx, subject: () => Promise<unknown>): Promise<Verdict> {
  const fill = await fillExecutors(c);
  try {
    const s = await observe(subject, c.queuedLimitMs + BACKSTOP_SLACK_MS);
    return timedOut(s, c.queuedLimitMs + GRACE_MS);
  } finally {
    await fill.release();
  }
}

/** Starts concurrency busy loops and waits for them to reach their executors; release() aborts and awaits them. */
async function fillExecutors(c: Ctx): Promise<{ release(): Promise<void> }> {
  const stop = new AbortController();
  const deadlineMs = c.queuedLimitMs + FILLER_SLACK_MS;
  const fillers = Array.from({ length: c.concurrency }, () =>
    observe(
      () => c.driver.invoke(LOOP, EMPTY, { deadlineMs, signal: stop.signal }),
      deadlineMs + BACKSTOP_SLACK_MS,
    ),
  );
  await sleep(300);
  return {
    async release() {
      stop.abort();
      await Promise.all(fillers);
    },
  };
}

async function compileSettles(c: Ctx): Promise<Verdict> {
  const bad = await warm(c);
  if (bad) return bad;
  const w = c.driver.wasmVerbs as NonNullable<ContractDriver["wasmVerbs"]>;
  const s = await observe(
    () => w.compile(probeBytes(), { recompile: false }),
    VALIDATE_BACKSTOP_MS,
  );
  const v = s.kind === "value" ? s.value : undefined;
  if (
    v?.ok === true &&
    /^[0-9a-f]{64}$/.test(v.value.artifactSha256) &&
    v.value.artifact instanceof Uint8Array &&
    v.value.artifact.length > 0 &&
    s.ms <= VALIDATE_BOUND_MS
  ) {
    return pass(`compiled in ${Math.round(s.ms)} ms`, s.ms);
  }
  return fail(view(s), s.ms);
}

async function wasmTimeout(
  c: Ctx,
  input: Uint8Array,
  imports?: ContractCall["imports"],
): Promise<Verdict> {
  const bad = await warm(c);
  if (bad) return bad;
  const p = await warmWasm(c);
  if (isVerdict(p)) return p;
  const w = c.driver.wasmVerbs as NonNullable<ContractDriver["wasmVerbs"]>;
  const s = await observe(
    () =>
      w.invoke(p.envelope.artifact, input, {
        deadlineMs: LIMIT_MS,
        imports,
        expectedSha256: p.envelope.artifactSha256,
        fuel: FUEL,
        memoryBytes: p.memoryBytes,
      }),
    INVOKE_BACKSTOP_MS,
  );
  return timedOut(s);
}

async function compileQueued(c: Ctx): Promise<Verdict> {
  const bad = await warm(c);
  if (bad) return bad;
  const p = await warmWasm(c);
  if (isVerdict(p)) return p;
  const w = c.driver.wasmVerbs as NonNullable<ContractDriver["wasmVerbs"]>;
  return queued(c, () => w.compile(probeBytes(), { recompile: false }));
}

// Signal checks (ADR 0023 slice 4): an abort ends the call as a minted timeout within 1 s, wherever the call is.
const RS = "§limits wall clock; ADR 0022 ruling 10";
const SIGNAL_MS = 1_000; // the window an abort has to end the call
// queue and cold: the abort's time is drawn for each check, so a driver that ignores it cannot answer on a fixed clock.
// The range is 2.5 times the window, so one fixed time fits a draw at most two times in five.
const ABORT_FIRST_MS = 100; // the call has started waiting before the abort
const ABORT_SPREAD_MS = 2_500;
export const abortDelay = (random: () => number = Math.random): number =>
  ABORT_FIRST_MS + random() * ABORT_SPREAD_MS;
// queue and cold: the latest an abort may fire. A stalled host fires it later than drawn.
export const ABORT_BY_MS = 4_000;
// entry, queue and cold: the subject's deadline stays past the window of an abort made at ABORT_BY_MS, else the deadline
// ends an ignored abort inside the window and it passes for an honoured one.
export const SUBJECT_MS = ABORT_BY_MS + SIGNAL_MS + 500;
// run: how long the parked import may take to be reached; a one-job executor's start counts against it.
export const REACH_MS = 5_000;
// run: the subject's deadline stays past the window of an abort made at REACH_MS, else the deadline ends an ignored
// abort inside the window and it passes for an honoured one.
export const RUN_SUBJECT_MS = REACH_MS + SIGNAL_MS + 500;
const SUBJECT_BACKSTOP_MS = SUBJECT_MS + BACKSTOP_SLACK_MS;
const RUN_BACKSTOP_MS = RUN_SUBJECT_MS + BACKSTOP_SLACK_MS;

type SignalCall = "invoke" | "validate" | "compile" | "wasm-invoke";
type SignalStage = "entry" | "queue" | "cold" | "run";
type Subject = (signal: AbortSignal, imports?: ContractCall["imports"]) => Promise<unknown>;

/**
 * Passes a minted timeout that arrived within the window after the abort. `abortedAt` is the clock reading taken
 * where the abort fired, so a call that settled before it (a driver that answered a queued or cold call at once)
 * fails, and an honest driver is measured from the real abort.
 */
function abortVerdict(s: Seen<unknown>, abortedAt: number | undefined): Verdict {
  if (abortedAt === undefined || s.end < abortedAt) {
    return fail({ settled: "the call settled before the abort", call: view(s) }, s.ms);
  }
  const sinceAbortMs = s.end - abortedAt;
  if (s.kind === "value" && isTimeout(s.value) && sinceAbortMs <= SIGNAL_MS) {
    return pass(`timeout ${Math.round(sinceAbortMs)} ms after the abort`, s.ms);
  }
  return fail(view(s), s.ms);
}

/** The call under test; the wasm one needs the probe's artifact, built on a driver that is not held. */
function subjectOf(
  driver: ContractDriver,
  call: SignalCall,
  deadlineMs: number,
  probe?: Probe,
): Subject {
  const w = driver.wasmVerbs as NonNullable<ContractDriver["wasmVerbs"]>;
  switch (call) {
    case "invoke":
      return (signal, imports) => driver.invoke(COMPOSE, EMPTY, { deadlineMs, signal, imports });
    case "validate":
      return (signal) => driver.validate(WARM, { signal });
    case "compile":
      return (signal) => w.compile(probeBytes(), { recompile: false, signal });
    case "wasm-invoke": {
      const p = probe as Probe;
      return (signal, imports) =>
        w.invoke(p.envelope.artifact, Uint8Array.of(5, 1, 118), {
          deadlineMs,
          signal,
          imports,
          expectedSha256: p.envelope.artifactSha256,
          fuel: FUEL,
          memoryBytes: p.memoryBytes,
        });
    }
  }
}

/** Warms the executors, and for the wasm call builds the artifact; a Verdict means setup failed. */
async function prepare(
  c: Ctx,
  call: SignalCall,
  stage: SignalStage,
): Promise<Probe | Verdict | undefined> {
  // A cold check holds a load open, so the executors it meets must not have been warmed.
  if (stage !== "cold") {
    const bad = await warm(c);
    if (bad) return bad;
  }
  return call === "wasm-invoke" ? warmWasm(c) : undefined;
}

async function signalEntry(c: Ctx, call: SignalCall, probe?: Probe): Promise<Verdict> {
  let composeCalls = 0;
  const imports = {
    compose: {
      invoke: () => {
        composeCalls++;
        return EMPTY;
      },
    },
  };
  const s = await observe(
    () => subjectOf(c.driver, call, SUBJECT_MS, probe)(AbortSignal.abort(), imports),
    SUBJECT_BACKSTOP_MS,
  );
  // The signal was aborted before the call, so the abort is the call's own start.
  const v = abortVerdict(s, s.end - s.ms);
  // A verb that ran before noticing the abort reached the import.
  if (v.ok && composeCalls !== 0) return fail({ composeCalls, call: view(s) }, s.ms);
  return v;
}

/** Starts a call that has to wait, aborts it at the drawn time and judges how it ended. */
async function abortWaiting(subject: Subject): Promise<Verdict> {
  const ctl = new AbortController();
  let abortedAt: number | undefined;
  const startedAt = performance.now();
  const delayMs = abortDelay();
  const timer = setTimeout(() => {
    abortedAt = performance.now();
    ctl.abort();
  }, delayMs);
  const s = await observe(() => subject(ctl.signal), SUBJECT_BACKSTOP_MS);
  clearTimeout(timer);
  if (abortedAt === undefined) {
    const settled = `the call settled before the abort, due ${Math.round(delayMs)} ms into the call`;
    return fail({ settled, call: view(s) }, s.ms);
  }
  const v = abortVerdict(s, abortedAt);
  const abortMs = abortedAt - startedAt;
  if (v.ok && abortMs > ABORT_BY_MS) {
    const note = `the abort came ${Math.round(abortMs)} ms into the call, past ${ABORT_BY_MS} ms`;
    return fail({ note, call: view(s) }, s.ms);
  }
  return v;
}

async function signalQueue(c: Ctx, call: SignalCall, probe?: Probe): Promise<Verdict> {
  const fill = await fillExecutors(c);
  try {
    return await abortWaiting(subjectOf(c.driver, call, SUBJECT_MS, probe));
  } finally {
    await fill.release();
  }
}

async function signalCold(c: Ctx, call: SignalCall, probe?: Probe): Promise<Verdict> {
  const makeGated = c.opts?.makeGated as NonNullable<ContractOptions["makeGated"]>;
  let open = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let gated: ContractDriver | undefined;
  try {
    const made = await observe(() => makeGated(gate), MAKE_BACKSTOP_MS, closeQuietly);
    if (made.kind !== "value") return fail({ makeGated: view(made) }, made.ms);
    if (!isDriver(made.value)) {
      closeQuietly(made.value);
      return fail({
        makeGated: "returned something that is not a driver with invoke, validate and close",
      });
    }
    const driver = made.value;
    gated = driver;
    const v = await abortWaiting(subjectOf(driver, call, SUBJECT_MS, probe));
    open();
    if (!v.ok) return v;
    // The abort must not leave the driver unusable: the load it held finishes and the next call answers.
    const next = await observe(
      () => driver.invoke(WARM, EMPTY, { deadlineMs: WARM_MS }),
      WARM_BACKSTOP_MS,
    );
    if (!(next.kind === "value" && isOk(next.value)))
      return fail({ afterOpen: view(next) }, next.ms);
    return v;
  } finally {
    open(); // a failed check must not leave a load held
    if (gated) await observe(() => gated?.close(), CLOSE_BACKSTOP_MS);
  }
}

async function signalRun(c: Ctx, call: SignalCall, probe?: Probe): Promise<Verdict> {
  let reached = () => {};
  const inImport = new Promise<"in">((resolve) => {
    reached = () => resolve("in");
  });
  const imports = {
    compose: {
      invoke: () => {
        reached();
        return neverSettles();
      },
    },
  };
  const ctl = new AbortController();
  const startedAt = performance.now();
  const running = observe(
    () => subjectOf(c.driver, call, RUN_SUBJECT_MS, probe)(ctl.signal, imports),
    RUN_BACKSTOP_MS,
  );
  // Cleared below, so a finished check does not hold the process.
  let reachTimer: ReturnType<typeof setTimeout> | undefined;
  const first = await Promise.race([
    inImport,
    running.then(() => "ended" as const),
    new Promise<"late">((resolve) => {
      reachTimer = setTimeout(() => resolve("late"), REACH_MS);
    }),
  ]).finally(() => clearTimeout(reachTimer));
  // A host stalled before or after the import can get here late and ahead of the overdue timer. An abort past REACH_MS
  // leaves too little of the call's own deadline to tell an ignored abort from an honoured one, so the clock decides too.
  const abortedAt = performance.now();
  if (first !== "in" || abortedAt - startedAt > REACH_MS) {
    ctl.abort();
    const s = await running;
    return fail(
      {
        importReached: first === "in",
        note:
          first === "in"
            ? `the import was reached, but the abort came ${Math.round(abortedAt - startedAt)} ms into the call, past ${REACH_MS} ms`
            : `the import was not reached within ${REACH_MS} ms`,
        call: view(s),
      },
      s.ms,
    );
  }
  ctl.abort();
  const s = await running;
  return abortVerdict(s, abortedAt);
}

/** compile never rejects: a call with no options, and one with a detached component, each resolve host-error. */
async function compileNeverRejects(c: Ctx): Promise<Verdict> {
  // Promise 1 allows a compile its limit, so one well-formed compile comes first. The two calls held to 1 s do no
  // compile work.
  const warmed = await warmWasm(c);
  if (isVerdict(warmed)) return warmed;
  const w = c.driver.wasmVerbs as NonNullable<ContractDriver["wasmVerbs"]>;
  // A copy of the probe, so the shared embedded bytes are never detached.
  const detached = probeBytes();
  structuredClone(detached.buffer, { transfer: [detached.buffer] });
  const calls: [string, () => Promise<unknown>][] = [
    ["no options", () => w.compile(probeBytes(), undefined as unknown as { recompile: boolean })],
    ["detached component", () => w.compile(detached, { recompile: false })],
  ];
  for (const [name, call] of calls) {
    const s = await observe(call, SIGNAL_MS + 5_000);
    if (!(s.kind === "value" && isHostError(s.value) && s.ms <= SIGNAL_MS)) {
      return fail({ call: name, seen: view(s) }, s.ms);
    }
  }
  return pass("a call with no options and one with a detached component each resolved host-error");
}

const STAGE_TITLE: Record<SignalStage, string> = {
  entry: "at entry",
  queue: "in the queue",
  cold: "on a cold load",
  run: "during the run",
};
const STAGE_BODY = {
  entry: signalEntry,
  queue: signalQueue,
  cold: signalCold,
  run: signalRun,
} as const;
// validate and compile have no stage for the run: it is not reachable through the driver's public members.
const SIGNAL_CALLS: readonly [SignalCall, readonly SignalStage[]][] = [
  ["invoke", ["entry", "queue", "cold", "run"]],
  ["validate", ["entry", "queue", "cold"]],
  ["compile", ["entry", "queue", "cold"]],
  ["wasm-invoke", ["entry", "queue", "cold", "run"]],
];

const SIGNAL_SPECS: Spec[] = SIGNAL_CALLS.flatMap(([call, stages]) =>
  stages.map((stage): Spec => {
    const wasm = call === "compile" || call === "wasm-invoke";
    return {
      id: `p1-signal-${call}-${stage}`,
      promises: [1],
      rule: RS,
      title: `an abort ${STAGE_TITLE[stage]} of ${call} ends as a timeout within 1 s`,
      cold: stage === "cold",
      needs: [
        ...(wasm ? (["wasm"] as const) : []),
        ...(stage === "run" ? (["imports"] as const) : []),
      ],
      async body(c) {
        const p = await prepare(c, call, stage);
        if (p && isVerdict(p)) return p;
        return STAGE_BODY[stage](c, call, p);
      },
    };
  }),
);

const SPECS: readonly Spec[] = [
  {
    id: "p1-invoke-loop",
    promises: [1, 2],
    rule: R1,
    title: "a script that loops forever ends as a timeout at its deadline",
    body: (c) => invokeTimeout(c, LOOP),
  },
  {
    id: "p1-invoke-builtin",
    promises: [1, 2],
    rule: R1,
    title: "a script stuck in a native builtin ends as a timeout at its deadline",
    body: (c) => invokeTimeout(c, BUILTIN),
  },
  {
    id: "p1-invoke-hung-import",
    promises: [1, 2],
    rule: R1,
    title: "a script waiting on an import that never answers ends as a timeout at its deadline",
    needs: ["imports"],
    body: (c) => invokeTimeout(c, COMPOSE, { compose: { invoke: neverSettles } }),
  },
  {
    id: "p1-invoke-never-rejects",
    promises: [1],
    rule: R1,
    title: "a malformed call resolves host-error and never rejects",
    body: neverRejects,
  },
  {
    id: "p3-no-import-after-settle",
    promises: [3],
    rule: R1,
    title: "no import is served after the call has settled",
    body: (c) =>
      silentAfterSettle(
        c,
        LOOP_COMPOSE,
        (tick) => ({
          imports: {
            compose: {
              invoke: () => {
                tick();
                return EMPTY;
              },
            },
          },
        }),
        "imports",
      ),
  },
  {
    id: "p3-no-log-after-settle",
    promises: [3],
    rule: R1,
    title: "no log line reaches onLog after the call has settled",
    body: (c) => silentAfterSettle(c, LOOP_LOG, (tick) => ({ onLog: () => tick() }), "log lines"),
  },
  {
    id: "p3-late-reply-dropped",
    promises: [3],
    rule: R1,
    title: "an import's late reply to a settled call is dropped, not given to the next call",
    needs: ["imports"],
    body: lateReply,
  },
  {
    id: "p4-end-one-not-other",
    promises: [4],
    rule: R4,
    title: "ending one call at its deadline leaves another call, running or queued, to answer",
    body: endOneNotOther,
  },
  {
    id: "p1-validate-settles",
    promises: [1],
    rule: R1,
    title:
      "validate settles for a valid source, a syntax error and a non-string, and never rejects",
    body: validateSettles,
  },
  {
    id: "p1-validate-queued",
    promises: [1],
    rule: R1,
    title: "a validate that queues behind busy executors ends as a timeout at the driver's limit",
    slow: true,
    body: async (c) => (await warm(c)) ?? queued(c, () => c.driver.validate(WARM)),
  },
  {
    id: "p1-compile-settles",
    promises: [1],
    rule: R1,
    title: "a wasm compile settles with an artifact hash and never rejects",
    needs: ["wasm"],
    body: compileSettles,
  },
  {
    id: "p1-wasm-invoke-loop",
    promises: [1, 2],
    rule: R1,
    title: "a wasm verb that spins ends as a timeout at its deadline",
    needs: ["wasm"],
    body: (c) => wasmTimeout(c, Uint8Array.of(1)),
  },
  {
    id: "p1-wasm-invoke-hung-import",
    promises: [1, 2],
    rule: R1,
    title: "a wasm verb waiting on an import that never answers ends as a timeout at its deadline",
    needs: ["wasm", "imports"],
    body: (c) => wasmTimeout(c, Uint8Array.of(5, 1, 118), { compose: { invoke: neverSettles } }),
  },
  {
    id: "p1-compile-queued",
    promises: [1],
    rule: R1,
    title: "a compile that queues behind busy executors ends as a timeout at the driver's limit",
    slow: true,
    needs: ["wasm"],
    body: compileQueued,
  },
  {
    id: "p1-compile-never-rejects",
    promises: [1],
    rule: R1,
    title:
      "a compile with no options or a detached component resolves host-error and never rejects",
    needs: ["wasm"],
    body: compileNeverRejects,
  },
  ...SIGNAL_SPECS,
];

function skipReason(spec: Spec, d: ContractDriver): string | undefined {
  if (d.preempts !== true) return "the promises apply to a driver with preempts: true";
  if (spec.needs?.includes("wasm") && !d.wasmVerbs) return "the driver has no wasmVerbs";
  if (spec.needs?.includes("imports") && d.asyncImports !== true) {
    return "the driver's asyncImports is not true, so an import that never answers cannot be expressed";
  }
  return undefined;
}

export const isDriver = (d: unknown): d is ContractDriver =>
  isObj(d) &&
  typeof d.invoke === "function" &&
  typeof d.validate === "function" &&
  typeof d.close === "function";

/** Closes a driver nobody will use again; a failure to close it is not ours to report. */
export function closeQuietly(d: unknown): void {
  try {
    if (isObj(d) && typeof d.close === "function") Promise.resolve(d.close()).catch(() => {});
  } catch {
    // a throwing close is the driver's own business
  }
}

const DEFAULT_CONCURRENCY = 2;

/** The concurrency to use, or a message saying why the value is not one. */
export function concurrencyOf(v: unknown): number | string {
  if (v === undefined) return DEFAULT_CONCURRENCY;
  if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 9) return v;
  return "concurrency must be an integer from 1 to 9";
}

/**
 * The queued limit to use, or a message saying why the value is not one. The floor is SUBJECT_MS for its reason: a lower
 * limit could end a call before a late abort, or inside its window and pass for an honoured one.
 */
export function queuedLimitOf(v: unknown): number | string {
  if (v === undefined) return VALIDATE_LIMIT_MS;
  if (typeof v === "number" && Number.isInteger(v) && v >= SUBJECT_MS && v <= 300_000) return v;
  return `queuedLimitMs must be an integer from ${SUBJECT_MS} to 300000`;
}

function toCheck(spec: Spec): ContractCheck {
  const failure = failureFor(spec);
  return {
    id: spec.id,
    promises: spec.promises,
    rule: spec.rule,
    title: spec.title,
    async run(make: MakeDriver, opts?: ContractOptions): Promise<CheckResult> {
      const t0 = performance.now();
      const elapsed = () => performance.now() - t0;
      const other = (status: "not-applicable" | "skipped", why: string): CheckResult => ({
        id: spec.id,
        status,
        message: `${status === "skipped" ? "SKIP" : "N/A"} ${spec.id}: ${why}`,
        ms: elapsed(),
      });
      // run never rejects: whatever the driver or the make does, the host gets a result.
      let madeDriver: unknown;
      try {
        const concurrency = concurrencyOf(opts?.concurrency);
        if (typeof concurrency === "string") return failure({ options: concurrency }, 0);
        const queuedLimitMs = queuedLimitOf(opts?.queuedLimitMs);
        if (typeof queuedLimitMs === "string") return failure({ options: queuedLimitMs }, 0);
        if (spec.cold && !opts?.makeGated) {
          return other(
            "skipped",
            "makeGated is not given, so a cold load cannot be held; pass makeGated to run it",
          );
        }
        if (spec.slow && opts?.slow === false) {
          return other("skipped", "slow: false leaves out the checks that wait out queuedLimitMs");
        }
        const made = await observe(make, MAKE_BACKSTOP_MS, closeQuietly);
        if (made.kind !== "value") return failure({ make: view(made) }, elapsed());
        const driver = made.value;
        madeDriver = driver;
        if (!isDriver(driver)) {
          closeQuietly(driver);
          return failure(
            { make: "returned something that is not a driver with invoke, validate and close" },
            elapsed(),
          );
        }
        let result: CheckResult;
        try {
          const why = skipReason(spec, driver);
          if (why) result = other("not-applicable", why);
          else {
            const v = await spec
              .body({ driver, concurrency, queuedLimitMs, opts })
              .catch((e: unknown): Verdict => fail({ threw: message(e) }));
            const ms = v.ms ?? elapsed();
            result = v.ok
              ? { id: spec.id, status: "pass", message: `PASS ${spec.id}: ${v.note}`, ms }
              : failure(v.observed, ms);
          }
        } catch (e) {
          result = failure({ threw: message(e) }, elapsed());
        } finally {
          // Closed even when the check failed. A close that rejects is the driver's own business; one that
          // never settles is reported below.
          const closed = await observe(() => driver.close(), CLOSE_BACKSTOP_MS);
          if (closed.kind === "hung") {
            result = failure({ close: view(closed) }, elapsed());
          }
        }
        return result;
      } catch (e) {
        // A getter that throws on the driver ends up here; close it where close can still be read.
        closeQuietly(madeDriver);
        return failure({ threw: message(e) }, elapsed());
      }
    },
  };
}

export const contractChecks: readonly ContractCheck[] = SPECS.map(toCheck);

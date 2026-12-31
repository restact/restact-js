// The executor scheduler (ADR 0023 sections 1, 5 and 9): the queue, the slots, `size` and `maxWorkers`, the per-job timer and
// abort, the failed-start backoff, lost slots, the refusal of a queued child when every executor waits on a composed
// call, the counts and the operator events. It talks to an executor through the
// seam below and owns no thread, so it has no node: import and runs on a fake executor and a fake clock in tests.

import { PARENT_ENDED } from "./call.ts";
import {
  createDispatch,
  type Dispatch,
  MAX_HANDED_BYTES,
  type Reply,
  WORKER_FAILED,
} from "./dispatch.ts";
import {
  createEmitter,
  type ExecutorCounts,
  type ExecutorEvent,
  type PendingEvent,
} from "./events.ts";
import type { Forwarding, UnavailableReason } from "./forwarding.ts";
import { MIN_QUEUED_BYTES } from "./limits.ts";
import { isObj, member, own } from "./own.ts";
import { aborted, failed, type Imports, isRefusal, isU8, type Outcome } from "./runner.ts";
import { isAborted, onAbort as listenAbort } from "./signal.ts";
import { escapeAndCut, type LogEntry } from "./stubs.ts";
import type { Tree } from "./tree.ts";
import { VALIDATE_TRAP } from "./wasmFrame.ts";

// Imports may be async: they run on the host's main thread.
export type SchedulerImports = { [K in keyof Imports]?: Record<string, unknown> };

// A wasm job rides a validate or run job: the build's compiled modules (posted to the worker, which cannot fetch
// them itself), and the call's bytes.
export type WasmJob = {
  op: "compile" | "run";
  // Absent for a process executor, whose child compiles its own modules from the bytes, and from a thread worker's
  // message once it holds them.
  mods?: Record<string, WebAssembly.Module>;
  cap: number; // the component cap the worker's verbs apply
  bytes: Uint8Array; // the component, or the artifact
  recompile?: boolean;
  call?: { expectedSha256: string; fuel: number; memoryBytes: number };
};

// The key of the forwarding mode (ADR 0042 section 10). No entry file names this symbol, so no option or call field of
// a public pool reaches the mode; only the executor server's pool may import it.
export const FORWARD: unique symbol = Symbol("restact.forward");

export type SchedulerJob = {
  [FORWARD]?: Forwarding; // imports and logs go to the front, not to the embedder
  kind: "run" | "validate";
  source: string;
  input?: Uint8Array;
  imports?: SchedulerImports;
  correlationId?: string;
  deadlineMs: number;
  // The limit of the job's own run, counted from the moment it is on an executor that is up. Absent: deadlineMs alone.
  runMs?: number;
  signal?: AbortSignal;
  onLog?: (e: LogEntry) => void; // replaces the pool-level sink for this job
  http?: boolean;
  heapBytes?: number; // already checked
  wasm?: WasmJob;
  // The call's tree (ADR 0023 amendment 2026-12-04): its tenant is the caller key the share is counted by. None: the
  // job is in the single keyless group, which has no share.
  tree?: Tree;
  // What the job counts against maxQueuedBytes while it waits, when it holds no reservation yet.
  bytes?: number;
  // A reservation the caller took with reserve() before copying; submit takes it over.
  reservation?: Reservation;
};

// Bytes (and, for a job that will wait, one place in maxQueue) taken before the job's data is copied.
// release() is idempotent; enter() ends the transit between reserve and submit and leaves the bytes held.
export type Reservation = { release(): void; enter(): void };

export { MIN_QUEUED_BYTES };
export const DEFAULT_QUEUED_BYTES = 256 * 1024 * 1024;

// Read once at construction. Undefined takes the default.
export function checkMaxQueuedBytes(v: unknown): number {
  if (v === undefined) return DEFAULT_QUEUED_BYTES;
  if (typeof v !== "number") throw new TypeError("maxQueuedBytes must be a number");
  if (!Number.isInteger(v) || v < MIN_QUEUED_BYTES || v > Number.MAX_SAFE_INTEGER)
    throw new RangeError(
      "maxQueuedBytes must be an integer from 16,777,216 (16 MiB) to 9,007,199,254,740,991 (Number.MAX_SAFE_INTEGER)",
    );
  return v;
}

// What an executor is sent for one job.
export type WorkerJob = {
  kind: "run" | "validate";
  source: string;
  input?: Uint8Array;
  wasm?: WasmJob;
  http?: boolean;
  heapBytes?: number;
  log: boolean;
  ms: number;
};

export type ExecutorExit = {
  cause: "exit" | "error" | "messageerror";
  message?: string;
  // V8's out-of-memory line was on the executor's stderr (ADR 0024 section 9). The line is forgeable by an escaped verb,
  // so it only ever decides the outcome of the call that executor ran.
  oom?: true;
  // A start the executor knows failed, and why; `reach` marks a refusal of the reach checks.
  start?: { classification: string; reach?: true };
};

export const EXECUTOR_OOM = "the executor ran out of memory during the call";

// The seam. start(slot) returns an executor or throws (a failed start). It is only called for a slot that is free: not
// live, not ending, not lost.
export type Executor = {
  // Resolves when the executor reports ready; never rejects. A breach of the protocol before it is a failed start, and
  // only a ready resets the failed-start backoff. An exit before it goes to onExit.
  readonly ready: Promise<void>;
  // One job. The scheduler may call it before `ready`: the executor queues it. Throws when it is not cloneable.
  send(job: WorkerJob): void;
  // Raw and hostile: whatever the executor posts.
  onMessage(cb: (m: unknown) => void): void;
  reply(id: number, r: unknown): void;
  // The scheduler's kill. It does not settle `ended` by itself.
  end(): void;
  // Settles only when the end is observed.
  readonly ended: Promise<void>;
  // An end the scheduler did not ask for.
  onExit(cb: (e: ExecutorExit) => void): void;
  // True for a thread (it serves many jobs), false for a child that serves one.
  readonly reusable: boolean;
  // Resolves when the executor's end was asked and not observed in time, so the slot is held by a process that may still
  // run (a child that outlives the kill). `ended` can still settle after it. Absent: the scheduler marks the slot lost 1 s
  // after the kill. Read as an own property: a class-prototype getter is ignored.
  // Contract: `lost` or `ended` settles within a bound after end() and after any exit, a failed start included. The
  // scheduler's 10 s backstop marks the slot lost, without a pid, for an executor that breaks this.
  readonly lost?: Promise<{ pid: number }>;
};
export type ExecutorFactory = {
  start(slot: number): Executor;
  // Set while no executor may start; a job that needs a start is refused with its message. Read once, as an own
  // function of the factory: a class-prototype method is ignored.
  blocked?(): { message: string } | undefined;
};

export type SchedulerOptions = {
  factory: ExecutorFactory;
  size: number;
  maxWorkers: number;
  // The pool's own name for that option, for the compose-stalled fix. Absent: maxWorkers.
  workersOption?: string;
  maxQueue?: number;
  // Absent: no byte ceiling at the scheduler. createPool passes its checked value.
  maxQueuedBytes?: number;
  // Most trees of one tenant that hold an executor at once; the pool checks it. Absent: size - 1, at least 1.
  maxRunningPerKey?: number;
  // Read only for the text of a compile that ran out of memory.
  memoryLimitBytes?: number;
  onEvent?: (e: ExecutorEvent) => unknown;
  onLog?: (e: LogEntry) => void;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (t: unknown) => void;
};

export type Scheduler = {
  // Takes a job's bytes before the caller copies them. `waits`: the job will wait (on a cold load, or as a warm call
  // that finds a queue or no executor), so it also takes a place in maxQueue. Undefined: over a ceiling, nothing was taken.
  // The job is in transit until submit (or release) takes it over.
  reserve(bytes: number, waits: boolean, tree?: Tree): Reservation | undefined;
  // The answer to a call reserve() did not take: the operator's when every slot is lost, else capacity.
  reserveRefusal(): Outcome<never>;
  // True when a job submitted now would wait: it opens a tree for a tenant at its share, or no executor is free or
  // startable once the calls in transit (reserved, not yet submitted) have each taken one. The pool takes a queue
  // place for such a job before it copies anything.
  wouldWait(tree?: Tree): boolean;
  // What a job submitted now would get when it would not wait but needs an executor a failed-start backoff keeps from
  // starting; undefined when submit decides. The pool answers with it before it copies anything.
  backoffRefusal(tree?: Tree): Outcome<never> | undefined;
  // An event the executor owns (its end reran, its helper died) goes out through the pool's emitter.
  emit(e: PendingEvent): void;
  // Starts executors up to `size` at once, so the first call finds a ready spare. A pool that loads nothing first calls it.
  warm(): void;
  submit(job: SchedulerJob): Promise<Outcome<Uint8Array>>;
  readonly executors: ExecutorCounts;
  close(): Promise<void>;
};

export const READY_MS = 10_000; // an executor that is not up by then is a failed start
// How long an idle executor above `size` is kept, so a second deep tree finds the first one's (#619).
const REAP_MS = 30_000;
const LOST_BACKSTOP_MS = 10_000; // an executor that owns its loss and settles neither by then is a lost slot
const END_MS = 1000; // a killed executor whose end is not observed by then is a lost slot
const BACKOFF_FIRST_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
const MAX_TIMER_MS = 2_147_483_647; // setTimeout treats a longer delay as 1 ms; a longer deadline ends here
// Why an unavailable outcome was minted, for the executor server's refusal. Kept off the error, so no outcome of either
// pool changes shape.
const reasons = new WeakMap<object, UnavailableReason>();
export function unavailableReason(error: object): UnavailableReason | undefined {
  return reasons.get(error);
}
export const unavailable = (message: string, reason: UnavailableReason): Outcome<never> => {
  const out = failed("unavailable", message);
  reasons.set(out.error, reason);
  return out;
};

export const ALL_LOST_MESSAGE = "operator: every executor slot is lost; restart the host process";
export const COMPOSE_STALLED_MESSAGE =
  "the pool is at capacity: every executor waits on a composed call";
const composeStalledFix = (option: string): string =>
  "raise " + option + ": every executor waits on a composed call";
export const COMPOSE_STALLED_FIX = composeStalledFix("maxWorkers");
const ALL_LOST_FIX = "every worker this pool ended is still running; restart the host process";
const BLOCKED_MESSAGE = "operator: the process pool cannot start a child now";
const START_CLASS = /^[a-z][a-z0-9-]{0,63}$/;
// The executor's own lost promise, read as an own property of the right shape.
const lostOf = (exec: Executor): Promise<{ pid: number }> | undefined => {
  if (!Object.hasOwn(exec, "lost")) return undefined;
  const l: unknown = exec.lost;
  return l !== null &&
    typeof l === "object" &&
    typeof (l as PromiseLike<unknown>).then === "function"
    ? Promise.resolve(l as PromiseLike<{ pid: number }>)
    : undefined;
};
// An exit report, reduced to the words the scheduler acts on.
const readExit = (r: ExecutorExit | { cause: string; message?: string }) => {
  const cause = own(r, "cause");
  const start = own(r, "start");
  const cls =
    start !== null && typeof start === "object" ? own(start, "classification") : undefined;
  return {
    // A missing cause reads as "error": the executor is ended, and counts as neither started nor cleanly exited.
    cause: typeof cause === "string" ? cause : "error",
    message: own(r, "message") as string | undefined,
    oom: own(r, "oom") === true,
    startClass: typeof cls === "string" && START_CLASS.test(cls) ? cls : undefined,
    reach: start !== null && typeof start === "object" && own(start, "reach") === true,
  };
};
// A pid the host read: a positive safe integer, else none.
const pidOf = (l: unknown): number | undefined => {
  const p = l !== null && typeof l === "object" ? own(l, "pid") : undefined;
  return typeof p === "number" && Number.isSafeInteger(p) && p > 0 ? p : undefined;
};
const START_FAILED = "the pool could not start a worker";

// One caller key's standing (ADR 0023 amendment 2026-12-04). It exists while the key has a queued job, a job holding an
// executor or a reservation in transit, so records number at most maxQueue + maxWorkers + the calls in transit.
type Tenant = {
  key: string | undefined; // undefined: the keyless group
  last: number; // when a job of the key last started; the watermark before any
  queued: number;
  active: number; // jobs that hold an executor, keyless ones too
  transit: number; // reservations of a root that will not wait: each takes an executor
  // Tokens of the trees that hold an executor (running or blocked): the job count, and the start count at which the tree
  // first took an executor here (a tree that let go of every one and took one again counts from the new start).
  held: Map<string, { jobs: number; first: number }>;
};

// The run jobs of one tree token on this scheduler, in submit order, and the settled jobs whose compose import is still
// running. A frame's descendants are the jobs after it: composition is serial and a nested outcome is held until its own
// import returns (#593), so no other frame of the tree can start while it is live. Validate jobs are never listed.
type TreeJobs = { jobs: Job[]; orphans: number };

type Job = SchedulerJob & {
  rec?: TreeJobs; // set for a listed run job
  composing: number; // compose imports of this job still running on the host
  composeCtl?: AbortController | undefined; // the open compose import's, aborted if the job ends first
  deliver?: () => void; // resolves the job's promise; held while a nested job's compose import runs
  expire?: (outcome?: Outcome<never>) => void;
  arm?: () => void; // starts the job's run limit, when it has one
  tenant: Tenant;
  // What the job was, kept after handedOver drops its component: the outcome of an out-of-memory executor depends on it.
  compile?: "first" | "recompile";
  holds: boolean; // counted in tenant.active and, with a tree, tenant.held
  deadlineAt: number;
  done: boolean;
  logFailed: boolean; // onLog threw: nothing more reaches the embedder, the call ends host-error
  reservation: Reservation;
  slot?: Slot;
  settle(o: Outcome<Uint8Array>): void;
};
// Read as an own property: nothing on Object.prototype limits a job.
const runLimit = (job: SchedulerJob): number =>
  (own(job, "runMs") as number | undefined) ?? Number.POSITIVE_INFINITY;
type Slot = {
  idx: number;
  exec: Executor;
  state: "live" | "ending";
  started: boolean;
  ready: boolean; // its ready promise resolved; before that a breach is a failed start
  served: boolean; // it made a bridge request, which may have written
  job?: Job;
  blocked: boolean; // in the bridge: its child may need an executor, so it does not count against size
  compose: boolean; // the request it is blocked on is a composed call; set and cleared with `blocked`
  d: Dispatch; // what the executor may send (ADR 0023 section 3); ids count up for its whole life
  readyTimer?: unknown;
  idleTimer?: unknown; // set while it is idle above `size`
  endTimer?: unknown;
  lost: boolean;
  onLost: (() => void)[]; // close() waiting for this slot's loss
  correlationId: string | null; // the call this slot last ended, for slot-lost
};

export function createScheduler(o: SchedulerOptions): Scheduler {
  const { factory, size, maxWorkers } = o;
  const maxQueue = o.maxQueue ?? 64;
  const maxPerKey = o.maxRunningPerKey ?? Math.max(1, size - 1);
  const maxBytes = o.maxQueuedBytes ?? Number.POSITIVE_INFINITY;
  let reservedBytes = 0; // jobs reserved and not handed over: in transit, waiting on a cold load, or queued
  let waitPlaces = 0; // maxQueue places held by reservations that wait and have not reached submit
  let transitRuns = 0; // reservations that do not wait and have not reached submit: each will take an executor
  // The clock and the timers are what deadlines rest on: an own function, else the default.
  const ownClock = <K extends "now" | "setTimeout" | "clearTimeout">(k: K) => {
    const v = own(o, k);
    return typeof v === "function" ? (v as NonNullable<SchedulerOptions[K]>) : undefined;
  };
  const now = ownClock("now") ?? (() => performance.now());
  const setT = ownClock("setTimeout") ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearT =
    ownClock("clearTimeout") ??
    ((t: unknown) => globalThis.clearTimeout(t as ReturnType<typeof setTimeout>));
  // Taken once, as an own function of the factory: nothing set on Object.prototype blocks a start.
  const blockedFn =
    Object.hasOwn(factory, "blocked") && typeof factory.blocked === "function"
      ? factory.blocked.bind(factory)
      : undefined;
  const blockedNow = (): { message: string } | undefined => {
    if (!blockedFn) return undefined;
    try {
      return blockedFn();
    } catch {
      // Fail closed: a check that throws leaves the start blocked.
      return { message: BLOCKED_MESSAGE };
    }
  };
  const emitter = createEmitter({
    onEvent: o.onEvent,
    now,
    setTimeout: setT,
    clearTimeout: clearT,
  });
  const slots: (Slot | undefined)[] = Array.from({ length: maxWorkers }, () => undefined);
  const queue: Job[] = [];
  const tenants = new Map<string | undefined, Tenant>();
  let starts = 0; // counts job starts, for the order between keys
  // The last start of keys whose record went idle, bounded, and a watermark that only rises when the oldest entry is
  // evicted. A key with no record and no entry ranks at the watermark. Without it, rotating newcomers (each one new to
  // the order) would beat a held tree's key for ever and starve its child.
  const remembered = new Map<string | undefined, number>();
  const rememberMax = Number.isFinite(maxQueue) ? maxQueue + maxWorkers : 1024;
  let watermark = -1;
  const trees = new Map<string, TreeJobs>();
  const inflight = new Set<Promise<unknown>>();
  let closed = false;
  let wantWarm = false; // a kill, a one-job assignment or warm() left fewer than `size` executors: refill when a place is free
  let inBackoff = false;
  let backoffTimer: unknown;
  let backoffEnds = 0;
  let ladder = 0; // backoffs entered since the last ready
  let allLostSignalled = false;
  let pumping = false;
  let again = false;

  const occupied = () => slots.filter((s) => s !== undefined);
  const live = () => occupied().filter((s) => s.state === "live");
  const lostCount = () => occupied().filter((s) => s.state === "ending" && s.lost).length;
  const emit = (
    kind: ExecutorEvent["kind"],
    slot: number | null,
    correlationId: string | null,
    classification: string,
    extra: { fix?: string; untrustedHead?: string; security?: boolean; pid?: number } = {},
  ) => emitter.emit({ kind, slot, correlationId, classification, security: false, ...extra });

  // The backoff state is set here, before any event goes out: a subscriber that submits from inside `start-failed`
  // must meet the backoff. Returns whether this call entered it.
  const beginBackoff = (): boolean => {
    if (inBackoff || closed) return false;
    inBackoff = true;
    ladder++;
    const ms = Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** (ladder - 1));
    backoffEnds = now() + ms;
    backoffTimer = setT(() => {
      backoffTimer = undefined;
      inBackoff = false;
      emit("backoff-left", null, null, "period-ended");
      pump();
    }, ms);
    return true;
  };

  // A call refused for the backoff ran nothing; it is told when the period ends (#262).
  const refusedForBackoff = (): Outcome<never> => {
    const out = {
      ok: false as const,
      error: {
        code: "unavailable",
        message: START_FAILED,
        minted: true,
        retryAfterMs: Math.max(0, backoffEnds - now()),
      },
    };
    reasons.set(out.error, "backoff");
    return out;
  };

  // Nothing ran for a job posted to a start that failed, unless the executor made a bridge request for it (`ran`).
  const reportStartFailed = (
    idx: number,
    classification: string,
    job: Job | undefined,
    entered: boolean,
    ran = false,
    reach = false,
  ) => {
    // A refused reach check is a security event of its own, not an ordinary start failure.
    if (reach)
      emit("reach-failed", idx, job?.correlationId ?? null, classification, { security: true });
    else emit("start-failed", idx, job?.correlationId ?? null, classification);
    if (entered) emit("backoff-entered", null, null, "failed-start");
    job?.settle(
      ran
        ? failed("host-error", WORKER_FAILED)
        : inBackoff
          ? refusedForBackoff()
          : unavailable(START_FAILED, "child-start-failed"),
    );
  };

  const startFailed = (
    idx: number,
    classification: string,
    job: Job | undefined,
    reach = false,
  ) => {
    wantWarm = false; // a failed replacement is retried on demand only
    reportStartFailed(idx, classification, job, beginBackoff(), false, reach);
  };

  const stopIdle = (slot: Slot) => {
    if (slot.idleTimer !== undefined) clearT(slot.idleTimer);
    slot.idleTimer = undefined;
  };

  // The end is asked for (or already happened); the slot is held until it is observed.
  const retire = (slot: Slot, correlationId: string | null, callEnd: boolean) => {
    slot.state = "ending";
    slot.correlationId = correlationId;
    if (slot.readyTimer !== undefined) clearT(slot.readyTimer);
    slot.readyTimer = undefined;
    stopIdle(slot);
    const markLost = (pid?: number) => {
      if (slot.endTimer !== undefined) clearT(slot.endTimer);
      slot.endTimer = undefined;
      if (slots[slot.idx] !== slot || slot.lost) return;
      slot.lost = true;
      for (const w of slot.onLost.splice(0)) w();
      emit(
        "slot-lost",
        slot.idx,
        slot.correlationId,
        "end-not-observed",
        pid === undefined ? {} : { pid },
      );
      if (!allLostSignalled && lostCount() === maxWorkers) {
        allLostSignalled = true;
        emit("all-slots-lost", null, null, "end-not-observed", { fix: ALL_LOST_FIX });
      }
      pump(); // a lost slot counts as stuck, which can complete a stall
    };
    // An executor that owns its loss decides when; a lost that settles after the end finds the slot gone. A lost that
    // rejects fails closed: the slot is lost, without a pid.
    let owned: ReturnType<typeof lostOf>;
    try {
      owned = lostOf(slot.exec);
    } catch {
      // a getter that throws is no lost promise: the 1 s timer decides
    }
    if (owned) {
      owned.then(
        (l) => markLost(pidOf(l)),
        () => markLost(),
      );
      // Fail closed: an executor that settles neither is lost after the backstop.
      slot.endTimer = setT(() => markLost(), LOST_BACKSTOP_MS);
    } else slot.endTimer = setT(() => markLost(), END_MS);
    if (callEnd) {
      try {
        slot.exec.end();
      } catch {
        // the end is judged by `ended`, not by this call
      }
    }
  };

  const ended = (slot: Slot) => {
    if (slots[slot.idx] !== slot) return;
    // Gone without a report: it is reported now, and the slot is freed below like any other observed end.
    if (slot.state === "live") exited(slot, { cause: "exit" });
    if (slot.endTimer !== undefined) clearT(slot.endTimer);
    slot.endTimer = undefined;
    slots[slot.idx] = undefined;
    if (slot.lost) {
      emit("slot-recovered", slot.idx, null, "end-observed");
      if (lostCount() < maxWorkers) allLostSignalled = false;
    }
    pump();
  };

  const started = (slot: Slot) => {
    if (slots[slot.idx] !== slot || slot.state !== "live" || slot.started) return;
    slot.started = true;
    if (slot.readyTimer !== undefined) clearT(slot.readyTimer);
    slot.readyTimer = undefined;
    slot.job?.arm?.();
  };

  // What a call gets when its executor ran out of memory. The flag is one executor's and reaches only its own call; a JS
  // validate has no outcome of its own to give, so it is a lost executor.
  const oomOutcome = (job: Job | undefined): Outcome<never> => {
    if (job?.compile !== undefined) {
      if (job.compile === "recompile")
        return failed(VALIDATE_TRAP.recompile.code, VALIDATE_TRAP.recompile.message);
      // Whole MiB when exact, else bytes, as the option's own messages say it.
      const v = own(o, "memoryLimitBytes");
      const n = typeof v === "number" ? v : undefined;
      const limit =
        n === undefined
          ? ""
          : ` (memoryLimitBytes = ${n % 1048576 === 0 ? `${n / 1048576} MiB` : `${n} bytes`})`;
      return failed(
        VALIDATE_TRAP.outOfMemory.code,
        `compiling the component needs more memory than this host allows${limit}`,
      );
    }
    if (job?.kind === "run") return failed("memory-limit", EXECUTOR_OOM);
    return failed("host-error", WORKER_FAILED);
  };

  // An end nobody asked for, or a start that did not finish. The executor's report is read as own properties only, so
  // nothing set on Object.prototype reaches it, and an escaped child's text decides only the words below.
  const exited = (slot: Slot, report: Omit<ExecutorExit, "cause"> & { cause: string }) => {
    if (slots[slot.idx] !== slot || slot.state !== "live") return;
    const e = readExit(report);
    if (e.cause === "messageerror") started(slot); // it posted something, so it is up
    const job = slot.job;
    slot.job = undefined;
    if (job) job.slot = undefined;
    const correlationId = job?.correlationId ?? null;
    // Retired before any event goes out: a subscriber that calls the pool from inside one must not be given this slot.
    retire(slot, correlationId, e.cause !== "exit");
    if (!slot.started) {
      startFailed(
        slot.idx,
        e.startClass ?? (e.cause === "ready-timeout" ? e.cause : "exited-before-ready"),
        job,
        e.reach,
      );
    } else {
      const head =
        e.cause === "error" && typeof e.message === "string"
          ? { untrustedHead: escapeAndCut(e.message).line.slice(1, -1) }
          : {};
      emit("executor-lost", slot.idx, correlationId, e.oom ? "out-of-memory" : e.cause, head);
      // Never retried: an action may have written already.
      job?.settle(e.oom ? oomOutcome(job) : failed("host-error", WORKER_FAILED));
    }
    pump();
  };

  const startExecutor = (job: Job | undefined): Slot | undefined => {
    const idx = slots.indexOf(undefined);
    let exec: Executor;
    try {
      exec = factory.start(idx);
    } catch {
      startFailed(idx, "constructor-threw", job);
      return undefined;
    }
    const slot: Slot = {
      idx,
      exec,
      state: "live",
      started: false,
      ready: false,
      served: false,
      blocked: false,
      compose: false,
      d: createDispatch(),
      idleTimer: undefined, // own, as a job's compile
      lost: false,
      onLost: [],
      correlationId: null,
    };
    slots[idx] = slot;
    slot.readyTimer = setT(() => {
      slot.readyTimer = undefined;
      if (slot.state === "live" && !slot.started) exited(slot, { cause: "ready-timeout" });
    }, READY_MS);
    exec.onMessage((m) => onMessage(slot, m));
    exec.onExit((e) => exited(slot, e));
    exec.ready.then(
      () => {
        // Only a ready resets the ladder and ends the period in which a breach is a failed start. The slot check drops a
        // ready that settles after a breach in the same turn retired the slot.
        if (slots[slot.idx] === slot && slot.state === "live") {
          slot.ready = true;
          ladder = 0;
        }
        started(slot);
        // A one-job child that took a call while still starting stops counting as a spare only now; refill then.
        if (!slot.exec.reusable && slot.job && slots[slot.idx] === slot && slot.state === "live") {
          wantWarm = true;
          pump();
        }
      },
      () => {},
    );
    exec.ended.then(
      () => ended(slot),
      () => ended(slot),
    );
    return slot;
  };

  // A tree that names no tenant (an open host) is keyless: no per-key share, first in, first out.
  // A tree's tenant and nested are read as own properties only; anything else is absent.
  const keyOf = (tree: Tree): string | undefined => {
    const v = own(tree, "tenant");
    return typeof v === "string" ? v : undefined;
  };
  const isNested = (tree: Tree): boolean => own(tree, "nested") === true;
  const tenantOf = (key: string | undefined): Tenant => {
    let t = tenants.get(key);
    if (!t) {
      const kept = remembered.get(key);
      remembered.delete(key);
      t = { key, last: kept ?? watermark, queued: 0, active: 0, transit: 0, held: new Map() };
      tenants.set(key, t);
    }
    return t;
  };
  const prune = (t: Tenant) => {
    if (t.queued === 0 && t.transit === 0 && t.active === 0 && tenants.get(t.key) === t) forget(t);
  };
  const forget = (t: Tenant) => {
    tenants.delete(t.key);
    if (t.last <= watermark) return; // ranks at the watermark anyway
    remembered.set(t.key, t.last);
    if (remembered.size <= rememberMax) return;
    let oldest: string | undefined;
    let at = Number.POSITIVE_INFINITY;
    let found = false;
    for (const [k, v] of remembered)
      if (v < at) {
        oldest = k;
        at = v;
        found = true;
      }
    if (found) {
      remembered.delete(oldest);
      watermark = Math.max(watermark, at);
    }
  };
  // A tree counts against its tenant while any of its jobs holds an executor, blocked or not, and while a root of it is
  // in transit.
  const standing = (t: Tenant) => t.held.size + t.transit;
  // Only a root that opens a tree waits on the share: a frame of a tree that holds an executor, a nested frame (its
  // root may be on another scheduler) and a job with no tree never do.
  const capped = (tree: Tree | undefined, t: Tenant | undefined) =>
    tree !== undefined &&
    !isNested(tree) &&
    keyOf(tree) !== undefined &&
    t !== undefined &&
    !t.held.has(tree.token) &&
    standing(t) >= maxPerKey;
  const eligible = (job: Job) => !capped(job.tree, job.tenant);
  const leaveQueue = (job: Job) => {
    const i = queue.indexOf(job);
    if (i < 0) return;
    queue.splice(i, 1);
    job.tenant.queued--;
    prune(job.tenant);
  };
  // The eligible job of the tenant that started longest ago; the oldest job wins a tie, and within a tenant. When one
  // executor is left (fullPool), a queued job of a tree that already holds one here goes first, in that same order:
  // handing the last executor to a new root would leave that tree's parent waiting on a child with no place to run.
  const pick = (fullPool: boolean): Job | undefined => {
    const best = (held: boolean): Job | undefined => {
      let b: Job | undefined;
      for (const j of queue)
        if (
          eligible(j) &&
          (!held || isHeldChild(j)) &&
          (b === undefined || j.tenant.last < b.tenant.last)
        )
          b = j;
      return b;
    };
    return (fullPool ? best(true) : undefined) ?? best(false);
  };

  // Before the job leaves the queue, so the tenant's record is never empty in between. The job holds its tree from here
  // until it settles, whether it reaches an executor or not.
  const claim = (job: Job) => {
    job.tenant.last = ++starts;
    job.tenant.active++;
    job.holds = true;
    if (job.tree) {
      const h = job.tenant.held.get(job.tree.token);
      if (h) h.jobs++;
      else job.tenant.held.set(job.tree.token, { jobs: 1, first: starts });
    }
  };

  // A queued job whose tree already holds an executor here. The token decides, never `nested`: the core marks a call
  // nested whenever an uploaded frame of its tree sits above it, and that frame may be on another scheduler.
  const isHeldChild = (job: Job) => job.tree !== undefined && job.tenant.held.has(job.tree.token);

  // Every executor waits on a composed call and no queued job can start until one frees: refuse one queued child so
  // its parent resumes. Only a tree that holds an executor here can be refused; any other job waits for its deadline.
  // Returns true after a refusal, so the caller checks again: a tree with a second queued job loses it too while the
  // stall holds. One refusal per detection.
  const refuseStalled = (): boolean => {
    if (queue.length === 0 || occupied().length < maxWorkers) return false;
    const waiting = new Set<string>();
    for (const j of queue) if (isHeldChild(j)) waiting.add((j.tree as Tree).token);
    if (waiting.size === 0) return false;
    for (const s of slots) {
      if (!s) continue;
      const lost = s.state === "ending" && s.lost;
      const stuck =
        s.state === "live" &&
        s.blocked &&
        s.compose &&
        s.job?.tree !== undefined &&
        waiting.has(s.job.tree.token);
      if (!lost && !stuck) return false;
    }
    let victim: Job | undefined;
    let vActive = 0;
    let vFirst = 0;
    for (const j of queue) {
      if (!isHeldChild(j)) continue;
      const first = j.tenant.held.get((j.tree as Tree).token)?.first ?? 0;
      // The tenant holding the most executors, then the newest tree, then the newest job (>= takes the later one).
      if (
        victim === undefined ||
        j.tenant.active > vActive ||
        (j.tenant.active === vActive && first >= vFirst)
      ) {
        victim = j;
        vActive = j.tenant.active;
        vFirst = first;
      }
    }
    if (!victim) return false;
    leaveQueue(victim);
    victim.settle(unavailable(COMPOSE_STALLED_MESSAGE, "queue-full"));
    // After the refusal settles, so a subscriber that submits from inside the event meets a queue without the child.
    emit("compose-stalled", null, victim.correlationId ?? null, "every-slot-waiting", {
      fix: composeStalledFix(o.workersOption ?? "maxWorkers"),
    });
    return true;
  };

  const assign = (slot: Slot, job: Job) => {
    // A one-job executor stops being a spare here: the pool asks for its replacement.
    if (!slot.exec.reusable) wantWarm = true;
    stopIdle(slot);
    slot.job = job;
    slot.served = false;
    job.slot = slot;
    if (slot.started) job.arm?.();
    // Own properties: nothing set on Object.prototype may turn a JS job into a wasm one.
    const wasm = own(job, "wasm") as WasmJob | undefined;
    if (wasm?.op === "compile") job.compile = wasm.recompile ? "recompile" : "first";
    slot.d.begin(
      wasm?.op === "compile" ? "envelope" : job.kind === "validate" ? "none" : "bytes",
      job[FORWARD] ? MAX_HANDED_BYTES : undefined,
    );
    try {
      slot.exec.send({
        kind: job.kind,
        source: job.source,
        input: own(job, "input") as Uint8Array | undefined,
        wasm,
        http: own(job, "http") as boolean | undefined,
        heapBytes: own(job, "heapBytes") as number | undefined,
        // A forwarding job's sink is at the front, so its forwarding says whether there is one.
        log: job[FORWARD]?.log ?? (job.onLog ?? o.onLog) !== undefined,
        ms: Math.max(0, Math.min(job.deadlineAt - now(), runLimit(job))),
      });
    } catch {
      // not cloneable: the caller's input was not data
      slot.job = undefined;
      job.slot = undefined;
      job.settle(failed("host-error", "the request could not be sent to a worker"));
    }
    handedOver(job);
  };

  // Executors above `size` are started for a deep tree's frames. An idle one is kept for a while, then ended if there
  // are still more than `size`; the pick takes the lowest index, so the ones above go idle first.
  const reapLater = () => {
    const lives = live();
    if (lives.length <= size) return;
    for (const slot of lives) {
      if (slot.job || !slot.exec.reusable || slot.idleTimer !== undefined) continue;
      slot.idleTimer = setT(() => {
        slot.idleTimer = undefined;
        if (live().length > size) kill(slot, null, false);
      }, REAP_MS);
    }
  };

  // The job's own references to its data end here; the executor holds the copy it was sent.
  const handedOver = (job: Job) => {
    job.reservation.release();
    job.input = undefined;
    job.wasm = undefined;
  };

  // The executors that count toward `size` when the pool refills: a reusable one comes back to the pool after its job, a
  // one-job one counts only while it waits unused, so a busy one is replaced by a spare up to maxWorkers.
  // A one-job child still in start counts while busy, so at most `size` children start at once.
  const warmCount = () => live().filter((s) => s.exec.reusable || !s.job || !s.started).length;

  const step = () => {
    while (queue.length > 0) {
      const lives = live();
      // Executors blocked in the bridge do not count: their child needs one to finish.
      if (lives.filter((s) => s.job && !s.blocked).length >= size) break;
      let slot = lives.find((s) => !s.job && s.started) ?? lives.find((s) => !s.job);
      // One place left (an idle executor or a free index): it must not go to a root while a held tree's child waits.
      const idle = lives.filter((s) => !s.job).length;
      const fullPool = idle + (maxWorkers - occupied().length) === 1;
      // A job that waits on its tenant's share is skipped, so it never holds up the jobs behind it.
      const job = pick(fullPool);
      if (!job) break;
      // A job that finds no executor stays where it is.
      if (!slot && occupied().length >= maxWorkers) break;
      claim(job);
      leaveQueue(job);
      // A one-job executor is never handed a job while the factory is blocked: a child whose end cannot be shown is lost.
      // A blocked factory is no failed start (no event, no backoff), and it is checked before the backoff so the operator's
      // message is the one a caller reads; a refusal for backoff comes only when no blocked factory explains it.
      const blocked = !slot?.exec.reusable ? blockedNow() : undefined;
      if (blocked) {
        job.settle(unavailable(blocked.message, "operator"));
        continue;
      }
      if (!slot) {
        // A call that needs an executor is refused while the backoff lasts; one that finds a spare runs.
        if (inBackoff) {
          job.settle(refusedForBackoff());
          continue;
        }
        slot = startExecutor(job);
        if (!slot) continue;
      }
      assign(slot, job);
    }
    if (wantWarm) {
      while (
        !closed &&
        !inBackoff &&
        !blockedNow() &&
        warmCount() < size &&
        occupied().length < maxWorkers
      ) {
        if (!startExecutor(undefined)) break;
      }
      if (closed || warmCount() >= size) wantWarm = false;
    }
    if (refuseStalled()) again = true;
    reapLater();
  };
  const pump = () => {
    if (pumping) {
      again = true;
      return;
    }
    pumping = true;
    try {
      do {
        again = false;
        step();
      } while (again);
    } finally {
      pumping = false;
    }
  };

  const kill = (slot: Slot, correlationId: string | null, warm: boolean) => {
    retire(slot, correlationId, true);
    if (warm) wantWarm = true;
  };

  const current = (slot: Slot, job: Job) =>
    slots[slot.idx] === slot && slot.state === "live" && slot.job === job && !job.done;

  // The executor broke the protocol (ADR 0023 section 3): it is destroyed, a call in progress ends host-error, and one
  // already finished keeps its outcome. A replacement is made when a place is free.
  const breach = (slot: Slot, why: string, correlationId: string | null) => {
    kill(slot, correlationId, true);
    emit("protocol-breach", slot.idx, correlationId, why, { security: true });
  };

  // The backoff is entered before any event goes out, as for any failed start: a subscriber that submits from inside
  // `protocol-breach` must meet it. Events keep the order protocol-breach, start-failed, backoff-entered.
  const breachAtStart = (slot: Slot, job: Job | undefined, why: string) => {
    slot.job = undefined;
    slot.blocked = false;
    slot.compose = false;
    if (job) job.slot = undefined;
    const correlationId = job?.correlationId ?? null;
    wantWarm = false;
    const entered = beginBackoff();
    retire(slot, correlationId, true);
    emit("protocol-breach", slot.idx, correlationId, why, { security: true });
    reportStartFailed(slot.idx, "protocol-breach", job, entered, slot.served);
    pump();
  };

  const onMessage = (slot: Slot, raw: unknown) => {
    // An executor we killed (deadline) may still have messages queued; nothing it says reaches the embedder.
    if (slots[slot.idx] !== slot || slot.state !== "live") return;
    const job = slot.job;
    const v = slot.d.accept(raw, job !== undefined);
    // A breach before ready is a failed start, so executors that always break the protocol at start meet the backoff.
    if (v.k === "breach" && !slot.ready) {
      breachAtStart(slot, job, v.why);
      return;
    }
    started(slot); // whatever else it says first counts as started
    if (v.k === "ignore") return;
    if (v.k === "breach") {
      slot.job = undefined;
      slot.blocked = false;
      slot.compose = false;
      if (job) job.slot = undefined;
      breach(slot, v.why, job?.correlationId ?? null);
      job?.settle(failed("host-error", WORKER_FAILED));
      pump();
    } else if (v.k === "log") {
      if (job?.logFailed) return; // the call has failed; the worker records any other failure itself
      try {
        // Routed by the executor's current job, never by arrival order across executors.
        const fw = job?.[FORWARD];
        // A child may send lines it was not asked for; the dispatch has counted them, and they go nowhere.
        const r: unknown = fw
          ? fw.log
            ? fw.rawLog(v.raw)
            : undefined
          : (job?.onLog ?? o.onLog)?.(v.entry);
        if (r && typeof (r as PromiseLike<unknown>).then === "function")
          (r as PromiseLike<unknown>).then(undefined, () => {}); // an async sink's rejection must not crash the host
      } catch {
        if (job) job.logFailed = true; // fail closed, as createRunner does
      }
    } else if (v.k === "done") {
      slot.job = undefined;
      slot.blocked = false;
      slot.compose = false;
      const correlationId = job?.correlationId ?? null;
      if (job) job.slot = undefined;
      // A one-job child ends before the outcome is reported, so no scheduling inside the settle hands it another job.
      // A stray's executor is retired too, before the settle: a queued job must not reach an executor out of step.
      if (v.stray || !slot.exec.reusable) kill(slot, correlationId, true);
      job?.settle(job.logFailed ? failed("host-error", "onLog failed in the host") : v.outcome);
      // A reply nobody read means the executor's bridge is out of step with ours; the next job would read it as its
      // own. The executor is replaced, never reused, and the outcome it finished with stands.
      if (v.stray)
        emit("protocol-breach", slot.idx, correlationId, "unread-reply", { security: true });
      pump();
    } else if (job) {
      slot.served = true;
      slot.blocked = true;
      slot.compose = v.iface === "compose";
      pump(); // the child this import starts may need an executor
      bridge(slot, job, v).catch(() => {
        if (!current(slot, job)) return;
        slot.blocked = false;
        slot.compose = false;
        reply(slot, v.id, { k: "host" }, v.iface, v.fn);
      });
    }
  };

  const reply = (slot: Slot, id: number, r: Reply, iface: string, fn: string) => {
    slot.d.replied(r, iface, fn);
    slot.exec.reply(id, r);
  };

  const bridge = async (
    slot: Slot,
    job: Job,
    m: { id: number; iface: string; fn: string; args: unknown[] },
  ) => {
    let r: Reply = { k: "host" };
    const left = job.deadlineAt - now();
    // Past the deadline or after a log failure nothing may reach the embedder; the worker records the host failure.
    if (!job.done && !job.logFailed && left > 0) {
      try {
        // m.iface and m.fn are WIT names the dispatch module checked against its own table.
        const fw = job[FORWARD];
        // The frame host's rule: the interface object and the function are own data properties.
        const imports = own(job, "imports") as object | undefined;
        const target = imports ? member(imports, m.iface) : undefined;
        const f = isObj(target) ? member(target, m.fn) : undefined;
        if (!fw && typeof f !== "function") {
          r = { k: "unsupported" };
        } else {
          // Counted so a nested job's outcome waits for its import, and a frame composed meanwhile is refused (#593).
          const composing = m.iface === "compose";
          // Its own signal, for the core to end the child with. A forwarded compose gets none here.
          const ctl = composing && !fw ? new AbortController() : undefined;
          if (composing) {
            job.composing++;
            job.composeCtl = ctl;
          }
          try {
            if (fw) {
              // The front serves the import with its caller's authority; its Reply goes to the executor as it came.
              // A forwarder's failure is never read as a refusal.
              r = await Promise.resolve()
                .then(() => fw.forward(m.iface, m.fn, m.args))
                .catch((): Reply => ({ k: "host" }));
            } else {
              // compose gets the tree's time left, as in process; the dispatch module allows no extra argument.
              const args = ctl ? [...m.args, { remainingMs: left, signal: ctl.signal }] : m.args;
              const v: unknown = await (f as (...a: unknown[]) => unknown).apply(target, args);
              // Only the view's own bytes cross, never its parent buffer.
              r = { k: "ok", v: isU8(v) ? new Uint8Array(v) : v }; // a copy: Buffer.slice() is a view
            }
          } finally {
            if (composing) {
              job.composeCtl = undefined;
              importReturned(job);
            }
          }
        }
      } catch (e) {
        try {
          r = isRefusal(e) ? { k: "refuse", code: e.code, message: e.message } : { k: "host" }; // never the host's own text
        } catch {
          r = { k: "host" };
        }
      }
    }
    // The call ended (deadline) while the import ran: the executor is gone, there is no one to reply to.
    if (!current(slot, job)) return;
    slot.blocked = false;
    slot.compose = false;
    reply(slot, m.id, r, m.iface, m.fn);
  };

  // A compose import of `job` has returned. If the job settled meanwhile, its count leaves the tree's orphans, and a
  // held outcome goes out with the last one.
  const importReturned = (job: Job) => {
    job.composing--;
    if (!job.done) return;
    const rec = job.rec;
    if (rec) {
      rec.orphans--;
      pruneTree(job);
    }
    if (job.composing === 0) job.deliver?.();
  };
  const pruneTree = (job: Job) => {
    const rec = job.rec;
    if (
      rec &&
      rec.jobs.length === 0 &&
      rec.orphans <= 0 &&
      job.tree &&
      trees.get(job.tree.token) === rec
    )
      trees.delete(job.tree.token);
  };
  // Ends every listed job that started after `job`, last first: a queued one never ran, a sent one is killed. Runs
  // inside the settle of `job`, before its outcome is delivered, so the ends are issued before its composer resumes.
  const endDescendants = (job: Job) => {
    const rec = job.rec;
    if (!rec) return;
    const i = rec.jobs.indexOf(job);
    if (i < 0) return;
    const later = rec.jobs.splice(i);
    later.shift();
    for (let k = later.length - 1; k >= 0; k--) {
      const d = later[k];
      if (!d || d.done) continue;
      // A queued one whose own deadline has come ends timeout, as its own timer would end it at that instant.
      d.expire?.(
        queue.includes(d) && now() < d.deadlineAt
          ? unavailable(PARENT_ENDED, "parent-ended")
          : undefined,
      );
    }
    pruneTree(job);
  };

  const wouldWait = (tree?: Tree) => {
    // Every slot lost needs the operator, not a queue place: the call must reach that refusal, not "at capacity".
    if (lostCount() === maxWorkers) return false;
    // A root of a tenant at its share waits whatever is free. Whether the queue is empty says nothing: it may hold only
    // jobs that cannot start.
    if (capped(tree, tree && tenants.get(keyOf(tree)))) return true;
    const lives = live();
    // The same test step() applies, so the answer matches where the job would land: executors the size bound leaves,
    // limited to the idle and the startable ones. A call in transit takes one of them before this call does.
    const room = size - lives.filter((s) => s.job && !s.blocked).length;
    const free = lives.filter((s) => !s.job).length + (maxWorkers - occupied().length);
    return Math.min(room, free) <= transitRuns;
  };

  // The refusal step() gives, after everything submit and step() check before it. An idle executor leaves the call to
  // submit even when calls in transit may take it: one that is aborted or refused takes none.
  const backoffRefusal = (tree?: Tree): Outcome<never> | undefined => {
    if (!inBackoff || closed || lostCount() === maxWorkers || wouldWait(tree)) return undefined;
    if (tree && isNested(tree) && (trees.get(tree.token)?.orphans ?? 0) > 0) return undefined;
    if (live().some((s) => !s.job) || blockedNow()) return undefined;
    return refusedForBackoff();
  };

  const reserve = (bytes: number, waits: boolean, tree?: Tree): Reservation | undefined => {
    if (reservedBytes + bytes > maxBytes) return undefined;
    if (waits && queue.length + waitPlaces >= maxQueue) return undefined;
    reservedBytes += bytes;
    let inTransit = true;
    // A root that will not wait counts toward its tenant until it reaches submit, so a second root in the same turn sees it.
    let counted: Tenant | undefined;
    if (waits) waitPlaces++;
    else {
      transitRuns++;
      if (
        tree &&
        keyOf(tree) !== undefined &&
        !isNested(tree) &&
        !tenants.get(keyOf(tree))?.held.has(tree.token)
      ) {
        counted = tenantOf(keyOf(tree));
        counted.transit++;
      }
    }
    let freed = false;
    // Leaves transit exactly once, whether by hand-over to submit or by release.
    const enter = () => {
      if (!inTransit) return;
      inTransit = false;
      if (waits) waitPlaces--;
      else transitRuns--;
      if (counted) {
        counted.transit--;
        prune(counted);
        counted = undefined;
      }
    };
    return {
      enter,
      release() {
        if (freed) return;
        freed = true;
        enter();
        reservedBytes -= bytes;
      },
    };
  };

  // Every slot lost comes before both ceilings: no room in the queue would serve the call, and a retry cannot either.
  const reserveRefusal = (): Outcome<never> =>
    lostCount() === maxWorkers
      ? unavailable(ALL_LOST_MESSAGE, "operator")
      : unavailable("the pool is at capacity", "queue-full");

  const submit = (spec: SchedulerJob): Promise<Outcome<Uint8Array>> => {
    // Nothing below may close over `spec`: its input and component would then live as long as the job's timers.
    const { signal, deadlineMs: ms } = spec;
    const held = spec.reservation;
    const refuse = (outcome: Outcome<never>) => {
      held?.release();
      return Promise.resolve(outcome);
    };
    // The forwarding mode replaces the import lookup, so a job that brings imports too has no meaning.
    if (spec[FORWARD] !== undefined && spec.imports !== undefined)
      return refuse(failed("host-error", WORKER_FAILED));
    if (closed) return refuse(unavailable("the pool is closed", "closed"));
    // #240: an aborted request never takes a queue slot or an executor.
    if (isAborted(signal)) return refuse(aborted());
    // #593: a frame composed while a settled frame of its tree still has its import running is a late frame.
    if (
      spec.kind === "run" &&
      spec.tree &&
      isNested(spec.tree) &&
      (trees.get(spec.tree.token)?.orphans ?? 0) > 0
    )
      return refuse(unavailable(PARENT_ENDED, "parent-ended"));
    // With every slot lost no call can be served until the operator acts.
    if (lostCount() === maxWorkers) return refuse(unavailable(ALL_LOST_MESSAGE, "operator"));
    // A job that took no reservation on the way in takes its bytes now, before it is queued.
    const reservation = held ?? reserve(spec.bytes ?? 0, false);
    if (!reservation) return Promise.resolve(reserveRefusal());
    // The tenant's record is held by the queue before the reservation lets go of it, so its order survives.
    const tenant = tenantOf(spec.tree && keyOf(spec.tree));
    tenant.queued++;
    reservation.enter();
    // Built here, outside the promise's executor, so that the executor does not close over `spec`.
    const job: Job = {
      ...spec,
      reservation,
      tenant,
      holds: false,
      deadlineAt: now() + ms,
      done: false,
      logFailed: false,
      composing: 0,
      composeCtl: undefined, // own, so nothing on Object.prototype answers for it
      compile: undefined, // as composeCtl
      arm: undefined, // as compile
      settle: () => {},
    };
    // Settles when the job ends, not when a held nested outcome is delivered: close() must not wait on the core's import.
    let ended!: () => void;
    const endedP = new Promise<void>((r) => (ended = r));
    const p = new Promise<Outcome<Uint8Array>>((resolve) => {
      job.settle = (out) => {
        if (job.done) return;
        job.done = true;
        ended();
        // Its running imports count as orphans before anything else runs, on every route, so no frame composed by one is
        // admitted while an ancestor's end is still being issued.
        if (job.rec) job.rec.orphans += job.composing;
        // Fixed here; a nested job's delivery may come later.
        const final = now() > job.deadlineAt ? failed("timeout", "deadline exceeded") : out;
        endDescendants(job);
        handedOver(job);
        if (job.holds) {
          job.holds = false;
          job.tenant.active--;
          if (job.tree) {
            const h = job.tenant.held.get(job.tree.token);
            if (h && --h.jobs <= 0) job.tenant.held.delete(job.tree.token);
          }
          prune(job.tenant);
        }
        clearT(timer);
        unlisten();
        // Still set only while the import is open. After the descendants' end, so they keep its answer.
        job.composeCtl?.abort();
        // A result handled after the deadline is a timeout, not a late success. A nested frame answers once its own
        // compose import has returned, so its composer stays suspended while anything it started may still run.
        job.deliver = () => {
          job.deliver = undefined;
          resolve(final);
        };
        // No timer: a release before the import returns could resume the composer beside a descendant this scheduler
        // cannot see (another pool, a native frame). The hold is not bounded here, so close() does not wait for it; the
        // outcome is still delivered if the import returns later. A forwarded job is held by the front that serves its
        // imports, which learns of its end only from this outcome.
        const held = job.rec && job.tree && isNested(job.tree) && job.composing > 0;
        if (held && job[FORWARD] === undefined) return;
        job.deliver();
      };
      // Wall-clock, on the host's main thread: preempts a loop and a hung import alike. The job's own timer and the
      // request's abort end it the same way.
      const expire = (outcome: Outcome<never> = failed("timeout", "deadline exceeded")) => {
        leaveQueue(job);
        job.settle(outcome);
        const slot = job.slot;
        if (slot && slot.job === job && slot.state === "live") {
          slot.job = undefined;
          job.slot = undefined;
          kill(slot, job.correlationId ?? null, true);
          pump();
        }
      };
      const runMs = runLimit(job);
      if (runMs < ms)
        job.arm = () => {
          job.arm = undefined;
          if (job.done || now() + runMs >= job.deadlineAt) return;
          clearT(timer);
          job.deadlineAt = now() + runMs;
          timer = setT(() => expire(), runMs);
        };
      // The listener goes first and cannot throw, so no timer is armed before a step that can still fail (#240).
      const unlisten = listenAbort(signal, () => expire(aborted()));
      let timer = setT(() => expire(), Math.min(ms, MAX_TIMER_MS));
      job.expire = expire;
      if (job.kind === "run" && job.tree) {
        const rec = trees.get(job.tree.token) ?? { jobs: [], orphans: 0 };
        trees.set(job.tree.token, rec);
        job.rec = rec;
        rec.jobs.push(job);
      }
      queue.push(job);
      pump();
      // Still waiting with the queue (and the reserved calls that will wait) over its bound: refuse this one, whatever
      // the executor count.
      if (queue.length + waitPlaces > maxQueue && queue.includes(job)) {
        leaveQueue(job);
        job.settle(unavailable("the pool is at capacity", "queue-full"));
      }
    });
    inflight.add(endedP);
    void endedP.finally(() => inflight.delete(endedP));
    return p;
  };

  let closing: Promise<void> | undefined;
  return {
    submit,
    reserve,
    reserveRefusal,
    wouldWait,
    backoffRefusal,
    emit: (e: PendingEvent) => emitter.emit(e),
    warm() {
      if (closed) return;
      wantWarm = true;
      pump();
    },
    get executors(): ExecutorCounts {
      const lives = live();
      return Object.freeze({
        live: lives.length,
        spare: lives.filter((s) => s.started && !s.job).length,
        lost: lostCount(),
        backingOff: inBackoff ? Math.max(0, size - warmCount()) : 0,
      });
    },
    close: () =>
      (closing ??= (async () => {
        closed = true;
        for (const j of [...queue]) {
          leaveQueue(j);
          j.settle(unavailable("the pool is closed", "closed"));
        }
        await Promise.allSettled([...inflight]); // each job ends at its own deadline; a held nested outcome is not awaited
        const waits: Promise<void>[] = [];
        for (const s of occupied()) {
          // An executor that owns its loss is waited on until its end or its loss, whichever comes first: its own clock
          // decides, and a bound here would give up on a child that may still run. Any other end is bounded at a second:
          // not observed by then it is a lost slot, not a hung close.
          let owned: ReturnType<typeof lostOf>;
          try {
            owned = lostOf(s.exec);
          } catch {
            // as in retire: no lost promise, the 1 s bound
          }
          if (s.state === "live") retire(s, null, true);
          if (s.lost) continue; // its end may never come
          waits.push(
            new Promise<void>((res) => {
              const t = owned ? undefined : setT(res, END_MS);
              const done = () => {
                if (t !== undefined) clearT(t);
                res();
              };
              s.exec.ended.then(done, done);
              owned?.then(done, done);
              if (owned) s.onLost.push(done);
            }),
          );
        }
        await Promise.all(waits);
        if (backoffTimer !== undefined) clearT(backoffTimer);
        backoffTimer = undefined;
        emitter.close();
      })()),
  };
}

// createWorkerdDriver: the front half of ADR 0026. It runs in the caller's Worker, frames each call, admits the call's
// tree to an executor slot (a Durable Object), hands the executor a FrameBridge and re-derives the outcome from the
// executor's reply. The front's clock alone ends a call; the executor's answers are hostile input. No node: and no
// cloudflare: import, so the core and the Hono path load on any runtime.

import { pin } from "../../gen/integrity.js";
import { aborted, checkCallOptions, checkMaxTicks, failed, frameFailure, isU8 } from "../call.ts";
import { createEmitter, type ExecutorEvent } from "../events.ts";
import { encodeFrame, FRAME_HTTP, FRAME_RUN, FRAME_VALIDATE, heapCapToSend } from "../frame.ts";
import type { Outcome } from "../runner.ts";
import { isAborted, notSignal, onAbort } from "../signal.ts";
import { escapeAndCut, type LogEntry } from "../stubs.ts";
import {
  checkMemoryOption,
  checkRun,
  checkValidate,
  encodeRun,
  encodeValidate,
  MAX_MEMORY,
} from "../wasmFrame.ts";
import {
  type BridgeOptions,
  createFrameBridge,
  type FrameBridge,
  type FrameKind,
} from "./bridge.ts";
import { type BudgetStub, createLedger, type Hold, type Ledger } from "./budget.ts";
import {
  type AdmitReason,
  type CallCause,
  type CallDiagnostic,
  type ChildEnd,
  type ChildTiming,
  type RunRefusal,
  readAdmitReason,
  readChild,
  readEnd,
  readRefusal,
} from "./diagnostics.ts";
import { clockFrozen } from "./probe.ts";
import {
  ANON,
  checkSlots,
  checkTenantKey,
  isId,
  type Level,
  levelFor,
  parseTree,
  type SlotCounts,
  slotName,
  startSlot,
  type Tree,
  tenantNamer,
} from "./slots.ts";
import { WIRE_VERSION } from "./wireVersion.ts";

type Obj = Record<string, unknown>;

/** What the front needs of an admitted session; an RPC stub in production. */
type Session = {
  run(frame: Uint8Array, bridge: object, cpuMs: number, kind: string, opts: object): unknown;
  cancel(token: string): unknown;
  release(): unknown;
  [Symbol.dispose]?(): unknown;
};
type Stub = {
  tryAdmit(arg: object): unknown;
  admit(arg: object): unknown;
  cancelAdmit(ticket: unknown): unknown;
};
/** The namespace bound to the executor class by script_name (a DurableObjectNamespace). */
export type ExecutorNamespace = {
  idFromName(name: string): unknown;
  get(id: unknown): unknown;
};
/** The namespace bound to the BUDGET class (defineBudget's), on the front script. */
export type BudgetNamespace = ExecutorNamespace;

export type WorkerdDriverOptions = {
  executor: ExecutorNamespace;
  /** The RpcTarget base class from cloudflare:workers; the bridge is a private subclass. */
  RpcTarget: new () => object;
  /** Hosted Cloudflare: the platform keeps an escape off the machine and callers' isolates apart. */
  externallyContained?: boolean;
  /** Trusted code only. Exactly one of the two statements is true. */
  uncontained?: boolean;
  /** The day's child-time cap and the namespace that counts it, or false to run without the breaker. */
  budget: { childSecondsPerDay: number; namespace: BudgetNamespace } | false;
  /** Names the executor slots: a string or Uint8Array of at least 32 bytes, one per deployment. Required with
   * externallyContained, so two deployments on one executor never share a slot object. */
  tenantKey?: string | Uint8Array;
  slots?: { identified?: number; anonymous?: number };
  freshIsolatePerCall?: boolean;
  maxTicks?: number;
  wasmMaxMemoryBytes?: number;
  onEvent?: (e: ExecutorEvent) => unknown;
  /**
   * Test runs only: called once per call with its end as fixed words and numbers (the cause, the CPU limit sent, the
   * times, the child's scrubbed end reason and the executor's refusal reason). Off by default, and nothing in it reaches
   * a caller. A production host leaves it unset.
   */
  diagnostics?: (d: CallDiagnostic) => unknown;
};

type CallOpts = {
  deadlineMs: number;
  signal?: AbortSignal;
  imports?: unknown;
  onLog?: (e: LogEntry) => unknown;
  heapBytes?: number;
  correlationId?: string;
  tree?: unknown;
  http?: boolean;
};
type WasmCallOpts = CallOpts & { expectedSha256: string; fuel: number; memoryBytes: number };
type Compiled = {
  artifactSha256: string;
  imports: string[];
  functions: string[];
  artifact: Uint8Array;
};

export type WorkerdDriver = {
  readonly asyncImports: true;
  readonly httpFrames: true;
  readonly heapCap: true;
  readonly fuelClamp: true;
  readonly preempts: boolean;
  readonly preemptsReason: string | undefined;
  validate(
    source: string,
    opts?: { signal?: AbortSignal; correlationId?: string; tree?: unknown },
  ): Promise<Outcome<void>>;
  invoke(source: string, input: Uint8Array, opts: CallOpts): Promise<Outcome<Uint8Array>>;
  readonly wasmVerbs: {
    readonly pin: string;
    readonly maxComponentBytes: number;
    readonly maxMemoryBytes: number;
    compile(
      component: Uint8Array,
      opts: { recompile: boolean; signal?: AbortSignal; correlationId?: string; tree?: unknown },
    ): Promise<Outcome<Compiled>>;
    invoke(
      artifact: Uint8Array,
      input: Uint8Array,
      opts: WasmCallOpts,
    ): Promise<Outcome<Uint8Array>>;
  };
  close(): Promise<void>;
};

// ADR 0026 section 11: closed until the hosted contract job has passed.
const GATE_OPEN: boolean = false;
const GATE_CLOSED = "the hosted contract job has not passed yet (ADR 0026 section 11)";
const CLOCK_ADVANCED =
  "the clock advanced during 5 ms of synchronous work, so nothing here ends a loop (self-hosted workerd or wrangler dev, #319); run untrusted verbs on hosted Cloudflare or the Node process executor";
const WIRE_FIX = "deploy the front and the executor script from one @restact/runner version";

const NEITHER =
  "createWorkerdDriver: set externallyContained: true on Cloudflare's hosted platform. On self-hosted workerd it asserts only that your sandbox keeps an escape off the machine, and never keeps callers in this process apart; untrusted verbs belong on the Node process executor, and trusted code sets uncontained: true.";
const BOTH =
  "createWorkerdDriver: set externallyContained or uncontained, not both: on Cloudflare's hosted platform drop uncontained; for trusted code drop externallyContained.";
const NO_BUDGET =
  "createWorkerdDriver: set budget: { childSecondsPerDay, namespace } to cap a day's child time, or budget: false to run without the breaker.";

const BUDGET_NAME = "restact-budget";
const BUDGET_WIRE_FIX = "deploy the front script whole, from one @restact/runner version";
const BUDGET_SPENT = "the day's child-time budget is spent and nothing ran";
const BUDGET_UNCHECKED = "the child-time budget could not be checked and nothing ran";
// The platform ends a child about 2.4 s after its cpuMs; the charge cap and the reservation leave 3 s for that.
const OVERRUN_MS = 3000;
const MAX_FIGURE_SECONDS = 2_147_483_647;

const MiB = 1024 * 1024;
const VALIDATE_MS = 10_000; // a validate or a compile runs under the driver's own limit
const MAX_TIMER_MS = 2_147_483_647; // setTimeout treats a longer delay as 1 ms; a longer deadline ends here
const MAX_COMPONENT_BYTES = 2 * MiB;
const NOTHING_RAN = "the executor was unavailable and nothing ran";
const ALL_BACKING_OFF = "every slot is backing off after repeated child ends and nothing ran";
const utf8 = new TextEncoder();

// The most child time a call can hold, as a safe integer: a deadline past the timer's range is ended at the range.
const needOf = (deadlineMs: number): number =>
  Math.min(Math.ceil(deadlineMs), MAX_TIMER_MS) + OVERRUN_MS;
const VALIDATE_NEED = VALIDATE_MS + OVERRUN_MS;
// An unavailable the front minted itself, with its own delay.
const failedAfter = (message: string, retryAfterMs: number): Outcome<never> => {
  const o = failed("unavailable", message);
  return { ok: false, error: { ...o.error, retryAfterMs: Math.ceil(retryAfterMs) } };
};
const budgetText = (reason: string): string =>
  reason === "budget-spent" ? BUDGET_SPENT : BUDGET_UNCHECKED;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: object, k: string): unknown => (Object.hasOwn(o, k) ? (o as Obj)[k] : undefined);

// Runs a host-side effect whose failure must touch no call: a throw and a rejection are both dropped.
function quietly(f: () => unknown): void {
  try {
    const r = f();
    if (r && typeof (r as PromiseLike<unknown>).then === "function")
      (r as PromiseLike<unknown>).then(undefined, () => {});
  } catch {
    // dropped
  }
}

const newTicket = (): string =>
  typeof crypto?.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

type Admit =
  | { status: "admitted"; session: Session }
  | { status: "busy" }
  | { status: "backoff" }
  | { status: "unavailable"; message: unknown; wireMismatch: boolean; reason?: AdmitReason }
  | { status: "bad" };

// The executor's answer is read by own data properties only.
function parseAdmit(v: unknown): Admit {
  if (!isObj(v)) return { status: "bad" };
  const status = own(v, "status");
  if (status === "busy") return { status };
  if (status === "unavailable") {
    // Only the reason field names a backoff; the executor's text is untrusted.
    if (own(v, "reason") === "backoff") return { status: "backoff" };
    return {
      status,
      message: own(v, "message"),
      wireMismatch: own(v, "reason") === "wire-mismatch",
      reason: readAdmitReason(own(v, "reason")),
    };
  }
  if (status === "admitted") {
    const session = own(v, "session");
    if ((typeof session === "object" && session !== null) || typeof session === "function")
      return { status, session: session as Session };
  }
  return { status: "bad" };
}

// A session that nobody will use: released and disposed, neither awaited.
function dropSession(s: Session): void {
  quietly(() => s.release());
  quietly(() => s[Symbol.dispose]?.());
}

const GONE = Symbol("gone");

type Root = {
  tenant: string;
  /** Why admission failed, when the front has a more specific text than NOTHING_RAN. */
  why?: string;
  /** Where admission failed, for a test run's record. */
  cause?: CallCause;
  session?: Session;
  sessionP?: Promise<Session | undefined>;
  live: Set<string>;
  n: number;
  ended: boolean;
};

type Req = {
  kind: FrameKind;
  validate?: boolean;
  frame: Uint8Array;
  deadlineAt: number;
  /** Child time to reserve before the frame is sent, in ms. */
  needMs: number;
  imports?: BridgeOptions["imports"];
  onLog?: (e: LogEntry) => unknown;
  signal?: AbortSignal;
  correlationId?: string;
  tree?: Tree;
  /** A validate or a compile with a tree: admitted on this tenant's d-marked slots, never joined to a tree. */
  deploy?: { tenant: string };
  runOpts: Obj;
};

export function createWorkerdDriver(o: WorkerdDriverOptions): WorkerdDriver {
  if (!isObj(o)) throw new TypeError("createWorkerdDriver: options must be an object");
  // Read once: a getter must not change between the check and the use.
  const {
    executor,
    RpcTarget,
    externallyContained,
    uncontained,
    budget,
    freshIsolatePerCall,
    maxTicks,
    wasmMaxMemoryBytes,
    onEvent,
    diagnostics,
    tenantKey,
  } = o;
  for (const [name, v] of [
    ["externallyContained", externallyContained],
    ["uncontained", uncontained],
    ["freshIsolatePerCall", freshIsolatePerCall],
  ] as const)
    if (v !== undefined && typeof v !== "boolean")
      throw new TypeError(`createWorkerdDriver: ${name} must be a boolean`);
  if (externallyContained === true && uncontained === true) throw new TypeError(BOTH);
  if (externallyContained !== true && uncontained !== true) throw new TypeError(NEITHER);
  if (tenantKey === undefined && externallyContained === true)
    throw new TypeError(
      "createWorkerdDriver: externallyContained needs a tenantKey (a string or Uint8Array of at least 32 bytes, one per deployment)",
    );
  const nameOf = tenantKey === undefined ? undefined : tenantNamer(checkTenantKey(tenantKey));
  if (
    typeof executor !== "object" ||
    executor === null ||
    typeof executor.idFromName !== "function" ||
    typeof executor.get !== "function"
  )
    throw new TypeError(
      "createWorkerdDriver: executor must be the namespace bound to the executor class (idFromName and get)",
    );
  if (typeof RpcTarget !== "function")
    throw new TypeError("createWorkerdDriver: RpcTarget must be the class from cloudflare:workers");
  if (budget === undefined) throw new TypeError(NO_BUDGET);
  let budgetNs: BudgetNamespace | undefined;
  let figureMs = 0;
  if (budget !== false) {
    if (!isObj(budget))
      throw new TypeError(
        "createWorkerdDriver: budget must be false or { childSecondsPerDay, namespace }",
      );
    const { childSecondsPerDay, namespace } = budget;
    if (
      typeof childSecondsPerDay !== "number" ||
      !Number.isInteger(childSecondsPerDay) ||
      childSecondsPerDay < 1 ||
      childSecondsPerDay > MAX_FIGURE_SECONDS
    )
      throw new TypeError(
        "createWorkerdDriver: budget.childSecondsPerDay must be a positive integer up to 2147483647",
      );
    if (
      typeof namespace !== "object" ||
      namespace === null ||
      typeof namespace.idFromName !== "function" ||
      typeof namespace.get !== "function"
    )
      throw new TypeError(
        "createWorkerdDriver: budget.namespace must be the namespace bound to the BUDGET class (idFromName and get)",
      );
    budgetNs = namespace;
    figureMs = childSecondsPerDay * 1000;
  }
  const slots: SlotCounts = checkSlots(o.slots);
  checkMaxTicks(maxTicks);
  if (onEvent !== undefined && typeof onEvent !== "function")
    throw new TypeError("createWorkerdDriver: onEvent must be a function");
  if (diagnostics !== undefined && typeof diagnostics !== "function")
    throw new TypeError("createWorkerdDriver: diagnostics must be a function");
  const memoryCeiling = checkMemoryOption(wasmMaxMemoryBytes) ?? MAX_MEMORY;
  const fresh = freshIsolatePerCall === true;
  const ns = executor;

  // Once per isolate. preempts needs a containment statement (checked above), an open gate and a frozen clock.
  const frozen = clockFrozen();
  const preempts = GATE_OPEN && frozen;
  const preemptsReason = preempts ? undefined : frozen ? GATE_CLOSED : CLOCK_ADVANCED;

  const emitter = createEmitter({
    onEvent,
    now: () => performance.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t as number),
  });
  // Built with the driver, but the BUDGET stub only on the first lease: construction touches no namespace.
  const bns = budgetNs;
  const ledger: Ledger | undefined =
    bns === undefined
      ? undefined
      : createLedger({
          figureMs,
          stub: () => bns.get(bns.idFromName(BUDGET_NAME)) as BudgetStub,
          now: () => performance.now(),
          wallNow: () => Date.now(),
          setTimeout: (fn, ms) => setTimeout(fn, ms),
          clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
          emit: (e) =>
            emitter.emit({
              kind: e.kind,
              slot: null,
              correlationId: null,
              classification: e.classification,
              security: false,
            }),
        });
  let closed = false;
  const roots = new Map<string, Root>();

  const startFailed = (
    correlationId: string | undefined,
    classification: string,
    extra: { fix?: string; message?: unknown } = {},
  ) => {
    // The executor's text reaches a subscriber only as untrustedHead.
    const untrustedHead =
      typeof extra.message === "string" ? escapeAndCut(extra.message).line.slice(1, -1) : undefined;
    emitter.emit({
      kind: "start-failed",
      slot: null,
      correlationId: correlationId ?? null,
      classification,
      security: false,
      ...(extra.fix === undefined ? {} : { fix: extra.fix }),
      ...(untrustedHead === undefined ? {} : { untrustedHead }),
    });
  };

  // One record per call, only when a test run asked for it; a throwing sink touches no call.
  const emitDiag = (d: CallDiagnostic): void => {
    if (diagnostics !== undefined) quietly(() => diagnostics(Object.freeze(d)));
  };

  // A refusal by the breaker: the operator event, and the text the caller gets. The budget object's own text is never read.
  const budgetRefused = (reason: string, correlationId: string | undefined): string => {
    if (reason === "budget-spent" || reason === "budget-unreachable")
      startFailed(correlationId, reason);
    else if (reason === "budget-wire-mismatch")
      startFailed(correlationId, reason, { fix: BUDGET_WIRE_FIX });
    return budgetText(reason);
  };

  // The synchronous check every call makes before its frame is encoded: when this isolate already knows the budget
  // cannot cover the call, nothing is copied and no executor is asked.
  function budgetEntry(
    needMs: number,
    correlationId: unknown,
    kind: FrameKind,
    deploy: boolean,
  ): Promise<Outcome<never>> | undefined {
    const r = ledger?.check(needMs);
    if (r === undefined) return undefined;
    emitDiag({
      kind,
      deploy,
      correlationId: typeof correlationId === "string" ? correlationId : null,
      code: "unavailable",
      cause: r.reason as CallCause,
      cpuMs: null,
      admitMs: null,
      holdMs: null,
      runMs: null,
      totalMs: 0,
      child: null,
      end: null,
      refusal: null,
    });
    const text = budgetRefused(r.reason, correlationId as string | undefined);
    return Promise.resolve(failedAfter(text, r.retryAfterMs));
  }

  // Resolves GONE when `gone` does first. A session granted after that is released here, so a settled call never
  // leaves the slot held.
  const raceGone = (p: unknown, gone: Promise<void>): Promise<unknown> =>
    new Promise((resolve, reject) => {
      let won = false;
      void gone.then(() => {
        if (won) return;
        won = true;
        resolve(GONE);
      });
      Promise.resolve(p).then(
        (v) => {
          if (won) {
            const a = parseAdmit(v);
            if (a.status === "admitted") dropSession(a.session);
            return;
          }
          won = true;
          resolve(v);
        },
        (e) => {
          if (won) return;
          won = true;
          reject(e);
        },
      );
    });

  // Admission of one tree: a try on each slot in turn from a random start, then one queued admit at the first slot that answered busy.
  // Returns undefined when the call settled meanwhile or the executor could not take it (the event is emitted here).
  async function admitRoot(
    tenant: string,
    level: Level,
    deploy: boolean,
    correlationId: string | undefined,
    gone: Promise<void>,
    isGone: () => boolean,
    fail: (cause: CallCause, text?: string) => void,
  ): Promise<Session | undefined> {
    const count = tenant === ANON ? slots.anonymous : slots.identified;
    const start = startSlot(count);
    const stubs = new Map<string, Stub>();
    const stubOf = (name: string): Stub => {
      let s = stubs.get(name);
      if (!s) {
        s = ns.get(ns.idFromName(name)) as Stub;
        stubs.set(name, s);
      }
      return s;
    };
    const backedOff = (): undefined => {
      startFailed(correlationId, "kill-rate");
      return undefined;
    };
    // An answer that is not a grant: nothing ran, so the caller may retry.
    const refused = (a: Admit): undefined => {
      if (a.status === "unavailable") {
        // The executor's text is untrusted, so only its reason field classifies a mismatch; the fix text is the front's.
        const wire = a.wireMismatch;
        startFailed(correlationId, wire ? "wire-mismatch" : "executor-unavailable", {
          message: a.message,
          ...(wire ? { fix: `${WIRE_FIX}.` } : {}),
        });
        fail(
          wire
            ? "admit-wire-mismatch"
            : a.reason === "queue-full"
              ? "admit-queue-full"
              : a.reason === "aborted"
                ? "admit-aborted"
                : "admit-unavailable",
        );
      } else {
        startFailed(correlationId, "bad-admit-answer");
        fail("admit-bad-answer");
      }
      return undefined;
    };
    try {
      const label = nameOf === undefined ? tenant : await nameOf(tenant);
      // The queued admit goes to the first slot, in try order, that answered busy.
      let waitAt: number | undefined;
      for (let k = 0; k < count; k++) {
        if (isGone()) return undefined;
        const name = slotName(label, level, (start + k) % count, deploy);
        const r = await raceGone(
          stubOf(name).tryAdmit({ slot: name, level, wire: WIRE_VERSION }),
          gone,
        );
        if (r === GONE) return undefined;
        const a = parseAdmit(r);
        if (a.status === "admitted") return a.session;
        if (a.status === "backoff") {
          backedOff();
          continue;
        }
        if (a.status !== "busy") return refused(a);
        waitAt ??= (start + k) % count;
      }
      if (isGone()) return undefined;
      if (waitAt === undefined) {
        fail("all-backing-off", ALL_BACKING_OFF);
        return undefined;
      }
      const name = slotName(label, level, waitAt, deploy);
      const stub = stubOf(name);
      const ticket = newTicket();
      const r = await raceGone(stub.admit({ ticket, slot: name, level, wire: WIRE_VERSION }), gone);
      if (r === GONE) {
        quietly(() => stub.cancelAdmit(ticket));
        return undefined;
      }
      const a = parseAdmit(r);
      if (a.status === "backoff") {
        fail("queued-backoff", ALL_BACKING_OFF);
        return backedOff();
      }
      return a.status === "admitted" ? a.session : refused(a);
    } catch {
      // A throw or a rejection says nothing about whether the executor ran anything: it never got a frame.
      if (!isGone()) {
        startFailed(correlationId, "executor-rpc-failed");
        fail("admit-rpc-failed");
      }
      return undefined;
    }
  }

  // What the executor said about a run, read as hostile input: only fixed vocabularies and bounded numbers are kept.
  function readRun(
    res: unknown,
    seen: { cause?: CallCause; child?: ChildTiming; end?: ChildEnd; refusal?: RunRefusal },
  ): void {
    if (!isObj(res)) return;
    seen.child = readChild(own(res, "child"));
    if (own(res, "kind") !== "error") {
      seen.cause = "answered";
      return;
    }
    if (own(res, "code") === "unavailable") {
      seen.cause = "executor-refused";
      seen.refusal = readRefusal(own(res, "reason"));
      return;
    }
    seen.cause = "child-ended";
    seen.end = readEnd(own(res, "end"));
  }

  // One frame of one tree. Never rejects: every path ends in the bridge's outcome.
  function start(req: Req): Promise<Outcome<unknown>> {
    const { tree } = req;
    const tenant = req.deploy?.tenant ?? tree?.tenant ?? ANON;
    let root = tree === undefined ? undefined : roots.get(tree.token);
    // A late frame of an ended tree must not start a new one: the core marks a frame nested only when an uploaded frame
    // of its driver tree sits above it, and no token opens two trees, so nested with no live root means the tree ended.
    // A root never takes a live token.
    if (tree?.nested === true && root === undefined)
      return Promise.resolve(failed("unavailable", NOTHING_RAN));
    if (tree?.nested !== true && root !== undefined)
      return Promise.resolve(failed("host-error", "tree.token names a live tree"));
    if (root !== undefined && root.tenant !== tenant)
      return Promise.resolve(failed("host-error", "tree.tenant differs from the tree's root"));
    const owner = root === undefined;
    const r: Root = root ?? { tenant, live: new Set(), n: 0, ended: false };
    root = r;
    if (owner && tree !== undefined) roots.set(tree.token, r);
    const token = `f${++r.n}`;
    const t0 = performance.now();
    const since = (): number => Math.round(performance.now() - t0);
    // What a test run's record learns on the way; read at the call's end.
    const seen: {
      cause?: CallCause;
      cpuMs?: number;
      admitMs?: number;
      holdMs?: number;
      runMs?: number;
      child?: ChildTiming;
      end?: ChildEnd;
      refusal?: RunRefusal;
    } = {};

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unlisten: () => void = () => {};
    let resolveGone!: () => void;
    const gone = new Promise<void>((res) => {
      resolveGone = res;
    });
    // Reserved before admission, so a lease runs beside it; the frame is sent only once the time is held.
    const hold: Hold | undefined = ledger?.reserve(req.needMs, gone);
    let dispatched = false;
    const cancelFrame = (t: string) => {
      const s = r.session;
      if (s && r.live.delete(t)) quietly(() => s.cancel(t));
    };
    // The root's settle ends the tree: each live frame is cancelled, then the session is released and disposed. The
    // executor maps dispose to release too, the backstop when this request ends first.
    const endRoot = () => {
      r.ended = true;
      if (tree !== undefined && roots.get(tree.token) === r) roots.delete(tree.token);
      const s = r.session;
      if (!s) return;
      for (const t of [...r.live]) cancelFrame(t);
      dropSession(s);
    };

    const bridge: FrameBridge = createFrameBridge({
      RpcTarget,
      kind: req.kind,
      validate: req.validate,
      imports: req.imports,
      onLog: req.onLog,
      deadlineAt: req.deadlineAt,
      now: () => performance.now(),
      emit: (e) => emitter.emit(e),
      correlationId: req.correlationId,
      onSettle: () => {
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        unlisten();
        resolveGone();
        // A frame never sent returns its hold whole. A sent one whose run has not answered is charged R: the front
        // cannot tell when the child ends, so the hold is never left outstanding.
        if (dispatched) hold?.settle("rejected");
        else hold?.release();
        cancelFrame(token);
        if (owner) endRoot();
      },
    });
    timer = setTimeout(
      () => bridge.expire(),
      Math.min(Math.max(0, req.deadlineAt - performance.now()), MAX_TIMER_MS),
    );
    unlisten = onAbort(req.signal, () => bridge.expire());
    if (diagnostics !== undefined)
      void bridge.outcome.then((o) =>
        emitDiag({
          kind: req.kind,
          deploy: req.validate === true || req.deploy !== undefined,
          correlationId: req.correlationId ?? null,
          code: o.ok ? "ok" : o.error.code,
          cause: seen.cause ?? (o.ok ? "answered" : "front-ended"),
          cpuMs: seen.cpuMs ?? null,
          admitMs: seen.admitMs ?? null,
          holdMs: seen.holdMs ?? null,
          runMs: seen.runMs ?? null,
          totalMs: since(),
          child: seen.child ?? null,
          end: seen.end ?? null,
          refusal: seen.refusal ?? null,
        }),
      );
    // A refused hold ends the call at once, without waiting for admission; the session is dropped when it arrives.
    void hold?.ready.then((h) => {
      if (h.ok || h.reason === "gone" || settled) return;
      const text = budgetRefused(h.reason, req.correlationId);
      seen.cause =
        h.reason === "budget-spent" || h.reason === "budget-wire-mismatch"
          ? h.reason
          : "budget-unreachable";
      return bridge.refuse(
        text,
        h.retryAfterMs === undefined ? undefined : Math.ceil(h.retryAfterMs),
      );
    });
    // The signal may have aborted between the entry check and the listener.
    if (isAborted(req.signal)) bridge.expire();

    void (async () => {
      let session: Session | undefined;
      try {
        if (owner) {
          r.sessionP = admitRoot(
            tenant,
            levelFor(tenant, fresh, frozen, req.deploy !== undefined),
            req.deploy !== undefined,
            req.correlationId,
            gone,
            () => settled,
            (cause, text) => {
              r.cause = cause;
              if (text !== undefined) r.why = text;
            },
          );
        }
        session = await r.sessionP;
        seen.admitMs = since();
        if (session === undefined) {
          seen.cause ??= r.cause;
          // The front's own text goes through refuse(): finish() takes the executor's word and drops its text.
          if (r.why !== undefined) await bridge.refuse(r.why);
          else await bridge.finish({ kind: "error", code: "unavailable", message: NOTHING_RAN });
          return;
        }
        if (owner) {
          if (r.ended) {
            // The call settled while the grant was in flight.
            dropSession(session);
            return;
          }
          r.session = session;
        }
        if (settled) return;
        if (r.ended) {
          // The root ended while this child waited for admission; nothing was sent.
          await bridge.finish({ kind: "error", code: "unavailable", message: NOTHING_RAN });
          return;
        }
        if (hold) {
          const h = await hold.ready;
          seen.holdMs = since() - (seen.admitMs ?? 0);
          // A refusal or the call's end settled the frame already.
          if (!h.ok || settled) return;
          if (r.ended) {
            await bridge.finish({ kind: "error", code: "unavailable", message: NOTHING_RAN });
            return;
          }
        }
        const s = session;
        // The limit is rounded up and never below the time left, so cpuMs cannot end a call before its deadline.
        const cpuMs = Math.min(
          MAX_TIMER_MS,
          Math.max(1, Math.ceil(req.deadlineAt - performance.now())),
        );
        hold?.shrink(cpuMs + OVERRUN_MS);
        bridge.markSent();
        dispatched = true;
        seen.cpuMs = cpuMs;
        const sentAt = performance.now();
        r.live.add(token);
        const ended = () => r.live.delete(token);
        let sent: Promise<unknown>;
        try {
          sent = Promise.resolve(
            s.run(req.frame, bridge.target, cpuMs, req.kind, {
              ...req.runOpts,
              token,
              ...(diagnostics === undefined ? {} : { diagnose: true }),
            }),
          );
        } catch (e) {
          sent = Promise.reject(e);
        }
        await sent.then(
          (res) => {
            ended();
            hold?.settle("answered");
            seen.runMs = Math.round(performance.now() - sentAt);
            if (diagnostics !== undefined) readRun(res, seen);
            return bridge.finish(res);
          },
          () => {
            ended();
            hold?.settle("rejected");
            seen.runMs = Math.round(performance.now() - sentAt);
            seen.cause = "run-rejected";
            // The frame may have run, so a rejected run is a host failure, never "nothing ran".
            return bridge.finish({ kind: "error", code: "host-error", message: "" });
          },
        );
      } catch {
        quietly(() => bridge.finish({ kind: "error", code: "host-error", message: "" }));
      }
    })();

    return bridge.outcome;
  }

  // The core passes a tree on every call, so a missing one is a host that bypassed it; a composed frame admitted as a
  // new root could deadlock past the slot count or put an identified caller in the anonymous bucket.
  const TREE_REQUIRED = "tree is required: pass { token, tenant?, nested? }";
  const bad = (m: string) => Promise.resolve(failed("host-error", m));
  const gone_ = () => Promise.resolve(failed("unavailable", "the driver is closed"));

  // The checks every call makes before it spends a slot. undefined means go on.
  function common(signal: unknown, correlationId: unknown): Promise<Outcome<never>> | undefined {
    if (notSignal(signal)) return bad("signal must be an AbortSignal");
    if (correlationId !== undefined && !isId(correlationId))
      return bad("correlationId must be 1 to 128 printable ASCII characters");
    if (isAborted(signal as AbortSignal | undefined)) return Promise.resolve(aborted());
    return undefined;
  }

  async function run(f: () => Promise<Outcome<unknown>>): Promise<Outcome<never>> {
    try {
      return (await f()) as Outcome<never>;
    } catch {
      return failed("host-error", "the host failed during the call");
    }
  }

  function callJs(source: string, input: Uint8Array, opts: CallOpts) {
    return run(async () => {
      if (closed) return gone_();
      if (!isObj(opts)) return bad("invoke needs an options object");
      const { deadlineMs, onLog, signal, imports, heapBytes, correlationId, http } = opts;
      const treeIn = opts.tree;
      const badOpts = checkCallOptions(input, deadlineMs, onLog, signal);
      if (badOpts) return badOpts;
      const tree = parseTree(treeIn);
      if (tree === null) return bad("tree must be { token, tenant?, nested? }");
      if (tree === undefined) return bad(TREE_REQUIRED);
      const early = common(signal, correlationId);
      if (early) return early;
      const need = needOf(deadlineMs);
      const refused = budgetEntry(need, correlationId, "js", false);
      if (refused) return refused;
      let frame: Uint8Array;
      try {
        if (typeof source !== "string") return bad("the source must be a string");
        heapCapToSend(heapBytes); // a bad heapBytes is refused here; the child frames the cap from opts
        frame = encodeFrame(http === true ? FRAME_HTTP : FRAME_RUN, utf8.encode(source), input);
      } catch (e) {
        return frameFailure(e);
      }
      return start({
        kind: "js",
        frame,
        deadlineAt: performance.now() + deadlineMs,
        needMs: need,
        imports: isObj(imports) ? (imports as Req["imports"]) : undefined,
        onLog,
        signal,
        correlationId,
        tree,
        runOpts: { maxTicks, heapBytes, log: onLog !== undefined },
      });
    });
  }

  // A deploy with a tree is admitted in that tenant's d-marked slots (the token is not used). With no tree it shares
  // the anonymous bucket's invoke slots, as a call with no tree option always has.
  const deployOf = (tree: Tree | undefined): { tenant: string } | undefined =>
    tree === undefined ? undefined : { tenant: tree.tenant ?? ANON };

  function validate(
    source: string,
    opts?: { signal?: AbortSignal; correlationId?: string; tree?: unknown },
  ) {
    return run(async () => {
      if (closed) return gone_();
      const {
        signal,
        correlationId,
        tree: treeIn,
      } = isObj(opts)
        ? opts
        : ({} as { signal?: undefined; correlationId?: undefined; tree?: undefined });
      const tree = parseTree(treeIn);
      if (tree === null) return bad("tree must be { token, tenant?, nested? }");
      const early = common(signal, correlationId);
      if (early) return early;
      const refused = budgetEntry(VALIDATE_NEED, correlationId, "js", true);
      if (refused) return refused;
      let frame: Uint8Array;
      try {
        if (typeof source !== "string") return bad("the source must be a string");
        frame = encodeFrame(FRAME_VALIDATE, utf8.encode(source));
      } catch (e) {
        return frameFailure(e);
      }
      return start({
        kind: "js",
        validate: true,
        deploy: deployOf(tree),
        frame,
        deadlineAt: performance.now() + VALIDATE_MS,
        needMs: VALIDATE_NEED,
        signal,
        correlationId,
        runOpts: { maxTicks, log: false },
      });
    });
  }

  const wasmVerbs: WorkerdDriver["wasmVerbs"] = {
    pin,
    maxComponentBytes: MAX_COMPONENT_BYTES,
    maxMemoryBytes: memoryCeiling,
    invoke(artifact, input, opts) {
      return run(async () => {
        if (closed) return gone_();
        if (!isObj(opts)) return bad("invoke needs an options object");
        const {
          deadlineMs,
          onLog,
          signal,
          imports,
          correlationId,
          http,
          expectedSha256,
          fuel,
          memoryBytes,
        } = opts;
        const treeIn = opts.tree;
        const badOpts = checkCallOptions(input, deadlineMs, onLog, signal);
        if (badOpts) return badOpts;
        const tree = parseTree(treeIn);
        if (tree === null) return bad("tree must be { token, tenant?, nested? }");
        if (tree === undefined) return bad(TREE_REQUIRED);
        const early = common(signal, correlationId);
        if (early) return early;
        if (!isU8(artifact)) return bad("the artifact must be a Uint8Array");
        const need = needOf(deadlineMs);
        const refused = budgetEntry(need, correlationId, "wr", false);
        if (refused) return refused;
        let frame: Uint8Array;
        try {
          // An out-of-range ask stays out of range so encodeRun still refuses it; only a valid one is clamped.
          const memory =
            Number.isInteger(memoryBytes) && memoryBytes <= MAX_MEMORY
              ? Math.min(memoryBytes, memoryCeiling)
              : memoryBytes;
          checkRun({ hash: expectedSha256, fuel, memory, input });
          frame = encodeRun({
            hash: expectedSha256,
            fuel,
            memory,
            artifact,
            input,
            http: http === true,
          });
        } catch (e) {
          return frameFailure(e);
        }
        return start({
          kind: "wr",
          frame,
          deadlineAt: performance.now() + deadlineMs,
          needMs: need,
          imports: isObj(imports) ? (imports as Req["imports"]) : undefined,
          onLog,
          signal,
          correlationId,
          tree,
          runOpts: { log: onLog !== undefined },
        });
      }) as Promise<Outcome<Uint8Array>>;
    },
    compile(component, opts) {
      return run(async () => {
        if (closed) return gone_();
        if (!isObj(opts)) return bad("compile needs an options object");
        const { signal, correlationId, recompile, tree: treeIn } = opts;
        const tree = parseTree(treeIn);
        if (tree === null) return bad("tree must be { token, tenant?, nested? }");
        const early = common(signal, correlationId);
        if (early) return early;
        const refused = budgetEntry(VALIDATE_NEED, correlationId, "cc", true);
        if (refused) return refused;
        let frame: Uint8Array;
        try {
          if (!isU8(component)) return bad("the component must be a Uint8Array");
          checkValidate(component, MAX_COMPONENT_BYTES);
          frame = encodeValidate(component, MAX_COMPONENT_BYTES);
        } catch (e) {
          return frameFailure(e);
        }
        return start({
          kind: "cc",
          deploy: deployOf(tree),
          frame,
          deadlineAt: performance.now() + VALIDATE_MS,
          needMs: VALIDATE_NEED,
          signal,
          correlationId,
          runOpts: { recompile: recompile === true },
        });
      }) as Promise<Outcome<Compiled>>;
    },
  };

  return {
    asyncImports: true,
    httpFrames: true,
    heapCap: true,
    fuelClamp: true,
    preempts,
    preemptsReason,
    validate: validate as WorkerdDriver["validate"],
    invoke: callJs as WorkerdDriver["invoke"],
    wasmVerbs,
    // Calls in flight settle; later ones are refused. Nothing here holds a timer or a session of its own.
    async close() {
      closed = true;
      emitter.close();
    },
  };
}

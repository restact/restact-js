// createWorkerdDriver: the front half of ADR 0026. It runs in the caller's Worker, frames each call, admits the call's
// tree to an executor slot (a Durable Object), hands the executor a FrameBridge and re-derives the outcome from the
// executor's reply. The front's clock alone ends a call; the executor's answers are hostile input. No node: and no
// cloudflare: import, so the core and the Hono path load on any runtime.

import { pin } from "../../gen/integrity.js";
import { aborted, checkCallOptions, checkMaxTicks, failed, frameFailure, isU8 } from "../call.ts";
import type { CallOpts, Compiled, DriverCalls, ValidateOpts, WasmCalls } from "../driverCalls.ts";
import { createEmitter, type ExecutorEvent } from "../events.ts";
import { encodeFrame, FRAME_HTTP, FRAME_RUN, FRAME_VALIDATE, heapCapToSend } from "../frame.ts";
import { isObj, readOwnDirect } from "../own.ts";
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
import { BUDGET_OBJECT_NAME } from "./budget-name.ts";
import {
  type AdmitReason,
  budgetCause,
  type CallCause,
  type CallDiagnostic,
  type ChildEnd,
  type ChildTiming,
  classifyRejection,
  type RunRefusal,
  type RunRejection,
  readAdmitReason,
  readChild,
  readEnd,
  readRefusal,
} from "./diagnostics.ts";
import { clockFrozen } from "./probe.ts";
import { quotaCache, reserveBoth } from "./quota.ts";
import {
  ANON,
  checkSlots,
  checkTenantKey,
  isId,
  type Level,
  levelFor,
  parseTree,
  readOptions,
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
  /** waitUntil from cloudflare:workers. It holds a build that several requests share, with the writes that store it, for
   * at most 30 s, and each budget lease or refund for up to 5 s. It never holds a verb invocation. */
  waitUntil: (promise: Promise<unknown>) => void;
  /** Hosted Cloudflare: the platform keeps an escape off the machine and callers' isolates apart. */
  externallyContained?: boolean;
  /** No containment is claimed: for trusted code and development. Exactly one of the two statements is true. */
  uncontained?: boolean;
  /** The day's child-time cap and the namespace that counts it, or false to run without the breaker. */
  budget:
    | {
        /** Whole child-seconds per UTC day across all tenants. */
        childSecondsPerDay: number;
        /** Optional additional cap for each identified tenant separately. */
        childSecondsPerTenantPerDay?: number;
        /** Optional additional cap shared by all anonymous callers. */
        anonymousChildSecondsPerDay?: number;
        namespace: BudgetNamespace;
      }
    | false;
  /** Names the executor slots: a string or Uint8Array of at least 32 bytes, one per deployment. Required with
   * externallyContained, so two deployments on one executor never share a slot object. */
  tenantKey?: string | Uint8Array;
  slots?: { identified?: number; anonymous?: number };
  freshIsolatePerCall?: boolean;
  maxTicks?: number;
  wasmMaxMemoryBytes?: number;
  onEvent?: (e: ExecutorEvent) => unknown;
  /**
   * Test runs only: called once for each call that opens a frame or that the budget refuses first, with its end as fixed
   * words and numbers (the cause, the CPU limit sent, the times, the child's scrubbed end reason, the scrubbed reason the
   * run call to the executor rejected and the executor's refusal reason). Off by default, and nothing in it reaches a
   * caller. A production host leaves it unset.
   *
   * @experimental The record's shape may change in any release.
   */
  diagnostics?: (d: CallDiagnostic) => unknown;
};

export type WorkerdDriver = DriverCalls & {
  readonly asyncImports: true;
  readonly httpFrames: true;
  readonly heapCap: true;
  readonly fuelClamp: true;
  readonly preempts: boolean;
  readonly preemptsReason: string | undefined;
  readonly wasmVerbs: WasmCalls & {
    readonly pin: string;
    readonly maxComponentBytes: number;
    readonly maxMemoryBytes: number;
    hold(build: Promise<unknown>): void;
  };
  close(): Promise<void>;
};

const CLOCK_ADVANCED =
  "the clock advanced during 5 ms of synchronous work, so nothing here ends a loop (self-hosted workerd or wrangler dev); for untrusted verbs use createExternalDriver from @restact/runner/workerd/external, or run this driver on hosted Cloudflare";
const WIRE_FIX = "deploy the front and the executor script from one @restact/runner version";

const NEITHER =
  "createWorkerdDriver: set externallyContained: true on Cloudflare's hosted platform. On self-hosted workerd it asserts only that your sandbox keeps an escape off the machine, and never keeps callers in this process apart; untrusted verbs there belong on createExternalDriver from @restact/runner/workerd/external, and trusted code sets uncontained: true.";
const BOTH =
  "createWorkerdDriver: set externallyContained or uncontained, not both: on Cloudflare's hosted platform drop uncontained; for trusted code drop externallyContained.";
const NO_BUDGET =
  "createWorkerdDriver: set budget: { childSecondsPerDay, namespace } to cap a day's child time, or budget: false to run without the breaker.";

const BUDGET_WIRE_FIX = "deploy the front script whole, from one @restact/runner version";
const QUOTA_SPENT = "the caller's daily child-time quota cannot cover this call and nothing ran";
const BUDGET_SPENT = "the day's child-time budget is spent and nothing ran";
const BUDGET_UNCHECKED = "the child-time budget could not be checked and nothing ran";
// The platform ends a child about 2.4 s after its cpuMs; the charge cap and the reservation leave 3 s for that.
const OVERRUN_MS = 3000;
const MAX_FIGURE_SECONDS = 2_147_483_647;

function figure(name: string, seconds: number): number {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_FIGURE_SECONDS)
    throw new TypeError(
      `createWorkerdDriver: budget.${name} must be a positive integer up to 2147483647`,
    );
  return seconds * 1000;
}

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
const budgetCode = (reason: string) => (reason === "quota-spent" ? "quota" : "unavailable");
const failedAfter = (reason: string, message: string, retryAfterMs: number): Outcome<never> => {
  const o = failed(budgetCode(reason), message);
  return { ok: false, error: { ...o.error, retryAfterMs: Math.ceil(retryAfterMs) } };
};
const budgetText = (reason: string): string =>
  reason === "quota-spent"
    ? QUOTA_SPENT
    : reason === "budget-spent"
      ? BUDGET_SPENT
      : BUDGET_UNCHECKED;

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
  | {
      status: "unavailable";
      message: unknown;
      wireMismatch: boolean;
      reason: AdmitReason | undefined;
    }
  | { status: "bad" };

// The executor's answer is read by direct access to own properties only.
function parseAdmit(v: unknown): Admit {
  if (!isObj(v)) return { status: "bad" };
  const status = readOwnDirect(v, "status");
  if (status === "busy") return { status };
  if (status === "unavailable") {
    // Only the reason field names a backoff; the executor's text is untrusted.
    if (readOwnDirect(v, "reason") === "backoff") return { status: "backoff" };
    return {
      status,
      message: readOwnDirect(v, "message"),
      wireMismatch: readOwnDirect(v, "reason") === "wire-mismatch",
      reason: readAdmitReason(readOwnDirect(v, "reason")),
    };
  }
  if (status === "admitted") {
    const session = readOwnDirect(v, "session");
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

const msSince = (t: number): number => Math.round(performance.now() - t);

/** One started, unsettled frame of a tree, in start order. */
// As in Req, no field of a Frame or a Root is optional.
type Frame = {
  /** Compose imports of this frame still running. */
  composes: number;
  /** Ends the frame because a frame that started before it has ended. */
  stop(): void;
  idle: (() => void) | undefined;
};

type Root = {
  tenant: string;
  /** Why admission failed, when the front has a more specific text than NOTHING_RAN. */
  why: string | undefined;
  /** Where admission failed, for a test run's record. */
  cause: CallCause | undefined;
  session: Session | undefined;
  sessionP: Promise<Session | undefined> | undefined;
  live: Set<string>;
  n: number;
  ended: boolean;
  /** Unsettled frames in start order: a frame's end ends every later one, which can only be its descendants. */
  frames: Frame[];
  /** Compose imports still running that belong to frames already settled. */
  orphans: number;
};

// Nothing here is optional: every start sets each field itself, so none is read from Object.prototype.
type Req = {
  kind: FrameKind;
  validate: boolean;
  frame: Uint8Array;
  deadlineAt: number;
  /** Child time to reserve before the frame is sent, in ms. */
  needMs: number;
  imports: BridgeOptions["imports"];
  onLog: ((e: LogEntry) => unknown) | undefined;
  signal: AbortSignal | undefined;
  correlationId: string | undefined;
  tree: Tree | undefined;
  /** A validate or a compile with a tree: admitted on this tenant's d-marked slots, never joined to a tree. */
  deploy: { tenant: string } | undefined;
  runOpts: Obj;
};

/** What a test run's record learns while its call runs, made only when a sink asked. As in Req, no field is optional. */
type Seen = {
  /** The clock at the call's start. */
  readonly t0: number;
  cause: CallCause | undefined;
  cpuMs: number | undefined;
  admitMs: number | undefined;
  holdMs: number | undefined;
  runMs: number | undefined;
  child: ChildTiming | undefined;
  end: ChildEnd | undefined;
  rejection: RunRejection | undefined;
  refusal: RunRefusal | undefined;
};

export function createWorkerdDriver(o: WorkerdDriverOptions): WorkerdDriver {
  if (!isObj(o)) throw new TypeError("createWorkerdDriver: options must be an object");
  // Read once: a getter must not change between the check and the use.
  const {
    executor,
    RpcTarget,
    waitUntil,
    externallyContained,
    uncontained,
    budget,
    freshIsolatePerCall,
    maxTicks,
    wasmMaxMemoryBytes,
    onEvent,
    diagnostics,
    tenantKey,
    slots: slotsIn,
  } = readOptions(
    o,
    "executor",
    "RpcTarget",
    "waitUntil",
    "externallyContained",
    "uncontained",
    "budget",
    "freshIsolatePerCall",
    "maxTicks",
    "wasmMaxMemoryBytes",
    "onEvent",
    "diagnostics",
    "tenantKey",
    "slots",
  );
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
  if (typeof waitUntil !== "function")
    throw new TypeError(
      "createWorkerdDriver: waitUntil must be the function from cloudflare:workers",
    );
  if (budget === undefined) throw new TypeError(NO_BUDGET);
  let budgetNs: BudgetNamespace | undefined;
  let figureMs = 0;
  let tenantMs: number | undefined;
  let anonymousMs: number | undefined;
  if (budget !== false) {
    if (!isObj(budget))
      throw new TypeError(
        "createWorkerdDriver: budget must be false or { childSecondsPerDay, namespace }",
      );
    const {
      childSecondsPerDay,
      childSecondsPerTenantPerDay,
      anonymousChildSecondsPerDay,
      namespace,
    } = readOptions(
      budget,
      "childSecondsPerDay",
      "childSecondsPerTenantPerDay",
      "anonymousChildSecondsPerDay",
      "namespace",
    );
    figureMs = figure("childSecondsPerDay", childSecondsPerDay);
    if (childSecondsPerTenantPerDay !== undefined)
      tenantMs = figure("childSecondsPerTenantPerDay", childSecondsPerTenantPerDay);
    if (anonymousChildSecondsPerDay !== undefined)
      anonymousMs = figure("anonymousChildSecondsPerDay", anonymousChildSecondsPerDay);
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
  }
  const slots: SlotCounts = checkSlots(slotsIn);
  checkMaxTicks(maxTicks);
  if (onEvent !== undefined && typeof onEvent !== "function")
    throw new TypeError("createWorkerdDriver: onEvent must be a function");
  if (diagnostics !== undefined && typeof diagnostics !== "function")
    throw new TypeError("createWorkerdDriver: diagnostics must be a function");
  const memoryCeiling = checkMemoryOption(wasmMaxMemoryBytes) ?? MAX_MEMORY;
  const fresh = freshIsolatePerCall === true;
  const ns = executor;

  // Once per isolate. preempts needs a containment statement (checked above) and a frozen clock (ADR 0026 section 11).
  const frozen = clockFrozen();
  // An unbound ctx.waitUntil is a function but throws when called. After the clock probe, which refuses module scope.
  try {
    waitUntil(Promise.resolve());
  } catch {
    throw new TypeError(
      "createWorkerdDriver: waitUntil threw. Pass the waitUntil export from cloudflare:workers.",
    );
  }
  const preempts = frozen;
  const preemptsReason = frozen ? undefined : CLOCK_ADVANCED;

  const emitter = createEmitter({
    onEvent,
    now: () => performance.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t as number),
  });
  // Billing state spans requests, but a Durable Object stub can only perform I/O for the request
  // that obtained it. Cache the name and acquire a fresh stub for each lease and give.
  const now = () => performance.now();
  const makeLedger = (ns: BudgetNamespace, limit: number, tenant?: string): Ledger => {
    const stub = (name: string) => ns.get(ns.idFromName(name)) as BudgetStub;
    const objectName = async () => {
      if (tenant === undefined) return BUDGET_OBJECT_NAME;
      // One counter across levels, slots, deploys and invokes. A failed name lookup is a failed lease.
      const label = tenant === ANON || nameOf === undefined ? tenant : await nameOf(tenant);
      return `${BUDGET_OBJECT_NAME}:${label}`;
    };
    return createLedger({
      figureMs: limit,
      quota: tenant !== undefined,
      waitUntil,
      stub: () => {
        const name = objectName();
        return {
          lease: async (req) => stub(await name).lease(req),
          give: async (req) => stub(await name).give(req),
        };
      },
      now,
      wallNow: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      // Per-tenant transitions could log once per caller. The coalesced start-failed event
      // reports quota refusals. Only deployment-wide backoff changes warrant separate events.
      emit: (e) => {
        if (tenant !== undefined) return;
        emitter.emit({
          kind: e.kind,
          slot: null,
          correlationId: null,
          classification: e.classification,
          security: false,
        });
      },
    });
  };
  const bns = budgetNs;
  const ledger = bns && makeLedger(bns, figureMs);
  const anonymous =
    bns && anonymousMs !== undefined ? makeLedger(bns, anonymousMs, ANON) : undefined;
  const identified =
    bns && tenantMs !== undefined
      ? quotaCache((tenant) => makeLedger(bns, tenantMs, tenant))
      : undefined;
  let closed = false;
  const roots = new Map<string, Root>();

  const startFailed = (
    correlationId: string | undefined,
    classification: string,
    fix?: string,
    message?: unknown,
  ) => {
    // The executor's text reaches a subscriber only as untrustedHead.
    const untrustedHead =
      typeof message === "string" ? escapeAndCut(message).line.slice(1, -1) : undefined;
    emitter.emit({
      kind: "start-failed",
      slot: null,
      correlationId: correlationId ?? null,
      classification,
      security: false,
      ...(fix === undefined ? {} : { fix }),
      ...(untrustedHead === undefined ? {} : { untrustedHead }),
    });
  };

  // At most one record per call, only when a test run asked for it; a throwing sink touches no call. Undefined without a
  // sink, so `emitDiag?.({ ... })` builds no record then.
  const emitDiag =
    diagnostics === undefined
      ? undefined
      : (d: CallDiagnostic): void => quietly(() => diagnostics(Object.freeze(d)));

  // A refusal by the breaker: the operator event, and the text the caller gets. The budget object's own text is never read.
  const budgetRefused = (reason: string, correlationId: string | undefined): string => {
    if (reason === "quota-spent" || reason === "budget-spent" || reason === "budget-unreachable")
      startFailed(correlationId, reason);
    else if (reason === "budget-wire-mismatch") startFailed(correlationId, reason, BUDGET_WIRE_FIX);
    return budgetText(reason);
  };

  // The synchronous check every call makes before its frame is encoded: when this isolate already knows the budget
  // cannot cover the call, nothing is copied and no executor is asked.
  function budgetEntry(
    tree: Tree | undefined,
    needMs: number,
    correlationId: unknown,
    kind: FrameKind,
    deploy: boolean,
  ): Promise<Outcome<never>> | undefined {
    const tenant = tree?.tenant ?? ANON;
    const r =
      ledger?.check(needMs) ??
      (tenant === ANON ? anonymous?.check(needMs) : identified?.check(tenant, needMs));
    if (r === undefined) return undefined;
    emitDiag?.({
      kind,
      deploy,
      correlationId: typeof correlationId === "string" ? correlationId : null,
      code: budgetCode(r.reason),
      cause: r.reason as CallCause,
      cpuMs: null,
      admitMs: null,
      holdMs: null,
      runMs: null,
      totalMs: 0,
      child: null,
      end: null,
      rejection: null,
      refusal: null,
    });
    const text = budgetRefused(r.reason, correlationId as string | undefined);
    return Promise.resolve(failedAfter(r.reason, text, r.retryAfterMs));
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
    kind: FrameKind,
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
        startFailed(
          correlationId,
          wire ? "wire-mismatch" : "executor-unavailable",
          wire ? `${WIRE_FIX}.` : undefined,
          a.message,
        );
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
          stubOf(name).tryAdmit({ slot: name, level, wire: WIRE_VERSION, kind }),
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
      const r = await raceGone(
        stub.admit({ ticket, slot: name, level, wire: WIRE_VERSION, kind }),
        gone,
      );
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
  function readRun(res: unknown, seen: Seen): void {
    if (!isObj(res)) return;
    seen.child = readChild(readOwnDirect(res, "child"));
    if (readOwnDirect(res, "kind") !== "error") {
      seen.cause = "answered";
      return;
    }
    if (readOwnDirect(res, "code") === "unavailable") {
      seen.cause = "executor-refused";
      seen.refusal = readRefusal(readOwnDirect(res, "reason"));
      return;
    }
    seen.cause = "child-ended";
    seen.end = readEnd(readOwnDirect(res, "end"));
  }

  // One frame of one tree. Never rejects: every path ends in the bridge's outcome.
  function start(req: Req): Promise<Outcome<unknown>> {
    const { tree } = req;
    const tenant = req.deploy?.tenant ?? tree?.tenant ?? ANON;
    const root = tree === undefined ? undefined : roots.get(tree.token);
    // A late frame of an ended tree must not start a new one: the core marks a frame nested only when an uploaded frame
    // of its driver tree sits above it, and no token opens two trees, so nested with no live root means the tree ended.
    // A root never takes a live token.
    if (tree?.nested === true && root === undefined)
      return Promise.resolve(failed("unavailable", NOTHING_RAN));
    // A settled frame's import still runs and may start frames: composition is serial, so such a frame is late, not
    // its parent's next child. Refused before it reserves or sends anything.
    if (tree?.nested === true && root !== undefined && root.orphans > 0)
      return Promise.resolve(failed("unavailable", NOTHING_RAN));
    if (tree?.nested !== true && root !== undefined)
      return Promise.resolve(failed("host-error", "tree.token names a live tree"));
    if (root !== undefined && root.tenant !== tenant)
      return Promise.resolve(failed("host-error", "tree.tenant differs from the tree's root"));
    const owner = root === undefined;
    const r: Root = root ?? {
      tenant,
      why: undefined,
      cause: undefined,
      session: undefined,
      sessionP: undefined,
      live: new Set(),
      n: 0,
      ended: false,
      frames: [],
      orphans: 0,
    };
    if (owner && tree !== undefined) roots.set(tree.token, r);
    const token = `f${++r.n}`;
    // What a test run's record learns on the way; read at the call's end.
    const seen: Seen | undefined =
      diagnostics === undefined
        ? undefined
        : {
            t0: performance.now(),
            cause: undefined,
            cpuMs: undefined,
            admitMs: undefined,
            holdMs: undefined,
            runMs: undefined,
            child: undefined,
            end: undefined,
            rejection: undefined,
            refusal: undefined,
          };

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unlisten: () => void = () => {};
    let resolveGone!: () => void;
    const gone = new Promise<void>((res) => {
      resolveGone = res;
    });
    // Reserved before admission, so a lease runs beside it; the frame is sent only once the time is held.
    const quota = tenant === ANON ? anonymous : identified?.get(tenant);
    const hold: Hold | undefined =
      quota && ledger
        ? reserveBoth(quota, ledger, req.needMs, gone, now)
        : ledger?.reserve(req.needMs, gone);
    let dispatched = false;
    // Lazy on the bridge: a frame sent may have run and ends timeout; one never sent ends unavailable, nothing ran.
    const rec: Frame = {
      composes: 0,
      stop: () => (dispatched ? bridge.expire() : void bridge.refuse(NOTHING_RAN)),
      idle: undefined,
    };
    r.frames.push(rec);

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
        try {
          if (dispatched) hold?.settle("rejected");
          else hold?.release();
        } finally {
          // In finally so a throw from the ledger cannot skip the end of the descendants or the orphan count.
          cancelFrame(token);
          // Every later unsettled frame descends from this one and ends inside this settle, last first, before this
          // outcome is delivered, the root's included: a sent one ends timeout, one not yet sent unavailable, and each
          // clears its timer and settles its hold. The owner's end then cancels each live frame and drops the session.
          // Counted first, so nothing composed during the ends below is admitted.
          r.orphans += rec.composes;
          const at = r.frames.indexOf(rec);
          if (at >= 0) {
            const later = r.frames.slice(at + 1);
            r.frames.splice(at, 1);
            for (let i = later.length - 1; i >= 0; i--) later[i]?.stop();
          }
          if (owner) endRoot();
        }
      },
      onCompose: (open) => {
        if (open) {
          rec.composes++;
          return;
        }
        rec.composes--;
        if (settled) r.orphans--;
        if (rec.composes === 0) rec.idle?.();
      },
    });
    timer = setTimeout(
      () => bridge.expire(),
      Math.min(Math.max(0, req.deadlineAt - performance.now()), MAX_TIMER_MS),
    );
    unlisten = onAbort(req.signal, () => bridge.expire());
    if (seen !== undefined)
      void bridge.outcome.then((o) =>
        emitDiag?.({
          kind: req.kind,
          deploy: req.validate === true || req.deploy !== undefined,
          correlationId: req.correlationId ?? null,
          code: o.ok ? "ok" : o.error.code,
          cause: seen.cause ?? (o.ok ? "answered" : "front-ended"),
          cpuMs: seen.cpuMs ?? null,
          admitMs: seen.admitMs ?? null,
          holdMs: seen.holdMs ?? null,
          runMs: seen.runMs ?? null,
          totalMs: msSince(seen.t0),
          child: seen.child ?? null,
          end: seen.end ?? null,
          rejection: seen.rejection ?? null,
          refusal: seen.refusal ?? null,
        }),
      );
    // A refused hold ends the call at once, without waiting for admission; the session is dropped when it arrives.
    void hold?.ready.then((h) => {
      if (h.ok || h.reason === "gone" || settled) return;
      const text = budgetRefused(h.reason, req.correlationId);
      if (seen !== undefined) seen.cause = budgetCause(h.reason);
      return bridge.refuse(
        text,
        h.retryAfterMs === undefined ? undefined : Math.ceil(h.retryAfterMs),
        budgetCode(h.reason),
      );
    });
    // The signal may have aborted between the entry check and the listener.
    if (isAborted(req.signal)) bridge.expire();

    void (async () => {
      let session: Session | undefined;
      try {
        if (owner) {
          r.sessionP = admitRoot(
            req.kind,
            tenant,
            levelFor(tenant, fresh, frozen, req.deploy !== undefined),
            req.deploy !== undefined,
            req.correlationId,
            gone,
            () => settled,
            (cause, text) => {
              if (seen !== undefined) r.cause = cause;
              if (text !== undefined) r.why = text;
            },
          );
        }
        session = await r.sessionP;
        if (seen !== undefined) seen.admitMs = msSince(seen.t0);
        if (session === undefined) {
          if (seen !== undefined) seen.cause ??= r.cause;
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
          if (seen?.admitMs !== undefined) seen.holdMs = msSince(seen.t0) - seen.admitMs;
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
        if (seen !== undefined) seen.cpuMs = cpuMs;
        const sentAt = seen === undefined ? undefined : performance.now();
        r.live.add(token);
        const ended = () => r.live.delete(token);
        let sent: Promise<unknown>;
        try {
          sent = Promise.resolve(
            s.run(req.frame, bridge.target, cpuMs, req.kind, {
              ...req.runOpts,
              token,
              ...(seen === undefined ? {} : { diagnose: true }),
            }),
          );
        } catch (e) {
          sent = Promise.reject(e);
        }
        await sent.then(
          (res) => {
            ended();
            hold?.settle("answered");
            if (seen !== undefined && sentAt !== undefined) {
              seen.runMs = msSince(sentAt);
              readRun(res, seen);
            }
            // A damaged bundle needs the operator. As at admit, only the reason field classifies it.
            if (
              isObj(res) &&
              readOwnDirect(res, "kind") === "error" &&
              readOwnDirect(res, "code") === "unavailable" &&
              readOwnDirect(res, "reason") === "bundle-refused"
            )
              startFailed(
                req.correlationId,
                "executor-unavailable",
                undefined,
                readOwnDirect(res, "message"),
              );
            return bridge.finish(res);
          },
          (e: unknown) => {
            ended();
            hold?.settle("rejected");
            if (seen !== undefined && sentAt !== undefined) {
              seen.runMs = msSince(sentAt);
              seen.cause = "run-rejected";
              seen.rejection = classifyRejection(e);
            }
            // The frame may have run, so a rejected run is a host failure, never "nothing ran".
            return bridge.finish({ kind: "error", code: "host-error", message: "" });
          },
        );
      } catch {
        quietly(() => bridge.finish({ kind: "error", code: "host-error", message: "" }));
      }
    })();

    if (owner) return bridge.outcome;
    // A composed frame answers its caller only once its own compose import has returned, so the caller stays
    // suspended while anything the frame started could still run.
    return bridge.outcome.then(async (o) => {
      while (rec.composes > 0)
        await new Promise<void>((res) => {
          rec.idle = res;
        });
      return o;
    });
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
      const {
        deadlineMs,
        onLog,
        signal,
        imports,
        heapBytes,
        correlationId,
        http,
        tree: treeIn,
      } = readOptions(
        opts,
        "deadlineMs",
        "onLog",
        "signal",
        "imports",
        "heapBytes",
        "correlationId",
        "http",
        "tree",
      );
      const badOpts = checkCallOptions(input, deadlineMs, onLog, signal);
      if (badOpts) return badOpts;
      const tree = parseTree(treeIn);
      if (tree === null) return bad("tree must be { token, tenant?, nested? }");
      if (tree === undefined) return bad(TREE_REQUIRED);
      const early = common(signal, correlationId);
      if (early) return early;
      const need = needOf(deadlineMs);
      const refused = budgetEntry(tree, need, correlationId, "js", false);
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
        validate: false,
        frame,
        deadlineAt: performance.now() + deadlineMs,
        needMs: need,
        imports: isObj(imports) ? (imports as Req["imports"]) : undefined,
        onLog,
        signal,
        correlationId,
        tree,
        deploy: undefined,
        runOpts: { maxTicks, heapBytes, log: onLog !== undefined },
      });
    });
  }

  // A deploy with a tree is admitted in that tenant's d-marked slots (the token is not used). With no tree it shares
  // the anonymous bucket's invoke slots, as a call with no tree option always has.
  const deployOf = (tree: Tree | undefined): { tenant: string } | undefined =>
    tree === undefined ? undefined : { tenant: tree.tenant ?? ANON };

  function validate(source: string, opts?: ValidateOpts) {
    return run(async () => {
      if (closed) return gone_();
      const {
        signal,
        correlationId,
        tree: treeIn,
      } = readOptions(
        isObj(opts) ? opts : ({} as NonNullable<typeof opts>),
        "signal",
        "correlationId",
        "tree",
      );
      const tree = parseTree(treeIn);
      if (tree === null) return bad("tree must be { token, tenant?, nested? }");
      const early = common(signal, correlationId);
      if (early) return early;
      const refused = budgetEntry(tree, VALIDATE_NEED, correlationId, "js", true);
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
        tree: undefined,
        deploy: deployOf(tree),
        frame,
        deadlineAt: performance.now() + VALIDATE_MS,
        needMs: VALIDATE_NEED,
        imports: undefined,
        onLog: undefined,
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
    hold: (build) => waitUntil(build),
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
          tree: treeIn,
        } = readOptions(
          opts,
          "deadlineMs",
          "onLog",
          "signal",
          "imports",
          "correlationId",
          "http",
          "expectedSha256",
          "fuel",
          "memoryBytes",
          "tree",
        );
        const badOpts = checkCallOptions(input, deadlineMs, onLog, signal);
        if (badOpts) return badOpts;
        const tree = parseTree(treeIn);
        if (tree === null) return bad("tree must be { token, tenant?, nested? }");
        if (tree === undefined) return bad(TREE_REQUIRED);
        const early = common(signal, correlationId);
        if (early) return early;
        if (!isU8(artifact)) return bad("the artifact must be a Uint8Array");
        const need = needOf(deadlineMs);
        const refused = budgetEntry(tree, need, correlationId, "wr", false);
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
          validate: false,
          frame,
          deadlineAt: performance.now() + deadlineMs,
          needMs: need,
          imports: isObj(imports) ? (imports as Req["imports"]) : undefined,
          onLog,
          signal,
          correlationId,
          tree,
          deploy: undefined,
          runOpts: { log: onLog !== undefined },
        });
      }) as Promise<Outcome<Uint8Array>>;
    },
    compile(component, opts) {
      return run(async () => {
        if (closed) return gone_();
        if (!isObj(opts)) return bad("compile needs an options object");
        const {
          signal,
          correlationId,
          recompile,
          tree: treeIn,
        } = readOptions(opts, "signal", "correlationId", "recompile", "tree");
        const tree = parseTree(treeIn);
        if (tree === null) return bad("tree must be { token, tenant?, nested? }");
        const early = common(signal, correlationId);
        if (early) return early;
        const refused = budgetEntry(tree, VALIDATE_NEED, correlationId, "cc", true);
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
          validate: false,
          tree: undefined,
          deploy: deployOf(tree),
          frame,
          deadlineAt: performance.now() + VALIDATE_MS,
          needMs: VALIDATE_NEED,
          imports: undefined,
          onLog: undefined,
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

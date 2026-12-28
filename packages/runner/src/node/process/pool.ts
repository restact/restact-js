// createProcessPool and the internal forwarding pool (ADR 0024 sections 1 and 6, slice 7; ADR 0023 section 1, the Drivers
// amendment; ADR 0042 section 10). The pool checks its options, proves its limits, starts the uid preset's run-time helper
// and hands a process executor factory to the shared scheduler, as createPool hands it threads. The ./process
// entry (index.ts) publishes createProcessPool and no other part of this module.
//
// Every call goes through the scheduler, and every child starts only after the proof passed: there is no option, call
// field or environment variable that skips it.
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { pin } from "../../../gen/integrity.js";
import type { ExecutorCounts, PendingEvent } from "../../events.ts";
import type { ForwardingPool } from "../../external/pool.ts";
import type { Forwarding } from "../../forwarding.ts";
import {
  checkCaps,
  checkCompileCall,
  checkInvokeCall,
  checkValidateCall,
  checkWasmInvokeCall,
  VALIDATE_CEILING_MS,
  VALIDATE_MS,
} from "../../poolCalls.ts";
import { MAX_OUTPUT_BYTES } from "../../process/frames.ts";
import { type CheckedProcessOptions, checkProcessOptions } from "../../process/options.ts";
import { type ContainmentProof, END_WAIT_MS } from "../../process/proof.ts";
import { refuse } from "../../process/refusals.ts";
import {
  type ContainmentReport,
  containmentReport,
  YAMA_WARNINGS,
  yamaWarning,
} from "../../process/report.ts";
import { reachTargetFault } from "../../process/shell.ts";
import { aborted, failed, type Outcome } from "../../runner.ts";
import {
  createScheduler,
  type ExecutorFactory,
  FORWARD,
  type Scheduler,
  type SchedulerImports,
  unavailable,
  unavailableReason,
  type WasmJob,
} from "../../scheduler.ts";
import { isAborted } from "../../signal.ts";
import { escapeAndCut } from "../../stubs.ts";
import type { Tree } from "../../tree.ts";
import type { Envelope } from "../../wasm.ts";
import type { Pool, PoolWasmVerbs } from "../pool.ts";
import { readSystemLayout } from "./bubblewrap.ts";
import { bwrapRuntime } from "./bwrapRun.ts";
import { createProcessFactory, type PresetRuntime } from "./executor.ts";
import { type RuntimeHelper, startRuntimeHelper } from "./helperRuntime.ts";
import { type HostFacts, readHostFacts, readPtraceScope } from "./host.ts";
import { type Launcher, launcherFor } from "./launchers.ts";
import { type FloorHost, operatorRuntime, readFloorHost } from "./operator.ts";
import { type ProofInput, prove } from "./proof.ts";
import type { SpawnSpec } from "./spawn.ts";
import { uidRuntime } from "./uidRun.ts";

const MiB = 1_048_576;
const MAX_REACH_TARGETS = 8;
const REACH_LIST_TEXT =
  "restact: the pool's extra reach targets must be an array of at most 8 directories";

// The directories no child may search. Each entry is read once into a frozen copy, so what was checked is what the
// children are given.
function reachTargets(v: unknown): readonly string[] {
  if (!Array.isArray(v)) throw new TypeError(REACH_LIST_TEXT);
  const n = v.length;
  if (n > MAX_REACH_TARGETS) throw new TypeError(REACH_LIST_TEXT);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    if (!Object.hasOwn(v, i)) throw new TypeError(REACH_LIST_TEXT);
    const t: unknown = v[i];
    const fault = reachTargetFault(t);
    if (fault !== undefined) {
      const shown = typeof t === "string" ? escapeAndCut(t).line : typeof t;
      throw new TypeError("restact: the pool cannot test the directory " + shown + ": it " + fault);
    }
    out.push(t as string);
  }
  return Object.freeze(out);
}

export type ProcessPool = Readonly<{
  containment: ContainmentReport;
  memoryLimitBytes: number;
  maxOutputBytes: typeof MAX_OUTPUT_BYTES;
  validate: Pool["validate"];
  invoke: Pool["invoke"];
  wasmVerbs: PoolWasmVerbs;
  readonly executors: ExecutorCounts;
  httpFrames: true;
  heapCap: true;
  asyncImports: true;
  preempts: true;
  composes: true;
  close(): Promise<void>;
}>;

// What startPool calls out to. A member left out is the real one; tests pass a canned proof and fake factories. Read as own
// properties, so nothing on Object.prototype supplies one.
export type PoolDeps = Readonly<{
  readHostFacts?: () => HostFacts;
  readSystemLayout?: typeof readSystemLayout;
  // The Yama scope file's text, read under the bubblewrap preset.
  readPtraceScope?: () => string;
  // What the uid preset's one choice of setpriv reads.
  setprivLstat?: (path: string) => unknown;
  // The host's reading of itself for the privilege floor, under an operator's launcher.
  readFloorHost?: typeof readFloorHost;
  prove?: (i: ProofInput) => Promise<ContainmentProof>;
  startRuntimeHelper?: (o: Parameters<typeof startRuntimeHelper>[0]) => Promise<RuntimeHelper>;
  createProcessFactory?: (i: Parameters<typeof createProcessFactory>[0]) => ExecutorFactory;
}>;

const dep = <K extends keyof PoolDeps>(deps: PoolDeps, k: K, real: NonNullable<PoolDeps[K]>) => {
  const v = Object.hasOwn(deps, k) ? deps[k] : undefined;
  if (v === undefined) return real;
  if (typeof v !== "function")
    throw new TypeError("restact: the pool's " + k + " must be a function");
  return v as NonNullable<PoolDeps[K]>;
};

type Internal = Parameters<import("../../external/pool.ts").StartForwardingPool>[1];
type Mode = "plain" | "forwarding";
type Opts = Record<string, unknown> | undefined;

// A forwarded call's own field, read as an own property: only the executor server's front sets it.
function forwardingOf(o: Opts): Forwarding | undefined {
  const f = o !== undefined && Object.hasOwn(o, "forwarding") ? o.forwarding : undefined;
  if (typeof f !== "object" || f === null) return undefined;
  const { forward, rawLog, log } = f as Partial<Forwarding>;
  return typeof forward === "function" && typeof rawLog === "function" && typeof log === "boolean"
    ? { forward, rawLog, log }
    : undefined;
}

// A refused call carries the scheduler's reason on a new error object, so no outcome of the plain pool changes shape.
function withReason<T>(out: Outcome<T>): Outcome<T> {
  if (out.ok || out.error.code !== "unavailable") return out;
  const reason = unavailableReason(out.error);
  return reason === undefined
    ? out
    : { ok: false, error: { ...out.error, reason } as typeof out.error };
}

export async function startPool(
  options: unknown,
  internal: Internal,
  deps: PoolDeps,
  mode: "plain",
): Promise<ProcessPool>;
export async function startPool(
  options: unknown,
  internal: Internal,
  deps: PoolDeps,
  mode: "forwarding",
): Promise<ForwardingPool>;
export async function startPool(
  options: unknown,
  internal: Internal,
  deps: PoolDeps,
  mode: Mode,
): Promise<ProcessPool | ForwardingPool>;
export async function startPool(
  options: unknown,
  internal: Internal,
  deps: PoolDeps,
  mode: Mode,
): Promise<ProcessPool | ForwardingPool> {
  // The options come first: any error rejects before anything else is read or run.
  const o = checkProcessOptions(options);
  // An own property: one on a prototype is not the caller's.
  const extra = reachTargets(
    Object.hasOwn(internal, "extraReachTargets") ? internal.extraReachTargets : undefined,
  );
  // The server's sink, which only the forwarding mode takes.
  const sink =
    mode === "forwarding" && Object.hasOwn(internal, "onEvent") ? internal.onEvent : undefined;
  if (process.platform !== "linux")
    throw refuse([{ code: "not-linux", values: { platform: process.platform } }]);
  const readHost = dep(deps, "readHostFacts", readHostFacts);
  const readLayout = dep(deps, "readSystemLayout", readSystemLayout);
  const proveFn = dep(deps, "prove", prove);
  const startHelper = dep(deps, "startRuntimeHelper", startRuntimeHelper);
  const makeFactory = dep(deps, "createProcessFactory", createProcessFactory);
  const readScope = dep(deps, "readPtraceScope", readPtraceScope);
  const readFloor = dep(deps, "readFloorHost", readFloorHost);

  const host = readHost();
  // The layout is the bubblewrap argv's; the other launchers do not read it.
  const layout = o.wrapper.k === "bubblewrap" ? readLayout() : [];
  const launcher: Launcher = launcherFor(
    o,
    host,
    layout,
    o.maxProcesses,
    dep(deps, "setprivLstat", lstatSync),
  );
  const reach = o.reach;
  // Only the reach test looks at a directory; otherwise neither the proof nor a child is given one.
  const targeted = reach === "test" && extra.length > 0 ? { extraReachTargets: extra } : {};
  // A failed reading takes no skip, so the child is tested in full and the judgement after its hello reads again.
  const floorSkips = () => {
    const h = readFloor();
    return Object.hasOwn(h, "code") ? [] : (h as FloorHost).skips;
  };
  const proof = await proveFn({
    memoryLimitBytes: o.memoryLimitBytes,
    ...(o.taskLimit === undefined ? {} : { taskLimit: o.taskLimit }),
    size: o.size,
    maxProcesses: o.maxProcesses,
    maxQueuedBytes: o.maxQueuedBytes,
    reach,
    launcher,
    ...targeted,
  });
  const yama = launcher.preset?.k === "bubblewrap" ? yamaWarning(readScope) : undefined;
  const containment = containmentReport(o, proof, yama, extra.length > 0);

  // Events from the helper and the executors go out through the scheduler's emitter, which exists once the factory does.
  let sched: Scheduler | undefined;
  const emit = (e: PendingEvent): void => sched?.emit(e);

  let helper: RuntimeHelper | undefined;
  try {
    const uid = launcher.preset?.k === "uid" ? launcher.preset : undefined;
    if (uid !== undefined) {
      helper = await startHelper({
        node: launcher.node,
        root: launcher.root,
        range: { uidBase: uid.range.uidBase, slots: uid.range.slots },
        setpriv: uid.setpriv,
        id: randomBytes(16).toString("hex"),
        // A helper reply must not outlast the end's own wait.
        replyMs: END_WAIT_MS,
        emit,
      });
    }
    // A uid pool without its helper has no preset to run children under.
    if (uid !== undefined && helper === undefined)
      throw new Error("restact: the uid helper did not start");
    const preset: PresetRuntime =
      uid !== undefined && helper !== undefined
        ? uidRuntime({ range: uid.range, helper })
        : launcher.preset?.k === "bubblewrap"
          ? bwrapRuntime()
          : launcher.preset?.k === "operator"
            ? operatorRuntime({
                ...(Object.hasOwn(launcher.preset, "end") ? { end: launcher.preset.end } : {}),
                env: launcher.preset.env,
                floor: reach === "floor",
                readFloorHost: readFloor,
              })
            : {};
    const live = helper;
    const factory = makeFactory({
      spec: (slot: number): SpawnSpec => ({
        launcher,
        host,
        mode: reach,
        ...(reach === "floor" ? { floorSkips: floorSkips() } : {}),
        ...targeted,
        dataBytes: o.memoryLimitBytes,
        ...(o.taskLimit === undefined ? {} : { taskLimit: o.taskLimit }),
        ...(uid === undefined
          ? {}
          : { slot, ...(live?.current() === undefined ? {} : { helperPid: live.current()?.pid }) }),
        extraDescriptor: false,
      }),
      pin: host.pin,
      integrity: host.integrity,
      preset,
      precompile: o.precompile,
      ...(o.maxTicks === undefined ? {} : { maxTicks: o.maxTicks }),
      memoryCeiling: o.wasmMaxMemoryBytes,
      emit,
    });
    sched = createScheduler({
      factory,
      size: o.size,
      maxWorkers: o.maxProcesses,
      maxQueue: o.maxQueue,
      maxQueuedBytes: o.maxQueuedBytes,
      maxRunningPerKey: o.maxRunningPerKey,
      memoryLimitBytes: o.memoryLimitBytes,
      onEvent: sink ?? o.onEvent,
      onLog: o.onLog,
    });
  } catch (e) {
    await helper?.close();
    throw e;
  }
  if (yama !== undefined)
    emit({
      kind: "host-setting",
      slot: null,
      correlationId: null,
      classification: yama,
      security: true,
      fix: YAMA_WARNINGS[yama].fix,
    });
  const pool = buildPool(o, containment, sched, helper, mode);
  sched.warm();
  return pool;
}

function buildPool(
  o: CheckedProcessOptions,
  containment: ContainmentReport,
  sched: Scheduler,
  helper: RuntimeHelper | undefined,
  mode: Mode,
): ProcessPool | ForwardingPool {
  const forwarding = mode === "forwarding";
  let closed = false;
  let closing: Promise<void> | undefined;
  const maxComponentBytes = 2 * MiB;
  const gone = (): Outcome<never> => unavailable("the pool is closed", "closed");
  const settle = <T>(out: Outcome<T>): Outcome<T> => (forwarding ? withReason(out) : out);

  const submit = <T = Uint8Array>(
    kind: "run" | "validate",
    source: string,
    input: Uint8Array | undefined,
    imports: SchedulerImports | undefined,
    ms: number,
    // The optional tail is named, so a branch that adds a field does not shift the others.
    x: {
      onLog?: ((e: never) => void) | undefined;
      http?: boolean;
      heapBytes?: number;
      wasm?: { job: Omit<WasmJob, "mods" | "bytes">; bytes: Uint8Array };
      signal?: AbortSignal;
      correlationId?: string;
      tree?: Tree;
      forwarding?: Forwarding;
      runMs?: number; // the job's own limit, see SchedulerJob
    } = {},
  ): Promise<Outcome<T>> => {
    if (closed) return Promise.resolve(settle(gone()) as Outcome<T>);
    // #240: an aborted request never takes a queue slot or a child.
    if (isAborted(x.signal)) return Promise.resolve(aborted());
    const n = input?.byteLength; // read once
    const caps = checkCaps(n, source, x.heapBytes);
    if (caps.fail) return Promise.resolve(settle(caps.fail) as Outcome<T>);
    const wasmBytes = x.wasm?.bytes.byteLength ?? 0; // read once
    // Reserved before any copy, so a call over a ceiling copies nothing. A call that finds no free executor also takes a
    // place in maxQueue.
    const reservation = sched.reserve(
      (n ?? 0) + wasmBytes + (typeof source === "string" ? 2 * source.length : 0),
      sched.wouldWait(x.tree),
      x.tree,
    );
    if (!reservation) return Promise.resolve(settle(sched.reserveRefusal()) as Outcome<T>);
    let copy: Uint8Array | undefined;
    let wasmCopy: Uint8Array | undefined;
    try {
      // A copy of the view's own bytes; a detached view throws into the caller's try and resolves host-error.
      copy = input === undefined ? undefined : new Uint8Array(input);
      wasmCopy = x.wasm && new Uint8Array(x.wasm.bytes);
    } catch (e) {
      reservation.release();
      throw e;
    }
    const pending = sched.submit({
      ...(x.forwarding === undefined ? {} : { [FORWARD]: x.forwarding }),
      kind,
      source,
      input: copy,
      reservation,
      imports,
      correlationId: x.correlationId,
      tree: x.tree,
      deadlineMs: ms,
      runMs: x.runMs,
      signal: x.signal,
      onLog: x.onLog as never,
      http: x.http,
      heapBytes: caps.v.heapBytes,
      wasm: x.wasm && wasmCopy ? { ...x.wasm.job, bytes: wasmCopy } : undefined,
    }) as Promise<Outcome<T>>;
    return pending.then(settle);
  };

  // A forwarded call needs its forwarding field; the plain pool never reads one.
  const forward = (o: Opts): { fw?: Forwarding; fail?: Outcome<never> } => {
    if (!forwarding) return {};
    const fw = forwardingOf(o);
    return fw === undefined
      ? {
          fail: failed(
            "host-error",
            "a forwarded call needs forwarding with forward and rawLog functions and a boolean log",
          ),
        }
      : { fw };
  };

  const wasmVerbs = {
    pin,
    maxComponentBytes,
    maxMemoryBytes: o.wasmMaxMemoryBytes,
    async compile(component: Uint8Array, opts: Opts): Promise<Outcome<Envelope>> {
      // Never rejects (ADR 0023 section 1): undefined options and a detached component are host-error.
      try {
        if (closed) return settle(gone());
        const checked = checkCompileCall(component, opts, maxComponentBytes);
        if (checked.fail) return settle(checked.fail);
        const { signal, correlationId, recompile, tree } = checked.v;
        const f = forward(opts);
        if (f.fail) return f.fail;
        // A compile is a validate job with its own limit: ending the child ends a runaway compile.
        const pending = submit<Envelope>(
          "validate",
          "",
          undefined,
          undefined,
          VALIDATE_CEILING_MS,
          {
            runMs: VALIDATE_MS,
            http: false,
            wasm: { job: { op: "compile", cap: maxComponentBytes, recompile }, bytes: component },
            signal,
            correlationId,
            tree,
            forwarding: f.fw,
          },
        );
        // submit has copied the bytes: this frame must not keep the caller's view alive until the call ends.
        component = undefined as unknown as Uint8Array;
        return await pending;
      } catch {
        return failed("host-error", "the host failed during the call");
      }
    },
    async invoke(
      artifact: Uint8Array,
      input: Uint8Array,
      opts: Opts,
    ): Promise<Outcome<Uint8Array>> {
      try {
        if (closed) return settle(gone());
        const checked = checkWasmInvokeCall(artifact, input, opts as Record<string, unknown>);
        if (checked.fail) return settle(checked.fail);
        const {
          ms,
          onLog,
          imports,
          expectedSha256,
          fuel,
          memoryBytes,
          http,
          signal,
          correlationId,
          tree,
        } = checked.v;
        const f = forward(opts);
        if (f.fail) return f.fail;
        const pending = submit("run", "", input, forwarding ? undefined : imports, ms, {
          onLog: forwarding ? undefined : onLog,
          http,
          wasm: {
            job: { op: "run", cap: maxComponentBytes, call: { expectedSha256, fuel, memoryBytes } },
            bytes: artifact,
          },
          signal,
          correlationId,
          tree,
          forwarding: f.fw,
        });
        artifact = input = undefined as unknown as Uint8Array;
        return await pending;
      } catch {
        return failed("host-error", "the host failed during the call");
      }
    },
  };

  const validate = async (source: string, opts?: Opts): Promise<Outcome<unknown>> => {
    const checked = checkValidateCall(opts);
    if (checked.fail) return settle(checked.fail);
    const { signal, correlationId, tree } = checked.v;
    try {
      const f = forward(opts);
      if (f.fail) return f.fail;
      const r = await submit("validate", source, undefined, undefined, VALIDATE_CEILING_MS, {
        runMs: VALIDATE_MS,
        signal,
        correlationId,
        tree,
        forwarding: f.fw,
      });
      return r.ok ? { ok: true, value: undefined } : r;
    } catch {
      return failed("host-error", "the host failed during the call");
    }
  };

  const invoke = async (
    source: string,
    input: Uint8Array,
    opts: Opts,
  ): Promise<Outcome<Uint8Array>> => {
    try {
      const checked = checkInvokeCall(input, opts);
      if (checked.fail) return settle(checked.fail);
      const { ms, imports, onLog, http, signal, correlationId, tree, heapBytes } = checked.v;
      const f = forward(opts);
      if (f.fail) return f.fail;
      const pending = submit("run", source, input, forwarding ? undefined : imports, ms, {
        onLog: forwarding ? undefined : onLog,
        http,
        heapBytes,
        signal,
        correlationId,
        tree,
        forwarding: f.fw,
      });
      // Copied by submit; the caller's reference ends with the hand-over, not with the call.
      input = undefined as unknown as Uint8Array;
      return await pending;
    } catch {
      return failed("host-error", "the host failed during the call");
    }
  };

  return {
    containment,
    memoryLimitBytes: o.memoryLimitBytes,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    // Only the executor server reads these, so the plain pool gets no member for them.
    ...(forwarding ? { maxProcesses: o.maxProcesses, maxQueue: o.maxQueue } : {}),
    wasmVerbs,
    httpFrames: true,
    heapCap: true,
    asyncImports: true,
    preempts: true,
    composes: true,
    get executors() {
      return sched.executors;
    },
    validate,
    invoke,
    close: () =>
      (closing ??= (async () => {
        closed = true;
        try {
          // Queued calls end unavailable and calls in flight end at their own deadline; the helper closes after every end.
          await sched.close();
        } finally {
          await helper?.close();
        }
      })()),
  } as unknown as ProcessPool & ForwardingPool;
}

export function createProcessPool(options?: unknown): Promise<ProcessPool> {
  return startPool(options === undefined ? {} : options, { extraReachTargets: [] }, {}, "plain");
}

// The executor server's pool (ADR 0042 section 10): the same core, with each call carrying its own forwarder.
export const startForwardingPool = ((options, internal) =>
  startPool(
    options === undefined ? {} : options,
    internal,
    {},
    "forwarding",
  )) satisfies import("../../external/pool.ts").StartForwardingPool;
